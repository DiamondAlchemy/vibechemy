# Getting started: zero to operational

This walkthrough takes you from a clean Mac to a working Vibechemy fleet. You will install the app,
sign in to the agent CLIs you want to use, register a git repository, launch an orchestrator, and
merge an isolated worker's changes locally. On Windows 11 x64, jump to
[Windows 11 (x64)](#windows-11-x64) for Windows prerequisites, setup, updating, uninstalling, and
known limits, then continue with sections 3–6 below.

Vibechemy is BYOK: every CLI runs against your own vendor account or subscription. For signing in,
Vibechemy does not store vendor credentials or proxy model access, and its Install/Log in buttons
only launch the vendor's own flow in a visible terminal pane — the sign-in itself is always between
you and the vendor (see [README.md](./README.md) for the optional usage panel's opt-in credential
reads). You can do the CLI setup in your terminal before you open the app, or from the in-app
roster.

## 1. What you need (macOS)

For Windows 11 x64 prerequisites, jump to [Windows 11 (x64)](#windows-11-x64).

**For the packaged macOS app (Apple Silicon):**

- macOS (Apple Silicon)
- Git
- Homebrew and `tmux`
- At least one supported agent CLI, installed and signed in
- A local git repository for your first project

The packaged app does not require Node.js, Xcode Command Line Tools, or Python 3 (note that
`npx vibechemy` needs Node.js only to run `npx`; you can also download the `.dmg` directly from
GitHub Releases).

**Additionally, when building from source on macOS:**

- A current **Node.js 22** release (with `npm`)
- Xcode Command Line Tools
- Python 3

If you do not have Homebrew, install it from [brew.sh](https://brew.sh/), then open a new Terminal
window. Install `tmux`:

```bash
brew install tmux
```

Check your prerequisites for the packaged app:

```bash
git --version
tmux -V
```

If you are building from source on macOS, also install Xcode Command Line Tools (`xcode-select
--install`), Python 3 (`brew install python` if missing), and a current Node.js 22 release from
[nodejs.org](https://nodejs.org/) or your preferred Node version manager, then verify:

```bash
node --version
npm --version
xcode-select -p
python3 --version
```

Do not continue with a source build until those commands succeed and `node --version` reports a
current Node 22 release.

## 2. Install and launch Vibechemy

### Fast path: the packaged app (macOS, Apple Silicon)

```bash
npx vibechemy
```

That downloads the latest [release](https://github.com/DiamondAlchemy/vibechemy/releases),
verifies its checksum, installs it under `~/.vibechemy/app`, and launches it — about two
minutes on ordinary broadband. You can also grab the `.dmg` from the releases page directly.
Two notes:

- Release builds are not yet notarized with Apple: if macOS blocks the first launch,
  right-click the app and choose **Open** once. That is a one-time step.
- The packaged app updates itself: it downloads updates in the background and installs a staged
  update the next time the app quits (your terminals' tmux sessions survive the restart). When an
  update is ready you'll also see a green **⟳ Update ready** chip in the title bar — click it to
  restart and apply the update right away.

The packaged app uses `~/Library/Application Support/vibechemy/` and MCP port 4880. On Windows 11
x64, see [Windows 11 (x64)](#windows-11-x64) for the Windows setup and source instructions; on Intel
Mac or Linux — or to hack on Vibechemy itself — run from source below.

### From source (macOS and Linux)

Clone the public repository and install its locked dependency tree:

```bash
git clone https://github.com/DiamondAlchemy/vibechemy.git
cd vibechemy
npm ci
```

`npm ci` builds or installs the Electron-native `better-sqlite3` and `node-pty` modules. On macOS,
the Xcode Command Line Tools and Python 3 requirement above are what make building native modules
from source possible.

The first install downloads Electron and compiles those native modules — expect it to take
**10–20 minutes** depending on your connection, mostly in silence. That is normal; it is not hung.

Start Vibechemy in development mode:

```bash
npm run dev
```

Keep that Terminal window open while you use the app. Press Control-C there when you want to stop
the development process.

On first development launch, Vibechemy creates:

- `~/Library/Application Support/vibechemy-dev/vibechemy.sqlite` for projects, settings, activity,
  knowledge, and standards;
- `~/Library/Application Support/vibechemy-dev/mcp-token`, an owner-only bearer token for the MCP
  control plane;
- `~/Library/Application Support/vibechemy-dev/boot.log`;
- `~/.vibechemy/orchestrator-dev/`, containing generated MCP configuration and the orchestrator
  briefing for the built-in lead CLIs.

A packaged build uses `~/Library/Application Support/vibechemy/`, `~/.vibechemy/orchestrator/`, and
MCP port 4880 instead. Development mode uses port 4881 so both identities can coexist.

### Linux notes (from source only, contributed)

Linux is not a supported platform: there is no packaged build and the maintainer has not tested it.
The from-source steps above are reported to work there: an outside contributor ran them on Ubuntu
24.04 and contributed the Linux handling described here. Three things differ from macOS:

- **Prerequisites.** In place of the Xcode Command Line Tools, install a C/C++ toolchain
  (`build-essential` on Debian and Ubuntu, `@development-tools` on Fedora), and install `tmux` with
  your package manager.
- **Clipboard.** Dragging in a pane copies through a clipboard tool: `wl-clipboard` on Wayland,
  `xclip` or `xsel` on X11. Vibechemy picks the one that matches the display it runs under. With
  none installed, a plain drag highlights but copies nothing; hold Shift while you drag to select
  and copy with the terminal's own selection instead. After installing a tool, open a new pane.
- **Electron's sandbox helper.** If `npm run dev` exits with `The SUID sandbox helper binary was
  found, but is not configured correctly`, give the helper the owner and mode Electron expects. Run
  the two commands separately, and again after every `npm ci`:

  ```bash
  sudo chown root:root node_modules/electron/dist/chrome-sandbox
  sudo chmod 4755 node_modules/electron/dist/chrome-sandbox
  ```

  Do not pass `--no-sandbox` instead: it turns the sandbox off for every child process.

On Linux the development files live under `~/.config/vibechemy-dev/` in place of
`~/Library/Application Support/vibechemy-dev/`. Voice dictation has not been tested on Linux.

### Updating Vibechemy (from source on macOS and Linux)

To update a source checkout on the branch you have checked out, stop the running app first
(Control-C in its Terminal window), then in the same folder you cloned before:

```bash
cd vibechemy
git pull
npm install
npm run dev
```

`git pull` updates the branch you have checked out, `npm install` syncs any dependency changes, and
`npm run dev` runs the native rebuild step (`rebuild:electron`) on every start. Your database and
settings live outside the checkout — `~/Library/Application Support/vibechemy-dev/` on macOS, or
`$XDG_CONFIG_HOME/vibechemy-dev` (normally `~/.config/vibechemy-dev`) on Linux — and are kept across
`git pull` (a newer version can still upgrade the database when it starts). There is no need to
clone again — a second clone just leaves a stray copy on disk.

### Upgrading from 1.0.0 (macOS)

Three changes you will notice when moving from 1.0.0 on macOS:

- **Per-account Claude config folders:** Each extra Claude account now launches with its own
  `CLAUDE_CONFIG_DIR` under `~/.vibechemy/profiles/<id>/config` (and its own
  `CLAUDE_SECURESTORAGE_CONFIG_DIR` under `~/.vibechemy/profiles/<id>`), keeping its own
  `history.jsonl`, `.claude.json`, and scoped Keychain sign-in. When a profile launches, Vibechemy
  links selected shared items from `~/.claude` (such as projects, skills, and existing settings
  files) when the account has no entry of its own; any file or directory the account already owns is
  kept.
- **Removing an extra account attempts to delete its sign-in:** Removing an extra Claude account in
  **Settings → Agents** now also attempts to purge its `~/.vibechemy/profiles/<id>` folder
  (unlinking shared symlinks without touching `~/.claude`) and remove that account's scoped macOS
  Keychain sign-in entry from your Mac.
- **No new macOS runtime dependencies:** Vibechemy still requires `tmux` exactly as in 1.0.0, with
  nothing else to install.

### Optional: Voice dictation (macOS only)

Vibechemy can turn speech into terminal input with Parakeet running entirely on your Mac. No audio
or transcript is sent to a cloud service. Focus a terminal pane, hold **Right-Option**, speak, and
release; the transcript is inserted without submitting it. **Settings → Voice** can optionally add
a separate Enter after each transcript. Voice dictation is macOS only; the Windows build omits the
speech engine and **Settings → Voice** reports that it is unavailable on Windows.

The on-device model is optional and takes about 600 MB installed. Download it with **Settings →
Voice → Download model (~600 MB)**, which opens the bundled downloader in a visible shell pane, or
run this from the Vibechemy repository:

```bash
./scripts/fetch-parakeet.sh
```

## Windows 11 (x64)

Vibechemy runs natively on **Windows 11 x64**. `tmux` is not needed on Windows: panes run inside a
small per-user background session host that keeps them alive when you close the Vibechemy window,
and reopening Vibechemy reattaches to them. When you actually want to stop the host and close every
pane (for example, before updating or uninstalling), use **File → Quit and Close All Panes...** from
the menu bar.

Two platform differences up front: there is **no automatic update on Windows yet**, and **on-device
voice dictation is macOS only**.

### Prerequisites

**For all Windows 11 x64 installs (packaged setup or from source):**

- Windows 11 (x64)
- [Git for Windows](https://git-scm.com/downloads/win) on your `PATH` (required for isolated
  worktrees — without Git for Windows on `PATH`, a worker cannot be isolated and runs in the project
  folder itself)
- At least one supported agent CLI installed and signed in on your `PATH`
- A local git repository for your first project

**Additionally, for building and running Vibechemy from source:**

- A current [Node.js 22](https://nodejs.org/) release (x64) with `npm` (an agent installed through
  npm has its own Node requirement — see that agent's package)

You do **not** need `tmux` or WSL. Installing from source uses prebuilt native modules for
`better-sqlite3` and `node-pty` (ConPTY) when the vendor publishes one for your Node and Electron
version, so Visual Studio or a C++ compiler is normally not needed.

Verify Git in PowerShell:

```powershell
Get-Command git
git --version
```

If you are building and running Vibechemy from source (or installing an npm-based CLI such as
OpenCode), also verify Node and `npm.cmd` (use `npm.cmd` instead of bare `npm`, because Windows
PowerShell blocks `npm.ps1` under its default execution policy):

```powershell
Get-Command node, npm.cmd
node --version
npm.cmd --version
```

### Install with the Windows setup

The Windows setup (`vibechemy-<version>-setup.exe`) is attached to
[GitHub Releases](https://github.com/DiamondAlchemy/vibechemy/releases) from version 1.1.0 on.
Download it from the [latest release](https://github.com/DiamondAlchemy/vibechemy/releases/latest)
and double-click it. Running from source (the section below) works too.

- **Unsigned setup and SmartScreen:** The Windows setup is not code-signed yet. Windows Defender
  SmartScreen may show a **"Windows protected your PC"** prompt. Click **More info**, confirm the
  file name starts with `vibechemy-` and ends with `-setup.exe`, and click **Run anyway** if
  offered.
- **Current-user install, no Administrator prompt:** In a normal run, the setup wizard installs for
  your current user into `%LOCALAPPDATA%\Programs\vibechemy` and asks for no Administrator rights —
  no UAC prompt, no Windows service, no scheduled task, and no firewall rule. If Windows ever asks
  for Administrator approval, click **No** and cancel.
- **Shortcuts:** Setup creates Start Menu and Desktop shortcuts and offers to launch Vibechemy
  when finished. Vibechemy does not register start-at-login.
- **Data locations:** The installed app stores its SQLite database, `mcp-token`, `boot.log`, and
  session-host records under `%APPDATA%\vibechemy\`; a development run (`npm.cmd run dev`) uses
  `%APPDATA%\vibechemy-dev\`. Shared orchestrator configs and extra Claude account folders live
  under `%USERPROFILE%\.vibechemy\`, and each project's shared memory lives in
  `<project>\.vibechemy\` beside that repository. The MCP server listens on
  `http://127.0.0.1:4880/mcp` (`4881` in development).

### Run from source on Windows

In PowerShell (using `npm.cmd`, since PowerShell blocks `npm.ps1` under its default execution
policy):

```powershell
git clone https://github.com/DiamondAlchemy/vibechemy.git
cd vibechemy
npm.cmd ci
npm.cmd run dev
```

`npm.cmd ci` installs prebuilt native binaries for `better-sqlite3` and verifies the pinned
`node-pty` ConPTY prebuilds when the vendor publishes one for your Node and Electron version, so a
compiler is normally not needed. Development mode uses `%APPDATA%\vibechemy-dev\` and port `4881`,
so it can sit beside an installed copy. Extra Claude accounts live under
`%USERPROFILE%\.vibechemy\profiles` for both copies, so do not copy an account list between a
development copy and an installed copy and then remove an account in one while the other runs a pane
on it.

### Agents and sign-in on Windows

You install and sign in to each agent CLI yourself in a terminal pane (or in PowerShell / Windows
Terminal). Open **Settings → Agents** inside Vibechemy to see what Vibechemy found on your machine
(`installed` with version, `launcher only` with the path and why the session host refuses to start
it, or `not installed`) and sign-in status. For a supported agent that is not installed, the card
shows an **Install** button that types that vendor's Windows install line into a visible shell
pane; the button is absent when the agent is already installed or when Vibechemy cannot start its
launcher. If you want to use Claude, Codex, or Grok as an **orchestrator** on Windows, install the
vendor's native Windows build: an orchestrator starts with a briefing containing quotes and line
breaks that a `.cmd` launcher cannot carry, so an npm `.cmd` shim is refused as an orchestrator (it
still works as a worker). If the agent is missing, the **Install** button on the Agents page runs
the native Windows installer; if an npm `.cmd` shim is already installed, it already counts as
installed and the **Install** button is hidden — run the vendor's manual Windows PowerShell install
command from [Section 3](#3-install-and-sign-in-to-your-agents) below and refresh or relaunch
Vibechemy so the native executable is found. When an agent is installed (or `launcher only`), is
not confirmed signed in, and has a login command Vibechemy can safely type into PowerShell, a
**Log in** button runs that vendor's sign-in command in a visible pane. If you use multiple Claude
accounts on Windows, manage them in the **Extra Claude accounts** block inside the Claude Code card
under **Settings → Agents** (shown once Claude Code is installed) and click **Sign in** to complete
`/login` in the pane that opens.

### Updating on Windows

There is no automatic updater on Windows yet. To install a new release (from version 1.1.0 on):

1. Open Vibechemy and choose **File → Quit and Close All Panes...** from the menu bar, then confirm.
   Setup never kills running panes — if Vibechemy or its background session host is still running,
   setup refuses without changing anything.
2. Download and run the new `vibechemy-<version>-setup.exe` from
   [Releases](https://github.com/DiamondAlchemy/vibechemy/releases).

For a source checkout, close panes with **File → Quit and Close All Panes...**, then run
`git pull`, `npm.cmd ci`, and `npm.cmd run dev` in PowerShell (`git pull` updates the branch you
have checked out, and `npm.cmd run dev` runs the native check/rebuild hook on every start). Your
data is kept across updates in these locations:

- Installed app data (database, settings, logs, `mcp-token`): `%APPDATA%\vibechemy\`
- Development (`npm.cmd run dev`) app data: `%APPDATA%\vibechemy-dev\`
- Shared orchestrator configs and extra Claude account folders: `%USERPROFILE%\.vibechemy\`
- Per-project shared memory: `<project>\.vibechemy\` beside each registered repository

### Uninstalling on Windows

1. Stop Vibechemy and its background session host first with **File → Quit and Close All Panes...**
   (the uninstaller also refuses while panes are running and never kills them).
2. Open **Settings → Apps → Installed apps**, find **Vibechemy**, and click **Uninstall** (or run
   `%LOCALAPPDATA%\Programs\vibechemy\Uninstall vibechemy.exe`).

Uninstall removes `%LOCALAPPDATA%\Programs\vibechemy`, the Start Menu and Desktop shortcuts, the
cached installer copy under `%LOCALAPPDATA%\vibechemy-updater`, and its per-user install/uninstall
registry keys.

The normal uninstall **keeps your data**: `%APPDATA%\vibechemy\` (and `%APPDATA%\vibechemy-dev\` if
you ran from source), `%USERPROFILE%\.vibechemy\`, and each repository's `<project>\.vibechemy\`
stay intact unless you delete them yourself.

### Known Windows limits

- **Windows 11 x64 only** (Windows on ARM and older Windows versions are not supported).
- **No automatic updates yet:** installing an update requires closing every pane first with
  **File → Quit and Close All Panes...**.
- **Voice dictation is macOS only.**
- **Security software that blocks WMI process creation is not handled.**
- **Isolated worktrees and `node_modules`:** When a worker is spawned isolated, Vibechemy links the
  project's `node_modules` into the new worktree using a directory symbolic link. On Windows, that
  requires **Windows Developer Mode** (**Settings → System → For developers**) or an elevated app;
  without it, the worktree starts with no `node_modules` and the agent has to run the install
  itself.
- **Multiple Claude accounts on Windows:**
  - A pane keeps the account it started with — you cannot switch accounts inside a running pane on
    Windows.
  - Removing an account deletes its sign-in and is refused while one of its panes is running.
  - After a failed start that could not be confirmed stopped, that account cannot be removed until
    the app restarts.
  - Development and installed copies share `%USERPROFILE%\.vibechemy\profiles` for extra Claude
    accounts, so do not copy an account list between them and remove an account in one while the
    other runs a pane on it.
  - There is no per-account plan or usage line.
- **`.cmd` launchers:**
  - Pressing `Ctrl+C` in a program started through a `.cmd` launcher can leave
    `Terminate batch job (Y/N)?` in the pane.
  - A launcher whose folder or arguments contain `"`, `%`, `!`, `^`, a line break, or (in the
    path) `&` is refused instead of started.
  - A Claude, Codex, or Grok **orchestrator** starts with a briefing containing quotes and line
    breaks that a `.cmd` launcher cannot carry, so an agent installed as an npm `.cmd` shim is
    refused as an orchestrator (it still works as a worker). Install the vendor's native Windows
    build if you want that agent as your orchestrator (if the agent is missing, the **Install**
    button on **Settings → Agents** runs that installer; if an npm `.cmd` shim is already installed,
    the button is hidden — run the manual Windows PowerShell install command in Section 3 and
    relaunch so the native program is found).

## 3. Install and sign in to your agents

The shipped worker roster is Shell, Claude Code, Codex, Antigravity, Cursor, Grok, Kimi Code,
OpenCode GLM, and OpenCode MiniMax (the OpenCode chips are an editable roster — any provider/model
OpenCode supports can be added; see its section below). The orchestrator picker offers the
supported lead variants. Shell uses your normal shell and needs no vendor login.

**Settings → Agents** shows each agent CLI's live state as chips — installed (with version), or on
Windows `launcher only` if only an unlaunchable `.cmd`/`.bat` launcher was found, plus signed-in
status — along with **Install** and **Log in** buttons that run the vendor's own flow in a visible
terminal pane. On Windows, the **Install** button appears for a supported agent that is not
installed (and is absent if the agent is already installed or cannot be started) and types that
vendor's Windows install line into a PowerShell pane; **Log in** appears when the agent is installed
(or `launcher only`), is not confirmed signed in, and has a login command Vibechemy can safely type.
For signing in, Vibechemy never proxies or stores credentials: it only detects the vendor's auth
artifact and launches the vendor flow so you complete sign-in yourself in that pane (see
[README.md](./README.md) for the optional usage panel's opt-in credential reads). The roster also
edits Claude/Codex lead and worker models, extra Claude account profiles, OpenCode model slugs, and
custom agent commands.

The manual steps below show both **macOS and Linux** and **Windows (PowerShell)** commands where
they differ — in Windows PowerShell use `npm.cmd` instead of bare `npm` (default execution policy
blocks `npm.ps1`) and `Get-Command` instead of `command -v`. You can operate with one signed-in
agent. Complete every subsection whose agent you want available as a working chip in Vibechemy.

### Claude Code

**Account:** a Claude account with a Claude Pro or Max subscription that includes Claude Code.

Install (macOS and Linux):

```bash
npm i -g @anthropic-ai/claude-code
```

Install (Windows PowerShell — or use the **Install** button in **Settings → Agents**):

```powershell
irm https://claude.ai/install.ps1 | iex
```

Sign in:

```bash
claude
```

Complete the first-run flow. If Claude asks for authentication inside the session, enter `/login`
and finish the vendor flow.

Verify (macOS and Linux):

```bash
command -v claude
claude --version
```

Verify (Windows PowerShell):

```powershell
Get-Command claude
claude --version
```

Run `claude` once more and submit a harmless prompt such as “Reply with OK.” Claude is ready when it
answers without returning to a login screen. Vibechemy uses Claude for both lead and worker presets;
you can change their model names separately under **Settings → Agents**.

#### Optional: add more Claude subscriptions

Vibechemy can keep additional Claude logins in isolated credential stores:

1. Open **Settings → Agents → Extra Claude accounts** (on Windows, this block appears inside the
   Claude Code card once Claude Code is installed).
2. Select **+ Add account** and give the account a recognizable label.
3. Choose **Orchestrator only** for a lead chip, or **Orchestrator + worker** for both chip types.
4. Click **Sign in** on that account row (or close Settings, open the orchestrator **＋** picker,
   and summon the named account).
5. Complete Claude's first-run login in that pane. Enter `/login` if Claude asks for it. On Windows,
   if no browser opens automatically, copy the link shown in the pane into your browser.
6. Submit a harmless prompt and confirm that the named account answers.

Repeat those steps for each additional Claude subscription. When one or more named accounts exist,
the generic Claude lead choices are hidden from the summon picker; delete the named rows to bring
the generic choices back — note that on Windows removing an account deletes its sign-in and its own
configuration folder under `~/.vibechemy/profiles/<id>`, and on macOS the app attempts to delete
that folder and the account's scoped Keychain sign-in entry. On Windows, see
[Known Windows limits](#known-windows-limits) for per-pane and removal rules.

### Codex

**Account:** a ChatGPT account whose subscription includes Codex.

Install (macOS and Linux):

```bash
npm i -g @openai/codex
```

Install (Windows PowerShell — or use the **Install** button in **Settings → Agents**):

```powershell
powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"
```

Sign in:

```bash
codex login
```

Follow the browser flow and return to your terminal when it completes.

Verify (macOS and Linux):

```bash
command -v codex
codex --version
```

Verify (Windows PowerShell):

```powershell
Get-Command codex
codex --version
```

Start `codex` and submit a harmless test prompt. It is ready when it answers without asking you to
sign in. You can set different lead and worker model/effort values under
**Settings → Agents**; blank values use the Codex CLI defaults.

### Antigravity

**Account:** the Google account that has access to Antigravity. The maintained setup data does not
name a specific paid plan.

Install (macOS and Linux):

```bash
curl -fsSL https://antigravity.google/cli/install.sh | bash
```

Install (Windows PowerShell — or use the **Install** button in **Settings → Agents**):

```powershell
irm https://antigravity.google/cli/install.ps1 | iex
```

Sign in by starting it:

```bash
agy
```

The first run opens Google Sign-In. Complete it with the Google account you want the agent to use.

Verify (macOS and Linux):

```bash
command -v agy
agy --version
```

Verify (Windows PowerShell):

```powershell
Get-Command agy
agy --version
```

Run `agy` and submit a harmless test prompt. A successful response is the authentication check;
Vibechemy does not rely on a separate Antigravity status command.

### Cursor

**Account:** the Cursor account and subscription you use for Cursor's terminal agent.

Install (macOS and Linux):

```bash
curl https://cursor.com/install -fsS | bash
```

Install (Windows PowerShell — or use the **Install** button in **Settings → Agents**):

```powershell
irm 'https://cursor.com/install?win32=true' | iex
```

On Windows, the vendor's installer may name the program `agent`, while Vibechemy looks for
`cursor-agent` (including `%LOCALAPPDATA%\cursor-agent`); if Vibechemy cannot find `cursor-agent`
after you refresh **Settings → Agents**, the Cursor chip will read **not installed** whatever your
own terminal finds.

Sign in:

```bash
cursor-agent login
```

Verify (macOS and Linux):

```bash
command -v cursor-agent
cursor-agent --version
cursor-agent status
```

Verify (Windows PowerShell, if `cursor-agent` is present):

```powershell
Get-Command cursor-agent
cursor-agent --version
cursor-agent status
```

On macOS and Linux (and on Windows when `cursor-agent` is present), do not continue until
`cursor-agent status` reports that you are logged in.

### Grok

**Account:** the X account whose SuperGrok or X subscription includes access to Grok Build.

Install (macOS and Linux):

```bash
curl -fsSL https://x.ai/cli/install.sh | bash
```

Install (Windows PowerShell — or use the **Install** button in **Settings → Agents**):

```powershell
irm https://x.ai/cli/install.ps1 | iex
```

Sign in by starting it:

```bash
grok
```

Complete the X-account sign-in shown on first run.

Verify (macOS and Linux):

```bash
command -v grok
grok --version
```

Verify (Windows PowerShell):

```powershell
Get-Command grok
grok --version
```

Run `grok` and submit a harmless test prompt. It is ready when it answers without showing the
first-run login again.

### Kimi Code

**Account:** a Kimi account whose plan includes Kimi Code.

Install (macOS and Linux — Homebrew users can `brew install kimi-code` instead):

```bash
curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash
```

Install (Windows PowerShell — or use the **Install** button in **Settings → Agents**):

```powershell
irm https://code.kimi.com/kimi-code/install.ps1 | iex
```

Sign in with the device-code flow:

```bash
kimi login
```

Verify (macOS and Linux):

```bash
command -v kimi
kimi --version
```

Verify (Windows PowerShell):

```powershell
Get-Command kimi
kimi --version
```

Run `kimi` and submit a harmless test prompt. It is ready when it answers without asking you to
sign in again. The Usage panel's Kimi Code card reads the same login.

### OpenCode with GLM and MiniMax

**Accounts:** OpenCode is the client. The two shipped worker models use your Z.AI Coding Plan and
MiniMax accounts respectively. Sign in only to one if you intend to use only that provider.

Install (macOS and Linux):

```bash
npm i -g opencode-ai
```

Install (Windows PowerShell — or use the **Install** button in **Settings → Agents**):

```powershell
npm.cmd i -g opencode-ai
```

Start the provider login flow (macOS and Linux):

```bash
opencode auth login
```

Start the provider login flow (Windows PowerShell — use `opencode.cmd` so PowerShell does not pick a
blocked `.ps1` shim):

```powershell
opencode.cmd auth login
```

Choose Z.AI and complete its prompts. Run `opencode auth login` (`opencode.cmd auth login` in
Windows PowerShell) again, choose MiniMax, and complete that provider's prompts.

Verify the binary and confirm both model slugs are visible (macOS and Linux):

```bash
command -v opencode
opencode --version
opencode models
```

Verify (Windows PowerShell):

```powershell
Get-Command opencode.cmd
opencode.cmd --version
opencode.cmd models
```

The shipped model slugs are:

- `zai-coding-plan/glm-5.3`
- `minimax/MiniMax-M3`

Test each provider directly (macOS and Linux):

```bash
opencode -m zai-coding-plan/glm-5.3
opencode -m minimax/MiniMax-M3
```

Test each provider directly (Windows PowerShell):

```powershell
opencode.cmd -m zai-coding-plan/glm-5.3
opencode.cmd -m minimax/MiniMax-M3
```

In each session, submit a harmless prompt and confirm that the selected provider answers. If a slug
changes, run `opencode models` (`opencode.cmd models` in Windows PowerShell), then update the
corresponding row in the **Models — each row is a spawn chip** block under **Settings → Agents**
(on Windows, this block appears inside the OpenCode card once OpenCode is installed). Each row
becomes a worker chip; newly opened panes use the edited slug.

**OpenCode is not limited to GLM and MiniMax.** Those two are just the shipped defaults of an
editable roster: any provider/model that OpenCode supports can become a worker chip. Run
`opencode models` (`opencode.cmd models` in Windows PowerShell) to see what your signed-in providers
offer, then add a row in the **Models — each row is a spawn chip** block under **Settings → Agents**
(inside the OpenCode card on Windows once OpenCode is installed; enter a label plus the
`provider/model` slug, **+ Add model**) — the chip appears immediately, no restart needed. You can also just ask your orchestrator to do it:
its `configure_agents` tool adds and removes OpenCode models conversationally. Either way, the
provider must be signed in (`opencode auth login`) first, or OpenCode silently falls back to its
default model.

### Any other CLI

Vibechemy can launch any terminal agent with a command line:

1. Use the vendor's install page when Vibechemy's maintained roster has no install command.
2. Install and sign in from your terminal using the vendor's flow.
3. Run `command -v` (macOS and Linux) or `Get-Command` (Windows PowerShell) with that CLI's binary
   name, then start it and complete one test prompt.
4. Open Vibechemy's gear button, find **Settings → Agents → Custom agents**, and select
   **+ Add agent**.
5. Enter a label and launch command. The saved row becomes a live worker chip.

Custom commands are split on spaces, so the program's or wrapper's path must not contain a space
(put it on your `PATH` or in a folder without spaces; quoted arguments are not shell-parsed). A
simple line such as `agent-cli --model example` works; put a complex launch in a small executable
wrapper script in a folder without spaces and use its path as the command. (By contrast, the
**Personal Agent** slot's separate **Command** field accepts a path containing spaces.)

Vibechemy does not ship a Gemini CLI preset. Google's built-in roster entry is Antigravity (`agy`).
You can still add Gemini CLI or another Google agent through **Custom agents**, using the vendor's
current install and sign-in documentation.

## 4. Launch your first fleet

### Register a project

Use a clean local git repository for this walkthrough.

1. In the left rail, select **＋ Add workspace**.
2. Enter a display name.
3. Enter the repository's absolute path, or select **Browse…** and choose the folder.
4. Select **Add project**.
5. Confirm the new workspace is selected in the left rail.

You can also drag a repository folder from Finder or File Explorer onto the workspace area. Vibechemy registers the
folder; it does not copy or upload your repository.

### Summon an orchestrator

1. In the left rail's orchestrator dock, select the **＋** button.
2. Choose a lead CLI that you installed and verified above: Claude, Codex, Grok, or an OpenCode
   variant.
3. Watch its real terminal pane. On its first line it receives an operating briefing and should
   report that it is ready for your goal.

The fleet wiring is automatic for these built-in leads. On boot, Vibechemy mints the MCP token and
generates CLI-specific, lead-only configuration. Claude receives a generated MCP config, Codex gets
invocation-scoped MCP overrides, OpenCode gets a dedicated config, and Grok gets a dedicated config
home. The lead starts with the Vibechemy tools and operating briefing already loaded. Ordinary
worker panes do not receive spawn or merge powers.

You do not need to edit those generated files or add Vibechemy to each vendor's global MCP config.

### Spawn and steer a worker

Give the orchestrator a small, concrete first task. For example:

> In the selected project, inspect the repository, then spawn one isolated Codex worker to add a
> small documentation improvement. Have it run the relevant checks. Do not merge until you have
> reviewed its output and diff.

The orchestrator can discover the selected project and roster, load project memory and standards,
and call `spawn_worker`. For code work, it uses `isolate:true`, which gives an agent worker (other
than Shell — a Shell pane always runs in the project folder) its own git worktree and `vc/` branch
when the project is a git repository and `git` is on your `PATH` — otherwise the worker runs in the
project folder itself, so confirm the worker shows a `vc/` branch before handing it edits (if the
branch chip is not visible, widen the pane; on Windows, linking `node_modules` into the new worktree
uses a directory symbolic link and needs Windows Developer Mode or an elevated app — without it the
worktree starts without `node_modules` and the agent has to install dependencies itself). The worker
appears as a visible terminal on the canvas.

To redirect it while it is running, tell the orchestrator exactly what to send:

> Tell the existing worker to keep the change to one file and run the documentation check again.

The orchestrator uses `send_to_worker`; it should not spawn a replacement for a worker that already
has the right context. You can also click the worker pane and type directly into its terminal.

For a manual spawn, use the bottom command bar: leave **Isolate** on, open **Agents**, and select an
agent chip. Manual worker panes do not receive an opening task automatically, so type the task into
the new pane yourself.

### Review and merge

1. Wait for the worker to report its checks and stop changing files.
2. Ask the orchestrator to use `read_output` and `get_diff`, or inspect the worker terminal yourself.
3. Open **Review & merge** from the right-hand rail.
4. Select the worker's `vc/` branch and read the displayed diff.
5. If the result and checks are good, select **Merge**. If not, steer the same worker and review the
   updated diff. Use **Discard** only when you intend to delete that isolated work.

`merge_worker` and the **Merge** button merge into the local project only. Vibechemy does not push or
deploy the result. Note that an orchestrator can call `merge_worker` without a separate confirmation
dialog in the app — reviewing before a merge is a workflow you instruct the orchestrator to follow,
not a lock.

## 5. Configure the Personal Agent slot

The Personal Agent slot is for an assistant CLI you already use. It becomes a named orchestrator in
the summon picker and can receive the end-of-day knowledge handoff.

1. Install and sign in to that CLI using its vendor instructions.
2. Verify it from your terminal with `command -v` (macOS and Linux) or `Get-Command` (Windows
   PowerShell), its version command if the vendor provides one, and a successful test prompt.
3. Open Vibechemy's gear button and find **Settings → Personal agent**.
4. Set **Label** to the name you want in the summon picker.
5. Set **Command** to the binary name or an absolute executable path.
6. Put any whitespace-separated arguments in **Args**.
7. Close Settings, select **＋** in the orchestrator dock, and choose your Personal Agent label.

Vibechemy sends this slot an orchestration briefing when it starts and can send it an end-of-day
oversight briefing from the eye button in the title bar. Because the slot accepts an arbitrary CLI,
Vibechemy cannot generate that vendor's MCP configuration. To let it call the fleet tools, configure
the CLI as an external MCP client using the next section. Built-in lead presets do not need that
manual step.

As with custom agents, Personal Agent arguments are split on whitespace rather than parsed by a
shell. Use an executable wrapper script when the launch requires quoting or shell expansion.

## 6. Connect an external MCP client

Use this for a Personal Agent or any MCP client running outside a built-in orchestrator pane.
Configure a remote Streamable HTTP MCP server with:

- **Server name:** `vibechemy`
- **Packaged URL:** `http://127.0.0.1:4880/mcp`
- **Development URL:** `http://127.0.0.1:4881/mcp`
- **Header:** `Authorization: Bearer <the contents of mcp-token>`

On **macOS**, read the bearer token with:

```bash
# Development (npm run dev):
cat "$HOME/Library/Application Support/vibechemy-dev/mcp-token"

# Packaged build:
cat "$HOME/Library/Application Support/vibechemy/mcp-token"
```

On **Windows (PowerShell)**, read the bearer token with:

```powershell
# Development (npm.cmd run dev):
Get-Content "$env:APPDATA\vibechemy-dev\mcp-token"

# Packaged build:
Get-Content "$env:APPDATA\vibechemy\mcp-token"
```

Treat the token like a password. Do not commit it, paste it into an issue, or expose the MCP port
beyond your machine. The server binds to `127.0.0.1`.

MCP client configuration formats differ. Use the client's vendor documentation for the exact place
to enter a Streamable HTTP URL and authorization header. After connecting, confirm the client can
list Vibechemy tools and call `list_projects` before you rely on it as an orchestrator.

## 7. Troubleshooting

### Vibechemy says `tmux` is required (macOS and Linux)

`tmux` is only required on macOS and Linux (Windows uses the built-in background session host). On
macOS, install it and verify the binary:

```bash
brew install tmux
command -v tmux
tmux -V
```

Quit and relaunch Vibechemy after the command succeeds.

### A native module reports `NODE_MODULE_VERSION`

The native modules must be built or fetched for the process that loads them. For
Vibechemy/Electron:

```bash
# macOS and Linux:
npm run rebuild:electron
npm run dev
```

```powershell
# Windows (PowerShell):
npm.cmd run rebuild:electron
npm.cmd run dev
```

For Node-based tests, rebuild for Node first (`npm run rebuild:node` and `npm test` on macOS/Linux;
`npm.cmd run rebuild:node` and `npm.cmd test` in Windows PowerShell).

On Windows, some tests create directory symbolic links. Run the suite with **Windows Developer
Mode** on (**Settings → System → For developers**) or from an elevated PowerShell; without either,
those tests fail.

On macOS, if compilation fails before the ABI step, re-check `xcode-select -p` and
`python3 --version`.

### A CLI works in your terminal but Vibechemy cannot find it

The roster card for that CLI shows **not installed** (or, on Windows, **launcher only** if only a
`.cmd`/`.bat` launcher was found that the session host refuses to start — see
[Known Windows limits](#known-windows-limits)).

On **macOS**, a GUI process can start with a smaller `PATH` than Terminal. Vibechemy asks your login
shell for its path and also checks the common Homebrew and `~/.local/bin` locations. Verify that the
binary is visible to a login shell:

```bash
/bin/zsh -ilc 'command -v claude'
```

Replace `claude` with the missing binary. If that command fails, add the CLI's install directory to
your login-shell `PATH`, open a new Terminal, verify it again, and restart Vibechemy. On
**Windows**, check `Get-Command claude` in PowerShell and confirm its directory is on your user
`PATH`, then restart Vibechemy. For a Personal Agent on either platform, you can enter the binary's
absolute path in its separate **Command** field (which accepts paths with spaces); for a custom
agent, its command line is split on spaces, so put the binary or wrapper on your `PATH` or in a
folder without spaces.

### Port 4880 or 4881 is already in use

Find the process holding the relevant port:

```bash
# macOS and Linux:
lsof -nP -iTCP:4880 -sTCP:LISTEN
lsof -nP -iTCP:4881 -sTCP:LISTEN
```

```powershell
# Windows (PowerShell):
Get-NetTCPConnection -LocalPort 4880,4881 -State Listen
```

Stop the conflicting process if it is safe to do so. To run a development checkout on another port,
set `MCP_PORT` when launching:

```bash
# macOS and Linux:
MCP_PORT=4891 npm run dev
```

```powershell
# Windows (PowerShell — child process so MCP_PORT does not stay set in this terminal):
cmd.exe /d /c "set MCP_PORT=4891&& npm.cmd run dev"
```

Set `MCP_PORT` (and any other Vibechemy environment variable) for one process only — never user-wide
or system-wide — because every Vibechemy copy running under your account would read it. Vibechemy
regenerates its built-in lead configs with the override. External MCP clients must use
`http://127.0.0.1:4891/mcp` for that run.

### A summoned pane is waiting at a trust or first-run prompt

The pane is a real vendor terminal, so the vendor can pause before accepting Vibechemy's opening
briefing or task. Click the pane, read the prompt, and approve the repository only if you trust it.
Finish any first-run choice or login request. If the original task is still staged after that, press
Enter; if it disappeared, send the task again from the orchestrator or type it directly into the
worker pane.

## Operational checklist

You are fully operational when all of these are true:

- Vibechemy starts (`npm run dev` on macOS, `npm.cmd run dev` in Windows PowerShell, or the packaged
  app) and shows no `tmux`, session-host, or MCP-port error.
- Every agent chip you intend to use shows installed (and, where detectable, signed in) in
  **Settings → Agents** and has passed a test-prompt check.
- Your git repository is registered and selected as a workspace.
- A built-in orchestrator starts, reports ready, and can call `list_projects`.
- An isolated worker appears on a `vc/` branch and accepts follow-up instructions.
- **Review & merge** shows its diff and can merge approved work locally.
- Any configured Personal Agent can see the Vibechemy MCP tools through its external-client setup.
