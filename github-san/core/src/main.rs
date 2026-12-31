use rayon::prelude::*;
use serde::Serialize;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs;
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};
use std::process::Command;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
struct ChangedPath {
    path: String,
    x: String,
    y: String,
    #[serde(skip_serializing_if = "Option::is_none", rename = "origPath")]
    orig_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct RepoSyncState {
    branch: Option<String>,
    detached: bool,
    initial_commit: bool,
    has_upstream: bool,
    ahead: usize,
    behind: usize,
    staged: usize,
    unstaged: usize,
    untracked: usize,
    files: Vec<ChangedPath>,
}

#[derive(Serialize)]
struct DiscoverOutput {
    repos: Vec<String>,
}

#[derive(Serialize)]
struct StatusOutput {
    statuses: HashMap<String, RepoSyncState>,
}

#[derive(Serialize)]
struct RescanOutput {
    repos: Vec<String>,
    statuses: HashMap<String, RepoSyncState>,
}

fn default_excludes() -> HashSet<String> {
    [
        ".git",
        "node_modules",
        "out",
        "dist",
        "build",
        "build_github",
        "build_bitbucket",
        "agnirahas.bitbucket.org",
        "public",
        "target",
        ".vscode",
        ".idea",
        "__pycache__",
    ]
    .into_iter()
    .map(String::from)
    .collect()
}

fn lexical_abs(p: &Path) -> PathBuf {
    let mut base = if p.is_absolute() {
        PathBuf::new()
    } else {
        std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"))
    };
    for comp in p.components() {
        match comp {
            Component::Prefix(pre) => base.push(pre.as_os_str()),
            Component::RootDir => base.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                base.pop();
            }
            Component::Normal(seg) => base.push(seg),
        }
    }
    base
}

fn same_path(a: &Path, b: &Path) -> bool {
    let na = lexical_abs(a);
    let nb = lexical_abs(b);
    if na == nb {
        return true;
    }
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(ca), Ok(cb)) => ca == cb,
        _ => false,
    }
}

fn resolve_git_dir_file(repo_root: &Path, dot_git_file: &Path) -> Option<PathBuf> {
    let content = fs::read_to_string(dot_git_file).ok()?;
    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.len() >= 7 && line[..7].eq_ignore_ascii_case("gitdir:") {
            let target = line[7..].trim();
            if !target.is_empty() {
                return Some(lexical_abs(&repo_root.join(target)));
            }
        }
    }
    None
}

fn read_core_worktree(git_dir: &Path) -> Option<PathBuf> {
    let content = fs::read_to_string(git_dir.join("config")).ok()?;
    let mut in_core = false;
    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.starts_with('[') && line.ends_with(']') {
            in_core = line.eq_ignore_ascii_case("[core]");
            continue;
        }
        if !in_core {
            continue;
        }
        if let Some(rest) = line.strip_prefix("worktree") {
            let rest = rest.trim_start();
            if let Some(rhs) = rest.strip_prefix('=') {
                let mut value = rhs.trim().to_string();
                if value.len() >= 2 && value.starts_with('"') && value.ends_with('"') {
                    value = value[1..value.len() - 1]
                        .replace("\\\\", "\\")
                        .replace("\\\"", "\"");
                }
                if !value.is_empty() {
                    return Some(lexical_abs(&git_dir.join(value)));
                }
            }
        }
    }
    None
}

fn git_dir_owns_worktree(git_dir: &Path, current_dir: &Path) -> bool {
    match read_core_worktree(git_dir) {
        None => true,
        Some(claimed) => same_path(&claimed, current_dir),
    }
}

fn find_git_location(target: &Path) -> Option<PathBuf> {
    let normalized = lexical_abs(target);
    let mut current = if normalized.is_dir() {
        normalized
    } else {
        normalized.parent()?.to_path_buf()
    };
    loop {
        let dot_git = current.join(".git");
        if dot_git.is_dir() {
            return Some(current);
        }
        if dot_git.is_file() {
            if let Some(resolved) = resolve_git_dir_file(&current, &dot_git) {
                if resolved.is_dir() && git_dir_owns_worktree(&resolved, &current) {
                    return Some(current);
                }
            }
        }
        let parent = current.parent()?.to_path_buf();
        if parent == current {
            break;
        }
        current = parent;
    }
    None
}

