# Github-san tools (VS Code)

Visual Studio Code extension (`sanskrit-coders.github-san`) providing **Open on GitHub**, **Copy GitHub URL**, silent/explicit **Git Submodule Auto-Push**, and [`diff_san`](https://github.com/sanskrit-coders/diff_san) (`local-diff-san`) integration for files and folders inside Git submodules, worktrees, and multi-root workspaces.

## Install

- **VS Code Marketplace:** [Github-san tools (`sanskrit-coders.github-san`)](https://marketplace.visualstudio.com/items?itemName=sanskrit-coders.github-san) — or run `code --install-extension sanskrit-coders.github-san`
- **Open VSX Registry (Cursor, Windsurf, VSCodium, Antigravity):** [`sanskrit-coders/github-san`](https://open-vsx.org/extension/sanskrit-coders/github-san)
- **GitHub Releases:** [`sanskrit-coders/vscode_san/releases`](https://github.com/sanskrit-coders/vscode_san/releases)
- **JetBrains sister plugin:** [`sanskrit-coders/jetbrains_san`](https://github.com/sanskrit-coders/jetbrains_san)

## Features

- **Commit & Push** (`Github-san: Commit & Push`, available via right-click in Explorer, Editor, and Editor Tab): Saves unsaved files in the enclosing Git repository, commits staged changes (or stages all changes if none are staged), and pushes the repository (and any ahead submodules bottom-up).
- **Push Submodules & Repository** (`Github-san: Push Submodules & Repository`, `scm/title` upload button, Explorer context, and Commit dropdown **`Commit & Push Submodules + Repo`**): Pushes all ahead initialized submodules bottom-up first and then pushes the enclosing repository.
- **Silent Submodule Auto-Push on Unconfigured Machines** (`githubSan.autoPushSubmodules`, default `true`): Watches superproject pushes and silently pushes ahead submodule commits bottom-up when `push.recurseSubmodules` is not configured (skipping detached `HEAD` submodules cleanly).
- **Enable Git Submodule Auto-Push** (`Github-san: Enable Git Submodule Auto-Push`): Configures `git config --global push.recurseSubmodules on-demand` and optionally installs an idempotent bottom-up `.git/hooks/pre-push` hook so VS Code's built-in push and native `git push` automatically push submodules before the parent repository.
- **Open on GitHub** (`Github-san: Open on GitHub`): Opens files, folders, and submodule roots in your browser from Explorer, Editor, Editor Tab, Source Control (SCM), or Command Palette, with `#L...` line/selection anchors in active editors.
- **Copy GitHub URL** (`Github-san: Copy GitHub URL`): Copies the canonical GitHub URL directly to your clipboard.
- **Diff with `diff_san`** (`Github-san: Diff with diff_san (HEAD / Two Files)`):
  - **1 file or folder** inside a Git repo/submodule → diffs against `HEAD` (`local-diff-san <path>`).
  - **2 selected files** → compares both side by side (`local-diff-san <left> <right>`).
  - **3+ selected files** in Git repos → diffs all selected files against `HEAD` (`local-diff-san --head <paths...>`).
- **Markdown `<details>` Folding & Navigation**:
  - `githubSan.foldMarkdownDetails` (default `true`): Registers folding ranges for `<details>...</details>` blocks in Markdown files (including blocks with blank lines and nested `<details>` blocks) alongside VS Code's built-in heading/code-block folding.
  - `githubSan.nextDetailsTag` / `githubSan.prevDetailsTag` (**Jump to Next/Previous `<details>` Tag**): Navigates directly between opening `<details>` tags while skipping tags inside code blocks/comments.
- Resolves `.git` pointer files (`gitdir: ...`), worktree `commondir` configs, tracking branch names (e.g. `origin/content` → `content`), detached `HEAD` commits, and UTF-8 / Devanagari path segments.

## Prerequisites (`diff_san` binaries)

The **Diff with `diff_san`** command invokes `local-diff-san`. Install it following the [`local_diff/README.md`](https://github.com/sanskrit-coders/diff_san/blob/master/local_diff/README.md) and [`diff_san` overview README](https://github.com/sanskrit-coders/diff_san/blob/master/README.md):

```bash
pip install local-diff-san
# Or editable install from a local diff_san clone:
pip install -e /path/to/diff_san/pull_requests -e /path/to/diff_san/local_diff
```

## Configuration

- `githubSan.autoPushSubmodules`: Silently push ahead commits in initialized submodules bottom-up after a superproject push when `push.recurseSubmodules` is unset (default: `true`).
- `githubSan.diffSanExecutable`: Optional path to `local-diff-san`. When empty, searches `DIFF_SAN_BIN`, `PATH`, workspace `.venv/bin` / `venv/bin`, `~/gitland/python_venv/bin`, `~/.local/bin`, `~/.venv/bin`, `~/venv/bin`, and `~/gitland/sanskrit-coders/diff_san/.venv/bin`.
- `githubSan.foldMarkdownDetails`: Provide VS Code folding ranges for `<details>...</details>` blocks in Markdown files (default: `true`).

## Build, Test & Install

```bash
cd github-san
npm install
npm test
npm run package
code --install-extension build/github-san-1.2.4.vsix
```
