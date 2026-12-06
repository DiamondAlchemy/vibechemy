<div align="center">

# Vibechemy

### One orchestrator. Your whole fleet.

[![License: MIT](https://img.shields.io/badge/License-MIT-6ea8ff?style=flat)](./LICENSE)
[![Platform: macOS & Windows](https://img.shields.io/badge/platform-macOS%20(Apple%20Silicon)%20%7C%20Windows%2011%20x64-lightgrey?style=flat)](#what-it-is-not)
[![Stars](https://img.shields.io/github/stars/DiamondAlchemy/vibechemy?style=flat&logo=github)](https://github.com/DiamondAlchemy/vibechemy/stargazers)
[![Built with Electron](https://img.shields.io/badge/Electron-191970?logo=electron&logoColor=white)](https://www.electronjs.org/)

Summon a single agent. It holds your project's context and directs every other model for you —
spawning them into isolated git worktrees, steering them mid-task, reading their diffs, running
their tests.

**You describe the outcome. It writes the prompts.**
More conversation than prompt engineering — one thread instead of six terminals.

[Quickstart](#quickstart) · [What it is](#what-it-is) · [Getting started](./GETTING-STARTED.md)

<img src="docs/media/hero.png" width="100%"
     alt="Vibechemy cockpit: four AI coding agents - Kimi, Claude Opus, Grok and OpenCode/MiniMax - running in parallel in live tmux terminals on a freeform canvas, each in its own isolated git worktree" />

<sub><b>Four agents, four vendors, one workspace.</b> Each in an isolated git worktree, all visible at once.</sub>

</div>

---

Three AI CLIs in three terminals, and you're the one carrying context between them. Vibechemy
inverts that: you brief one orchestrator, and it does the carrying.

## What it does

- **You talk to one agent, not six.** Summon an orchestrator — Claude, Codex, Grok, whichever you
  already pay for — and it gets an authenticated MCP control plane: spawn a worker, steer it
  mid-task, read its diff, run its checks, merge it. You describe the goal once; it dispatches the
  rest.
- **It's a conversation, not prompt engineering.** You say what you want the way you'd say it to a
  colleague — *"the login retry is flaky, and I want the fix reviewed hard before it lands."* The
  orchestrator writes the actual prompts: the constraints, the paths, the standards to hold to,
  which model, how much reasoning effort. It can write a better brief than you'd dash off, because
  it's the one holding the project's context. You stopped prompting; you're just talking.
- **It already knows your project.** Every agent Vibechemy spawns is injected with the project's
  shared memory, coding standards and knowledge base *before it writes a line*. The orchestrator
  isn't guessing at your conventions, and the fleet stops re-solving and re-breaking the same
  things.
- **It routes work by model strength — on your policy.** You record which model is for what
  ("Kimi for UI, Codex at high effort for backend audits"), and that policy rides into the
  orchestrator's context. It then picks the model *and* the reasoning effort per task. The
  judgement is yours; the dispatch is automatic.
- **One frontier seat, many cheap hands.** The model that needs your project's context and
  judgement is the orchestrator. The workers grinding through rote edits, mechanical refactors and
  test runs don't. So a frontier seat directs while MiniMax, GLM or a small fast model does the
  volume. On flat-rate plans your scarce frontier quota buys decisions instead of boilerplate; on
  metered keys it's the same arithmetic in dollars. A per-agent usage panel shows what's left on
  each plan, so you can see where the burn actually goes.
- **Only the orchestrator gets the tools.** A plain worker pane is just the CLI — it is not given
  the control plane, so it cannot spawn, merge, or deploy itself. Treat that as a division of
  labour rather than a sandbox: see the boundaries section below for what it is not.
- **Isolated agent workers get their own git worktree.** When an agent worker (other than Shell — a
  Shell pane always runs in the project folder) is spawned with isolation on in a git repository and
  `git` is on your `PATH`, it gets its own worktree and `vc/` branch rather than editing your main
  checkout directly; otherwise it runs in the project folder itself.
- **You can see all of them working.** Real terminals on a freeform canvas — watch, type into,
  scroll, rearrange. On macOS each pane runs in `tmux`; on Windows panes run in a small per-user
  background session host that keeps running after the window closes until you choose
  **File → Quit and Close All Panes...**.
- **Local merges, reviewable by branch.** Review each isolated worker's diff and merge locally;
  Vibechemy never pushes. An orchestrator can call `merge_worker` without a separate confirmation
  prompt in the app, so reviewing before a merge is a workflow you instruct the orchestrator to
  follow rather than a lock.

## What it doesn't do

Being precise about this, because the line matters:

- **It doesn't summon itself.** You open the orchestrator and give it a goal. Vibechemy starts
  nothing on its own, on a schedule or otherwise.
- **It doesn't decide which model is best.** It follows the routing policy you record. Out of the
  box it has no opinion about your vendors.
- **It doesn't push, deploy, or merge without you.** Merges are local and reviewed. Deploys run
  only a recipe you wrote, only when you say so.
- **It doesn't proxy your credentials to run agents.** BYOK always: Vibechemy drives the CLIs you
  are already signed into, and each one authenticates itself. The optional usage panel is the one
  exception — see the boundaries section below for exactly what it reads.

## Why this exists

I'm not a career software engineer. I run a real business in a physical, regulated industry and I
needed to ship and operate my own software without a dev team. So I built the machine that lets one
operator command many coding agents at once — watch them work in real terminals, review their diffs,
and merge the good ones. **Vibechemy** is the open-source core of that machine: the orchestration
shell, with the business-specific and proprietary parts removed.

> **Who made this:** Built by [DiamondAlchemy](https://github.com/DiamondAlchemy).
> The full private rig runs my actual company; Vibechemy is the reusable core.

---

## What it is

A desktop app (Electron + React + TypeScript) that turns a wall of terminals into a controllable
fleet:

- **Terminal grid** — every agent runs in a real terminal you can watch, type into, and scroll
  (backed by `tmux` on macOS, or a small per-user background session host on Windows that stays
  running when the window closes until **File → Quit and Close All Panes...**). If an agent is
  working, you see it working.
- **Optional voice dictation (macOS only)** — hold Right-Option anywhere in the app, speak, then release; the
  transcript types into the focused terminal pane. A local Parakeet model runs fully on-device, so
  audio never leaves your machine. Voice is strictly opt-in: Vibechemy ships without the model and
  stays dormant until you download it (~600 MB) from **Settings → Voice**. If you do not want voice,
  simply never download it.
- **Spawn / steer / review** — launch an agent from a preset into its own **isolated git worktree**,
  send it follow-up instructions, view its diff, and merge it locally when it's good.
- **Agent roster** — bring your own CLIs (Claude Code, Codex, OpenCode — with an editable model
  roster covering any provider it supports — and any command-based agent). Settings
  shows which CLIs are installed and signed in, with Install / Log in buttons that launch the
  vendor's own flow in a visible terminal pane. Presets are data; add your own.
- **MCP control plane** — an authenticated Model Context Protocol server so an orchestrator agent can
  drive the whole fleet through tools (`spawn_worker`, `send_to_worker`, `get_diff`, `merge_worker`, …).
- **Personal Agent slot** — wire in your own assistant/agent CLI as a first-class orchestrator with an
  end-of-day handoff (see below).
- **Free-form canvas** — arrange panes freely on a starfield canvas, annotate with notes / ink / frames
  while you think.
- **Institutional memory** — a per-project knowledge base, coding-standards set, and shared memory that
  gets injected into every agent's context so the fleet stops re-solving and re-breaking the same things.
- **One consistent gesture contract** — the same click / scroll / select / copy behavior on every pane,
  no matter which CLI is inside it (see the cheat sheet below).

## What it is *not*

Vibechemy is the **core**, not a whole rig. Deliberately left out (they're business-specific or still
private): media/image generation, an always-on assistant brain, and remote-rig control. Features may
flow out to this public repo over time, or they may not. No roadmap promises.

Supported on **macOS (Apple Silicon)** and **Windows 11 x64**. Linux is not tested yet.

On Windows, panes run inside a small per-user background session host instead of `tmux` so they
survive window close; use **File → Quit and Close All Panes...** to stop the host cleanly. In a
normal run, the Windows setup (`vibechemy-<version>-setup.exe`, attached to GitHub releases from
version 1.1.0 on; until that release is published, Windows users run from source) installs for the
current user without Administrator rights and is unsigned; automatic updates are not wired on
Windows yet, and on-device voice dictation is macOS only. Known Windows limits: Windows 11 x64
only; security software that blocks WMI process creation is not handled; linking `node_modules` into
isolated worktrees requires Windows Developer Mode or an elevated app (otherwise the worktree starts
without `node_modules`); installing an update
requires closing every pane first (**File → Quit and Close All Panes...**); with extra Claude
accounts, a pane keeps the account it started with (no in-pane switch), there is no per-account plan
or usage line, removing an account deletes its sign-in and is refused while one of its panes runs
(and after a failed start that could not be confirmed stopped, until the app restarts), and
development and installed copies share `%USERPROFILE%\.vibechemy\profiles` so do not copy an account
list between them and remove an account in one while the other runs a pane on it; `Ctrl+C` in a
`.cmd`-launched program can leave `Terminate batch job (Y/N)?`; launchers whose folder or
arguments contain `"`, `%`, `!`, `^`, a line break, or (in the path) `&` are refused instead of
started; and Claude, Codex, or Grok orchestrators need the vendor's native Windows build rather than
an npm `.cmd` shim (if the agent is missing, the **Install** button on **Settings → Agents**
installs that build; if an npm `.cmd` shim is already installed, the button is hidden — run the
vendor's manual Windows install line in [GETTING-STARTED.md](./GETTING-STARTED.md#3-install-and-sign-in-to-your-agents)
and relaunch so the native program is found; `.cmd` shims still work for workers). See
[GETTING-STARTED.md](./GETTING-STARTED.md#windows-11-x64) for the full Windows notes.

---

## Quickstart

macOS (Apple Silicon) — download, verify, and launch the latest release:

```bash
npx vibechemy
```

Windows 11 x64 — the unsigned current-user setup (`vibechemy-<version>-setup.exe`) is attached to
[GitHub Releases](https://github.com/DiamondAlchemy/vibechemy/releases) from version 1.1.0 on;
until that release is published, run from source below (see
[Windows 11 setup](./GETTING-STARTED.md#windows-11-x64)).

Or run from source on macOS:

```bash
git clone https://github.com/DiamondAlchemy/vibechemy.git
cd vibechemy
npm ci
npm run dev        # launches the app in dev
```

Or on Windows (PowerShell — use `npm.cmd`, because Windows PowerShell blocks `npm.ps1` under its
default execution policy):

```powershell
git clone https://github.com/DiamondAlchemy/vibechemy.git
cd vibechemy
npm.cmd ci
npm.cmd run dev    # launches the app in dev
```

Full walkthrough: [GETTING-STARTED.md](./GETTING-STARTED.md).

Then:

1. Register a project (point it at a git repo on your machine, or drag a folder from Finder or File Explorer onto the sidebar).
2. Open the agent roster and make sure at least one CLI agent is installed and signed in.
3. Spawn an agent worker (other than Shell — a Shell pane always runs in the project folder) with
   isolation on — when the project is a git repository and `git` is on your `PATH`, it opens in its
   own terminal with its own worktree and `vc/` branch (confirm the worker shows a `vc/` branch
   before handing it edits — widen the pane if the branch chip is not visible; otherwise it runs in
   the project folder itself).
4. Give it a task, watch it work, review its diff, and merge it locally (if you want to inspect the
   diff before an orchestrator merges, instruct it to wait for your approval — `merge_worker` has no
   separate confirmation dialog).

**Requirements:**
- **macOS (Apple Silicon):** `tmux`, Git, and at least one agent CLI on your `PATH` (the packaged
  app needs no Node, Xcode Command Line Tools, or Python; `npx vibechemy` uses Node to download it,
  or grab the `.dmg` from Releases). Building and running Vibechemy from source on macOS also needs
  a current **Node 22** release, **Xcode Command Line Tools** (`xcode-select --install`), and
  **python3** for native modules (`better-sqlite3`, `node-pty`).
- **Windows 11 x64:** **Git for Windows** on your `PATH` (required for isolated worktrees) and at
  least one agent CLI on your `PATH`; `tmux` is not needed. Building and running Vibechemy from
  source also needs a current **Node 22** release (x64); installing from source uses prebuilt native
  modules when the vendor publishes one for your Node and Electron version, so a compiler is
  normally not needed. (An agent installed through npm has its own Node requirement — see that
  agent's package.)

## Connecting your agents (it's automatic)

There is no MCP setup step for the built-in leads. Vibechemy **is** the MCP server: on first launch
it generates an auth token (stored in its app data folder as `mcp-token`; created with owner-only
file mode `0600` on macOS and Linux) and starts an authenticated control plane on `127.0.0.1:4880`
(`4881` in dev). When you summon a built-in
**orchestrator** from the dock, the app writes that CLI's own client config for it — Claude Code
gets a generated `--mcp-config`, Codex gets inline `-c mcp_servers.vibechemy.*` overrides, and so
on — so the pane opens already holding the fleet tools (`spawn_worker`, `send_to_worker`,
`get_diff`, `merge_worker`, …) plus an operating briefing that teaches it the protocol. A
**Personal Agent** receives the operating briefing automatically, but its MCP client must be
configured separately — see
[Configure the Personal Agent slot](./GETTING-STARTED.md#5-configure-the-personal-agent-slot).

Two deliberate boundaries:

- **Workers are not given the control plane.** Only summoned orchestrators get the tools, so a
  plain worker pane cannot spawn or merge anything itself. This is not isolation, and it is worth
  being precise about: on macOS every pane runs on one shared `tmux` server and inherits `$TMUX`, so
  a worker that went off-script could type into an orchestrator's pane — which does have the tools;
  on Windows panes run under your user account in the shared background session host, not a sandbox.
  Run workers you are willing to run; do not treat the split as a security boundary.
- **Bring your own keys.** Vibechemy never proxies a credential to run an agent — you install and
  sign in to each CLI yourself, and it detects the result. The **usage panel** is the exception:
  to show how much quota you have left, some providers require reading a token from disk and
  sending it to that vendor's own API. Anything that reads the macOS Keychain, or writes back to a
  CLI's credential file, is off until you switch it on.

Power-user path: any external MCP client can drive the same control plane directly — point it at
`http://127.0.0.1:4880/mcp` with `Authorization: Bearer <contents of mcp-token>`.

## The terminal gesture cheat sheet

Every pane behaves the same, whichever CLI is inside it:

| Gesture | What it does |
|---|---|
| **Click** an unfocused pane | Focus it — start typing immediately |
| **Scroll wheel** | Scroll that pane's own transcript / scrollback |
| **Option-drag** (macOS) / **Alt-drag** (Windows) | Select text (auto-copies to clipboard) |
| **Right-click** | Copy / Paste menu |
| **⌘C / ⌘V** (macOS) | Standard copy / paste (on Windows, select to auto-copy or use Right-click Copy / Paste) |

The whole point: you never have to remember a different command per agent.

## The Personal Agent slot

Point the "Personal Agent" setting at your own assistant CLI (command + args + a display name). It
becomes a first-class orchestrator you can summon, and it receives an end-of-day handoff — a single
prompt telling it to pull the day's activity and tidy the knowledge base. It's the seam where your own
agent plugs into the cockpit; the app ships with the slot empty for you to fill.

---

## Architecture (one paragraph)

`src/main/` is the Electron main process (all the real logic — sessions via `tmux` on macOS and
the background session host on Windows, git, the MCP server, the stores). `src/preload/` is the typed IPC bridge. `src/renderer/` is the React UI. `src/shared/` is
pure, Node-free domain logic that carries the unit tests. Every subsystem has a `shared/` half so its
logic is testable without touching live services. Start at `src/main/index.ts`.

## License

MIT — see [LICENSE](./LICENSE). Use it, fork it, build your own cockpit.