fn discover_one_node(
    dir: PathBuf,
    depth: usize,
    max_depth: usize,
    excludes: &HashSet<String>,
) -> Vec<String> {
    let Ok(rd) = fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut has_dot_git = false;
    let mut subdirs: Vec<PathBuf> = Vec::new();
    for entry_res in rd {
        let Ok(entry) = entry_res else {
            continue;
        };
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str == ".git" {
            has_dot_git = true;
            continue;
        }
        if depth >= max_depth || excludes.contains(name_str.as_ref()) {
            continue;
        }
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_dir() && !ft.is_symlink() {
            subdirs.push(entry.path());
        }
    }

    let mut out = Vec::new();
    if has_dot_git {
        let repo_root = find_git_location(&dir).unwrap_or_else(|| dir.clone());
        out.push(repo_root.to_string_lossy().into_owned());
    }

    if !subdirs.is_empty() && depth < max_depth {
        let child_results: Vec<Vec<String>> = subdirs
            .into_par_iter()
            .map(|sd| discover_one_node(sd, depth + 1, max_depth, excludes))
            .collect();
        for mut cr in child_results {
            out.append(&mut cr);
        }
    }
    out
}

fn discover_repos(roots: &[PathBuf], max_depth: usize, excludes: &HashSet<String>) -> Vec<String> {
    let per_root: Vec<Vec<String>> = roots
        .par_iter()
        .map(|root| discover_one_node(lexical_abs(root), 0, max_depth, excludes))
        .collect();
    let mut set = BTreeSet::new();
    for list in per_root {
        for r in list {
            set.insert(r);
        }
    }
    set.into_iter().collect()
}

fn parse_uint_after(haystack: &str, prefix: &str) -> Option<usize> {
    let idx = haystack.find(prefix)?;
    let rest = &haystack[idx + prefix.len()..];
    let digits_len = rest
        .bytes()
        .take_while(|b| b.is_ascii_digit())
        .count();
    if digits_len == 0 {
        return None;
    }
    rest[..digits_len].parse::<usize>().ok()
}

fn parse_file_tokens(tokens: &[&str]) -> Vec<ChangedPath> {
    let mut files = Vec::new();
    let mut i = 0;
    while i < tokens.len() {
        let token = tokens[i];
        i += 1;
        if token.len() < 4 {
            continue;
        }
        let bytes = token.as_bytes();
        if bytes[2] != b' ' {
            continue;
        }
        let x = (bytes[0] as char).to_string();
        let y = (bytes[1] as char).to_string();
        let rel_path = &token[3..];
        if rel_path.is_empty() {
            continue;
        }
        if x == "R" || x == "C" || y == "R" || y == "C" {
            let orig_path = tokens.get(i).copied().unwrap_or("");
            if !orig_path.is_empty() {
                i += 1;
                files.push(ChangedPath {
                    path: rel_path.to_string(),
                    x,
                    y,
                    orig_path: Some(orig_path.to_string()),
                });
            } else {
                files.push(ChangedPath {
                    path: rel_path.to_string(),
                    x,
                    y,
                    orig_path: None,
                });
            }
            continue;
        }
        files.push(ChangedPath {
            path: rel_path.to_string(),
            x,
            y,
            orig_path: None,
        });
    }
    files
}

