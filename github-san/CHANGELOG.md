# Changelog

## 1.19.5

- **Locate view:** Pinned the filter input bar (`#bar`) at the top of the panel so it remains visible while scrolling through the matches list (`#rows`), and reset list scroll to top when new search results arrive.
- **Diff navigation (`Alt+D` / `Shift+Alt+D`):** Added `githubSan.nextChange` and `githubSan.prevChange` — instead of wrapping back to the first change at the last hunk of a file, advancing past the last change opens the next changed file (across Github-san Changes, Git History commits, and built-in Git SCM diffs) and jumps to its first change (stopping at the last file rather than wrapping).
- **Resilient concurrent pushes:** Guarded scope-wide Commit / Commit & Push against duplicate in-flight runs, and added `cannot lock ref` recovery to `git push` so a concurrent ref-lock race when our exact `HEAD` already landed on the remote resolves cleanly instead of reporting a spurious failure (or rebases and retries once if another commit moved the remote ahead).

## 1.19.4

- **Locate view:** Space-separated terms now match all files and folders where those terms occur in sequence (e.g. `notes Atreya` matches `.*notes.*Atreya`, using ordered same-segment, cross-segment, and per-term glob probes).

## 1.19.3

- Scaled the **Open in OpenCode GUI** webview to match VS Code's `editor.fontSize` setting (`zoom: editorFontSize / 14` with viewport-compensated `width`/`height` and `h-dvh`/`h-screen` overrides so layout fits cleanly without overflow).

## 1.19.2

- Fixed **Open in OpenCode GUI** missing the user's favorite models (and hidden/shown model visibility & default variants): `OpencodeServerManager` now reads OpenCode Desktop (`drafts.sqlite`) and CLI (`model.json`) model preferences and seeds `opencode.global.dat:model` in `localStorage` via a lightweight loopback proxy before the embedded web UI boots.

## 1.19.1

- Added **Jump to Source** (`githubSan.jumpToSource`) to the Changes panel file context menu (and diff editor context menu) to open the actual source file and reveal it in the Explorer view.
- Fixed diff views copying `/tmp/...` paths: Changes diffs now open the real working-tree file on the right side and use a virtual `github-san-rev` URI carrying the actual repository path on the left (`HEAD`) side; History diffs also map temporary revision files back to their real repository paths for **Copy Path**, **Copy Hugo Path**, **Copy GitHub URL**, and **Open on GitHub**.

## 1.19.0

- New **Copy Hugo Path** (`Github-san: Copy Hugo Path`, right-click in Explorer/Editor/tab, `Ctrl+Shift+C`): copies the root-relative `js_include`-style URL for the file or folder — `/<repo>/content/…` without the `.md` suffix (`_index.md` collapses to its directory) and `/<repo>/static/…` with the file name kept. `Ctrl+Shift+C` no longer triggers VS Code's built-in Copy Relative Path (terminal copy still works when the terminal is focused).

## 1.18.3

- Fixed Locate folder matching for multi-segment queries: `mAdhvam/content/` now lists the directory itself (matched against the relative dir path) instead of only files within it; single-word queries keep precise basename matching, and folders are derived from both file probes so directly-matched files resolve their directory too.

## 1.18.2

- Fixed unreadable selected rows in the Repositories view: the branch summary, chevron, in-scope tag, and row buttons now use the active-selection foreground instead of staying grey (or link-blue) on the blue selection background.

## 1.18.1

