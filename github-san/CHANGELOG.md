# Changelog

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
