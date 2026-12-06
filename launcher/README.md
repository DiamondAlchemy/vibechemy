# vibechemy

Launcher for [Vibechemy](https://github.com/DiamondAlchemy/vibechemy) — command a fleet of AI
coding agents (Claude Code, Codex, OpenCode, Gemini, and more) from one terminal cockpit.

```sh
npx vibechemy
```

First run downloads the latest release (macOS, Apple Silicon), verifies its checksum against
the release's own update feed, installs it under `~/.vibechemy/app`, and launches it. On later
runs, `npx vibechemy` checks GitHub Releases for the latest release, launches that version if it
is already cached, and otherwise downloads it (the app also downloads updates in the background
and applies them on quit or when you click the title-bar update chip). On Windows 11 x64, use the
setup (`vibechemy-<version>-setup.exe`) attached to
[GitHub Releases](https://github.com/DiamondAlchemy/vibechemy/releases) from version 1.1.0 on,
or run from source.

- `npx vibechemy --from-source` — print the run-from-source instructions (any platform).
- Everything is MIT and BYOK: the app drives the agent CLIs you already have, on your own
  subscriptions. No accounts, no telemetry, no keys of ours.

Full docs: [GETTING-STARTED](https://github.com/DiamondAlchemy/vibechemy/blob/main/GETTING-STARTED.md)