- Fixed repeated fetch timeouts on giant repositories: sync now fetches only the tracked branch instead of every ref (a 46 GB repo's full fetch took over 4 minutes against a 60 s budget), network timeouts for fetch/push are 10 minutes, cancel actually aborts the in-flight git process, and `GIT_TERMINAL_PROMPT=0` fails auth prompts fast instead of stalling. Cancelled operations also no longer surface as scope failure toasts.

## 1.18.0

- Failure toasts across the commit/push/sync/pull flows now carry a Retry button that re-runs the failed action (scope-wide Commit/Commit & Push reuses the live message box; single-repo Commit & Push reuses the already-typed message instead of prompting again).

## 1.17.1

- Fixed Locate regex missing matches for multi-segment patterns: the indexed prefilter now probes every usable literal chunk (file-name plus directory-contents probes each) instead of only the longest one, so `.*kalpAntaram/.*dharmaH` finds the `dharmaH` folder and its files instead of drowning in the whole-repo probe. Literal searches with no matches and regex-looking text now suggest the `.*` toggle / `/…/` syntax.

## 1.17.0

- Locate now honors VS Code directory exclusions: the union of enabled `files.exclude` and `search.exclude` patterns is passed to every file probe (previously only the `files.exclude` core defaults applied, so `search.exclude` entries like build output still surfaced).
- Fixed `build_github`-style phantom repositories: repo discovery skips Hugo publish output (`build_github`, `public`), and directory resolution verifies `.git`-pointer ownership — a pointer whose gitdir claims a different worktree (or none of its own) no longer registers as a repo root, so build output shadowing another repo's gitdir resolves upward to the genuine enclosing repository instead.

## 1.16.1

- Fixed Locate regex search missing matches in large workspaces: regex mode previously scanned a blind capped file listing, so distinctive targets never entered the candidate pool. It now derives an indexed glob prefilter from the longest literal chunk of the pattern (e.g. `.*vAtsya-varadaH` probes `*vAtsya-varadaH*`) and filters in memory as before.

## 1.16.0

- Locate view accepts regular expressions: a `.*` toggle button switches the box into regex mode, and `/pattern/` or `/pattern/flags` works inline regardless of the toggle. Regexes match workspace-relative paths (files and folders alike); invalid patterns report inline instead of searching.

## 1.15.0

- Locate view now matches folders too: directory matches (bold, trailing `/`) list first, shallow-first; Enter/click on a folder reveals it in the Explorer tree, files behave as before.

## 1.14.0

- New **Locate** view in the Explorer sidebar: an inline filter box over workspace files, mirroring the Repositories view interaction — type to list matches (capped at 200, debounced, cancellable), Enter opens the first match pinned and reveals it in the Explorer tree, clicking opens a preview tab.

## 1.13.4

- Fixed a spurious untitled "Choose a repository" picker after every push/pull/sync: the extension invoked bare `git.refresh`, which core Git registers as repository-scoped and resolves via a repo picker whenever 2+ repositories are open. Refreshes are now repo-scoped (`git.refresh` with the repo Uri, skipped when core has no matching repo open) — or skipped, since core self-refreshes through its watchers.

## 1.13.3

- Sync and Pull no longer run a bare `git pull` (which aborted with "Need to specify how to reconcile divergent branches" when `pull.rebase` is unconfigured). Both now go through the same fetch-and-rebase integrator as the push paths: rebase-only, clean abort with no work lost, and safe submodule-pointer auto-resolution.

## 1.13.2

- Commit & Push / Push Submodules & Repository now fetch and rebase (never merge) local commits onto the fetched remote tip before pushing, so `! [rejected] (fetch first)` non-fast-forward failures heal automatically; dirty trees still refuse with a Sync/Pull message, moved submodule pointers are recorded in their own commit first, and submodule-pointer conflicts auto-resolve to the merged pushed tip when safe (otherwise the rebase aborts cleanly with no work lost).

## 1.13.1

- Fixed the OpenCode GUI panel rendering a blank "You need to enable JavaScript" page: the VS Code webview itself must allow scripts (sandbox flags accumulate down the frame tree, so the iframed app could not run any code).

## 1.13.0

- **Open in OpenCode GUI** (right-click a file in Explorer, editor, or editor tab): opens the OpenCode web GUI in the opposite editor pane, served from the file's project folder (same models/setup as the terminal), with a fresh session titled after the file and the file pre-attached as `@path` context — nothing is sent until you type. Servers are reused per project and shut down with the window (`githubSan.opencodeBin` overrides CLI auto-detection).

## 1.12.0

- Repositories and Changes are now inline webview panels: a filter box lives at the top of Repositories (live filtering, Enter jumps to the first match), and the commit message box lives at the top of Changes (prepopulated with the change summary, Ctrl+Enter-free Commit/Commit & Push buttons beside it, Reset restores the suggestion). Trees still start expanded, remember manual collapses, and right-clicking any row opens a context menu with the same actions as before (diffs, sync/pull/push, copy path, GitHub links).

## 1.11.0

- The commit message is now an inline box in the Source Control sidebar (Github-san section, same place as the repo trees) — prepopulated with a generated change summary like `Update 3 files in content, vedAH_yajuH`, refreshed with the tree without clobbering text you typed. Ctrl+Enter (or ✓) commits, Commit & Push and Reset-to-suggestion sit on its title bar.

## 1.10.0

- Repositories view title gains Expand All, Collapse All, and Find Repository (fuzzy search that reveals the repo and scopes the Changes view to it).
- Right-clicking an Outgoing/Incoming commit in the Changes view now offers Diff Commit with diff_san, Show Commit Patch, Open on GitHub, Copy Hash, and Copy Patch.

## 1.9.1

- The Repositories and Changes trees now start fully expanded (your manual collapse choices are still remembered afterwards).

## 1.9.0

- The Changes view now also lists repositories that are only ahead/behind (no working-tree edits), with expandable Outgoing/Incoming commit groups — clicking a commit opens its patch, so scoped ahead/behind counts are no longer a dead-end "No changes" message.
- New per-repository **Sync** (inline ⟳ button on repository rows: pull, then push anything ahead) and **Pull** (right-click, works in plain repos and submodules) actions.
- Repositories that are only ahead/behind (no working-tree edits) appear with expandable Outgoing/Incoming commit groups instead of a bare "No changes" message; clicking a directory inside a repository scopes to just that subdirectory (changes and sync lists filtered by path); refreshes coalesce and re-run on window focus so the views cannot get stuck stale.

## 1.8.0

- New **Repositories** and **Changes** views in the Source Control sidebar: repositories under the project folder shown as a directory tree with per-repo sync icons (`↑`/`↓`/dirty counts, branch, no-upstream/diverged states). Clicking a directory scopes the Changes view to repos below it (title shows the scope, `✕` clears it); changed files render as a tree and click through to HEAD↔working-tree diffs. Title-bar **Commit** / **Commit & Push** act on every repo in scope with one message (deepest-first, submodule-aware pushes).
- Right-click any repository row for single-repo Commit & Push, Push Submodules, Open on GitHub, Copy Path; right-click a changed file for Copy Path, Open on GitHub, or Diff with diff_san.

## 1.7.1

- Clicking a commit in the Git History view now opens the diff of the file history was invoked on (matched by new or pre-rename path), falling back to the first changed file only when it took no part in the commit.

## 1.7.0

- Right-click a commit in the Git History view → **Diff Commit with diff_san** (single-file commits open directly, multi-file commits ask which file).
- Right-click inside a history diff editor → **Diff with diff_san** opens that tab's own parent-vs-commit pair in local-diff-san (the repo-based action hides there since temp files live outside any Git repo).

## 1.6.0

- Clicking a commit in the Git History view now opens its first changed file as a proper side-by-side diff (raw patch stays available via right-click → Show Commit Patch), and the tree selects the file whose diff is open (including after double-F1 / double-Shift+F1 file jumps).
- Right-click a file in the history tree → **Diff with diff_san** opens that file's parent-vs-commit diff in local-diff-san.

## 1.5.0

- In commit diffs, double-press **F1** to close the current file and open the next file changed in the same commit (landing on its first hunk); double-press **Shift+F1** for the previous file (landing on its last hunk). Single presses still step between hunks, and a message tells you when there is no next/previous file.

## 1.4.0

- **Show Git File History** now opens a persistent **Git History** side-bar view instead of popups: commits for the file (newest first, follows renames) with each commit expandable to the files it changed (Added/Modified/Deleted/Renamed status). Click a file for its parent-vs-commit diff (F1 / Shift+F1 jump between hunks), click a commit for its full patch, and right-click any row for Open at Revision, Copy Hash/Patch, or Open Commit on GitHub. The view follows the active file (toggle in the title bar, `githubSan.fileHistoryFollowActiveEditor`).

## 1.3.2

- **Show Git File History** now offers **Show files changed in this commit** at the commit confirmation step: pick any file from that commit (with Added/Modified/Deleted/Renamed status) to open its parent-vs-commit diff, staying in the picker to diff further files.

## 1.3.1

- In commit diffs opened via **Show Git File History**, **F1** jumps to the next diff hunk and **Shift+F1** to the previous one (scoped to history diff tabs only, so F1 still opens the command palette everywhere else).

## 1.3.0

- Added **Show Git File History** (`githubSan.showFileHistory`) to Explorer, Editor, Editor Tab, and Source Control context menus: pick a commit from the file's history (newest first, follows renames), then view a side-by-side diff for that commit, open the file at that commit (read-only), copy the commit hash or full patch, or open the commit on GitHub.

## 1.2.4

- Added **Commit & Push** (`githubSan.commitAndPush`) to Explorer, Editor, and Editor Tab context menus (plus Command Palette) to save, stage/commit, and push the enclosing Git repository (and any ahead submodules).

## 1.2.3

- Added **Jump to Next `<details>` Tag** (`githubSan.nextDetailsTag`) and **Jump to Previous `<details>` Tag** (`githubSan.prevDetailsTag`) commands for navigating between opening `<details>` tags in Markdown files.

## 1.2.2

- Added Markdown `<details>...</details>` folding range support (`githubSan.foldMarkdownDetails`, default `true`), handling blocks with blank lines and nested `<details>` blocks alongside VS Code's built-in Markdown folding.

## 1.2.1

- Updated **Diff with `diff_san` (HEAD / Two Files)** to reuse an already-running `local-diff-san` server via `POST /api/compare` instead of spawning or restarting a new server instance.

## 1.2.0

- Added **Push Submodules & Repository** (`githubSan.pushWithSubmodules`) in the SCM title bar, Explorer context menu, Commit dropdown (**Commit & Push Submodules + Repo**), and Command Palette.
- Added **Enable Git Submodule Auto-Push** (`githubSan.enableSubmoduleAutoPush`) to configure `git config --global push.recurseSubmodules on-demand` and optionally install an idempotent bottom-up `.git/hooks/pre-push` hook.
- Added silent bottom-up submodule auto-push (`githubSan.autoPushSubmodules`, default `true`) after superproject pushes on machines where `push.recurseSubmodules` is not configured.

## 1.1.1

- Linked `diff_san` and `local-diff-san` installation READMEs in the extension description and documentation.

## 1.1.0

- Initial VS Code release matching `jetbrains_san/github-san` v1.1.0.
- Added **Open on GitHub** and **Copy GitHub URL** for Git submodules, worktrees, folders, and editor line selections.
- Added **Diff with `diff_san` (HEAD / Two Files)** integrating `local-diff-san` from Explorer, Editor, Editor Title, Source Control, and Command Palette.