fn parse_status_porcelain_z_b(raw: &str) -> RepoSyncState {
    let tokens: Vec<&str> = raw.split('\0').collect();
    if tokens.is_empty() || !tokens[0].starts_with("## ") {
        let files = parse_file_tokens(&tokens);
        return RepoSyncState {
            branch: None,
            detached: false,
            initial_commit: false,
            has_upstream: false,
            ahead: 0,
            behind: 0,
            staged: 0,
            unstaged: 0,
            untracked: 0,
            files,
        };
    }

    let header = &tokens[0][3..];
    let mut branch: Option<String> = None;
    let mut detached = false;
    let mut initial_commit = false;
    let mut has_upstream = false;
    let mut ahead = 0usize;
    let mut behind = 0usize;

    if header.starts_with("HEAD (no branch") {
        detached = true;
    } else {
        let mut r = header;
        if let Some(rest) = r.strip_prefix("No commits yet on ") {
            initial_commit = true;
            r = rest;
        }
        let mut upstream_part = "";
        if let Some(dot_idx) = r.find("...") {
            let b = &r[..dot_idx];
            if !b.is_empty() {
                branch = Some(b.to_string());
            }
            upstream_part = &r[dot_idx + 3..];
        } else {
            let b = match r.find(" [") {
                Some(idx) => &r[..idx],
                None => r,
            };
            if !b.is_empty() {
                branch = Some(b.to_string());
            }
        }
        if !upstream_part.is_empty() {
            let (upstream, flags) = match upstream_part.find(" [") {
                Some(idx) => (&upstream_part[..idx], &upstream_part[idx..]),
                None => (upstream_part, ""),
            };
            if !upstream.is_empty() && !flags.contains("gone") {
                has_upstream = true;
                ahead = parse_uint_after(flags, "ahead ").unwrap_or(0);
                behind = parse_uint_after(flags, "behind ").unwrap_or(0);
            }
        }
    }

    let files = parse_file_tokens(&tokens[1..]);
    let mut staged = 0usize;
    let mut unstaged = 0usize;
    let mut untracked = 0usize;
    for f in &files {
        if f.x == "?" && f.y == "?" {
            untracked += 1;
            continue;
        }
        if f.x != " " {
            staged += 1;
        }
        if f.y != " " {
            unstaged += 1;
        }
    }

    RepoSyncState {
        branch,
        detached,
        initial_commit,
        has_upstream,
        ahead,
        behind,
        staged,
        unstaged,
        untracked,
        files,
    }
}

fn get_repo_status(repo_root: &str) -> Option<RepoSyncState> {
    let output = Command::new("git")
        .args([
            "--no-optional-locks",
            "-C",
            repo_root,
            "status",
            "--porcelain=v1",
            "-b",
            "-uall",
            "-z",
        ])
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    Some(parse_status_porcelain_z_b(&stdout))
}

fn collect_statuses(repos: &[String]) -> HashMap<String, RepoSyncState> {
    repos
        .par_iter()
        .filter_map(|r| get_repo_status(r).map(|st| (r.clone(), st)))
        .collect()
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(cmd) = args.first().map(String::as_str) else {
        eprintln!("usage: github-san-core <discover|status|rescan> ...");
        std::process::exit(2);
    };

    let mut max_depth: usize = 6;
    let mut max_repos: usize = usize::MAX;
    let mut excludes = default_excludes();
    let mut positional: Vec<String> = Vec::new();
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--max-depth" => {
                i += 1;
                if let Some(v) = args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                    max_depth = v;
                }
            }
            "--max-repos" => {
                i += 1;
                if let Some(v) = args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                    max_repos = v.max(1);
                }
            }
            "--exclude" => {
                i += 1;
                if let Some(v) = args.get(i) {
                    excludes = v
                        .split(',')
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                        .collect();
                }
            }
            "--threads" => {
                i += 1;
                if let Some(v) = args.get(i).and_then(|s| s.parse::<usize>().ok()) {
                    let _ = rayon::ThreadPoolBuilder::new()
                        .num_threads(v.clamp(1, 32))
                        .build_global();
                }
            }
            other => positional.push(other.to_string()),
        }
        i += 1;
    }

    match cmd {
        "discover" => {
            let roots: Vec<PathBuf> = positional.iter().map(PathBuf::from).collect();
            let mut repos = discover_repos(&roots, max_depth, &excludes);
            if repos.len() > max_repos {
                repos.truncate(max_repos);
            }
            let out = DiscoverOutput { repos };
            println!("{}", serde_json::to_string(&out).unwrap());
        }
        "status" => {
            let mut repos = positional;
            if repos.is_empty() {
                let mut buf = String::new();
                let _ = io::stdin().read_to_string(&mut buf);
                for line in buf.lines() {
                    let t = line.trim();
                    if !t.is_empty() {
                        repos.push(t.to_string());
                    }
                }
            }
            let statuses = collect_statuses(&repos);
            let out = StatusOutput { statuses };
            println!("{}", serde_json::to_string(&out).unwrap());
        }
        "rescan" => {
            let roots: Vec<PathBuf> = positional.iter().map(PathBuf::from).collect();
            let mut repos = discover_repos(&roots, max_depth, &excludes);
            if repos.len() > max_repos {
                repos.truncate(max_repos);
            }
            let statuses = collect_statuses(&repos);
            let out = RescanOutput { repos, statuses };
            println!("{}", serde_json::to_string(&out).unwrap());
        }
        other => {
            eprintln!("unknown subcommand: {other}");
            std::process::exit(2);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_porcelain_z_b_branches_and_renames() {
        let raw = "## main...origin/main [ahead 2, behind 1]\0M  staged.md\0 M dirty.md\0R  new.md\0old.md\0?? untracked.md\0";
        let st = parse_status_porcelain_z_b(raw);
        assert_eq!(st.branch.as_deref(), Some("main"));
        assert!(st.has_upstream);
        assert_eq!(st.ahead, 2);
        assert_eq!(st.behind, 1);
        assert_eq!(st.staged, 2);
        assert_eq!(st.unstaged, 1);
        assert_eq!(st.untracked, 1);
        assert_eq!(st.files.len(), 4);
        assert_eq!(st.files[2].path, "new.md");
        assert_eq!(st.files[2].orig_path.as_deref(), Some("old.md"));
    }

    #[test]
    fn parses_detached_gone_and_initial() {
        let st1 = parse_status_porcelain_z_b("## HEAD (no branch)\0");
        assert!(st1.detached);
        assert_eq!(st1.branch, None);

        let st2 = parse_status_porcelain_z_b("## feat...origin/feat [gone]\0");
        assert_eq!(st2.branch.as_deref(), Some("feat"));
        assert!(!st2.has_upstream);

        let st3 = parse_status_porcelain_z_b("## No commits yet on main\0");
        assert!(st3.initial_commit);
        assert_eq!(st3.branch.as_deref(), Some("main"));
    }

    #[test]
    fn discover_repos_excludes_noise_and_stale_worktree_pointers() {
        let base = std::env::temp_dir().join(format!("ghsan_core_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let super_dir = base.join("super");
        let real = super_dir.join("realRepo");
        let build_bb = super_dir.join("build_bitbucket");
        let agnirahas = super_dir.join("agnirahas.bitbucket.org");
        let stray = super_dir.join("strayCopy");
        let claimed = base.join("elsewhere");
        let stray_gitdir = base.join("stray_gitdir");

        fs::create_dir_all(super_dir.join(".git")).unwrap();
        fs::create_dir_all(real.join(".git")).unwrap();
        fs::create_dir_all(build_bb.join(".git")).unwrap();
        fs::create_dir_all(agnirahas.join(".git")).unwrap();
        fs::create_dir_all(&stray).unwrap();
        fs::create_dir_all(&claimed).unwrap();
        fs::create_dir_all(&stray_gitdir).unwrap();
        fs::write(
            stray.join(".git"),
            format!("gitdir: {}\n", stray_gitdir.display()),
        )
        .unwrap();
        fs::write(
            stray_gitdir.join("config"),
            format!("[core]\n\tworktree = {}\n", claimed.display()),
        )
        .unwrap();

        let excludes = default_excludes();
        let found = discover_repos(&[base.clone()], 6, &excludes);
        let _ = fs::remove_dir_all(&base);
        assert_eq!(
            found,
            vec![
                lexical_abs(&super_dir).to_string_lossy().into_owned(),
                lexical_abs(&real).to_string_lossy().into_owned(),
            ]
        );
    }
}
