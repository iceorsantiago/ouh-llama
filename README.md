# Ouh Llama

[![CI](https://github.com/iceorsantiago/ouh-llama/actions/workflows/ci.yml/badge.svg)](https://github.com/iceorsantiago/ouh-llama/actions/workflows/ci.yml)
![Electron 45](https://img.shields.io/badge/Electron-45-47848F)
![License: MIT](https://img.shields.io/badge/license-MIT-green)

A private desktop chat for the [Ollama](https://ollama.com) models on your own computer. Nothing leaves the machine: the app talks only to Ollama on `127.0.0.1:11434`, and chats are stored as files in your home folder. An optional **Agent mode** lets a local model work with your files and run commands, with an approval card before every command.

![Agent mode demo: the user turns on Agent, picks the shop-report folder and asks how many orders are in sales.csv; an approval card shows the command "wc -l sales.csv", the user clicks Allow once, and the local model answers that there are 48 orders.](docs/demo-agent.gif)

*Agent mode with the real `qwen3.5:4b` model on Ollama and made-up sample data.*

![Ouh Llama, light theme](docs/screenshots/chat-light-1280.png)

**Status:** a personal project, used daily on Debian 13 (Wayland, niri) with an RTX 4050 laptop. Linux only; macOS and Windows are not built or tested.

## Download and install

Ouh Llama runs on Linux (x86-64) and needs [Ollama](https://ollama.com) running on the same computer with the models you want. Download the files from the [latest release](https://github.com/iceorsantiago/ouh-llama/releases/latest), then check them:

```sh
sha256sum -c SHA256SUMS --ignore-missing
```

**Debian or Ubuntu (.deb):**

```sh
sudo apt install ./local-chat_0.1.0_amd64.deb   # then open "Ouh Llama" from the app menu, or run local-chat
sudo apt remove local-chat                       # uninstall; your chats in ~/.local/share/local-chat stay
```

**Any distribution (AppImage):**

```sh
chmod +x Ouh-Llama-0.1.0-x64.AppImage
./Ouh-Llama-0.1.0-x64.AppImage
```

If the AppImage cannot mount itself (no FUSE), run it with `--appimage-extract-and-run`. Distributions that block unprivileged user namespaces, such as Ubuntu 24.04 and later, stop the Chromium sandbox an AppImage relies on; use the `.deb` there. The packages are not signed: the SHA256 check above is how you know a download is the released file.

Agent mode creates its own Python environment for PDF, Word, PowerPoint and Excel files the first time it needs one, which needs `python3-venv`.

## Highlights

- **Security-first Electron:** sandboxed renderer with context isolation, a strict CSP, validated IPC, Electron fuses set, and loopback-only HTTP that refuses redirects and proxies.
- **Crash-safe local storage:** atomic writes, `.bak` copies, daily snapshots, schema migrations, and explicit recovery choices instead of silent overwrites.
- **Streaming chat** over Ollama's NDJSON API, with cancel, retry, "thinking" blocks, image input and Markdown sanitized by DOMPurify.
- **Agent mode:** a tool-calling loop (list, read, find, write, edit, trash, run commands, run Python for documents) with per-chat approvals and a hard refusal of `sudo`.
- **Tested:** 179 unit tests (`node --test`) and 13 end-to-end suites that drive the real app against a mock Ollama in a throwaway `HOME`, including accessibility scans with axe-core.
- **User-level install:** `install.sh` and `doctor.sh` build, test, package and check the app with no root access.

## Architecture

```text
┌──────────── Renderer (sandboxed, no Node) ────────────┐
│ app.js · markdown.js (marked + DOMPurify) · styles   │
└───────────────┬──────────────────────────────────────┘
                │ contextBridge (preload.cjs), validated IPC
┌───────────────▼──────────────── Main process ────────┐
│ ipc.cjs ─ store.cjs (files, backups, snapshots)      │
│        ─ chat-stream.cjs / pull.cjs ─ ollama.cjs ────┼──► Ollama, 127.0.0.1:11434 only
│        ─ agent.cjs ─ agent-tools.cjs (fs, bash, py)  │
│        ─ log.cjs (metadata only)                     │
└──────────────────────────────────────────────────────┘
```

## Install from source

Requirements: Node 24 (only to build; `fnm` is fine), and Ollama running as a service with the models you want.

```sh
./install.sh                          # npm ci, unit tests, package, install for this user (no sudo)
./install.sh --replace-old-launcher   # also points the old GTK "Local Chat" menu entry at the new app (backed up)
./install.sh --rollback               # puts the old launcher back and removes the new app
./install.sh --uninstall              # removes the app; chats stay
./doctor.sh                           # checks the install, data, Ollama and models; changes nothing
```

The install puts:

- the app in `~/.local/lib/local-chat/`;
- a launcher script at `~/.local/bin/local-chat`;
- a menu entry at `~/.local/share/applications/local-chat.desktop` (Wayland app ID `local-chat`);
- icons under `~/.local/share/icons/hicolor/`.

No install option ever touches your chats.

## Modes

| Mode | Model | Thinking | Use |
| --- | --- | --- | --- |
| Instant | `qwen3.5:2b` | off | Quick replies, translations, short drafts |
| Everyday (default) | `qwen3.5:4b` | off | General chat, writing, screenshots, coding |
| Everyday · Think | `qwen3.5:4b` | on | Math and multi-step tasks |
| High Effort | `qwen3.5:9b` | on | Harder questions; slower, partly on the CPU with a 6 GB GPU |

- **Choosing a mode:** pick one from the menu in the toolbar (`Ctrl M`). The **Think** chip in the message box switches between Everyday and Everyday · Think. In Instant and High Effort the chip is unavailable and says why.
- **Missing model:** if a mode's model isn't installed, the app offers to install it or to choose another mode.
- **Context:** requests use a 4096-token context. Old turns are dropped first, and the message you just sent is always kept.

## Using it

- **Sending and stopping:** Enter sends, Shift+Enter adds a new line. Esc stops a reply and keeps what was written so far. Retry replaces the reply without repeating your message.
- **Thinking:** shown as a collapsed "Thought for N s" block.
- **Chats:** saved automatically and grouped by day. Drafts and the chosen mode come back after a restart. Search with `Ctrl K`, start a new chat with `Ctrl N`, and see all shortcuts with `Ctrl /`.
- **Images:** attach up to 3 PNG, JPEG or WebP images to a message. Any mode whose model reports vision to Ollama can read them, which includes all three qwen3.5 tags; a text-only model gets a clear message instead.
- **Export:** save a chat as Markdown or JSON anywhere you're allowed to write. The **⋯** menu has export and the theme.
- **Theme:** Match the system, Light, Dark, **Day and night hours** (light from 7 am to 7 pm on Ecuador time, America/Guayaquil, dark from 7 pm to 7 am; works whatever the computer's time zone), or **Sunrise and sunset**. Sunrise and sunset is light while the sun is up where you are and dark after sunset. The times are worked out offline from a location you confirm once; the app suggests one from your time zone.
- **The llama:** follows what the app is doing (ready, loading a model, thinking, writing, working hard on the CPU, asleep, confused, stopped). Click it, or press Enter on it, and it reacts and says what is going on. It stays still if your system asks for reduced motion, and **Show the llama** in the ⋯ menu turns it off.
- **Agent mode:** press **Agent** in the message box and Ouh Llama works on your computer as you, with your file permissions.
  - **Folders:** the folder button next to Agent opens **Folders for this chat**. There you see the working folder (**Change…**), add more folders with **Add folder…**, or remove them. You can also drag a folder from the file manager onto the window. Dragging a file instead puts its full path in your message.
  - **Paths:** type any path (absolute, `~/…`, or relative to the working folder). It can list, read and **find** files anywhere your account can ("where is receipt.pdf?" answers with the full path).
  - **File changes:** creating and editing files, making folders and moving things to the Trash happen **without asking** while the ⋯ menu setting **Agent: change files without asking** is on (the default). Turn it off and each change shows an approval card first.
  - **Commands:** commands always show an approval card first. Examples: a Python venv and `pip install`, `npm init`, running scripts, git. The card offers **Allow once**, **Allow … for this chat** or **Deny**, and you can edit the command before it runs.
  - **Documents:** it can make PDF, Word (.docx), PowerPoint (.pptx) and Excel (.xlsx) files, charts and images by running a Python script, shown in an approval card like a command (you can read and edit it). The script runs with Ouh Llama's own Python in `~/.local/lib/local-chat-python` (fpdf2, python-docx, python-pptx, openpyxl, matplotlib, Pillow), which `install.sh` sets up, or the app sets up on first use (about 60 MB).
  - **sudo:** it never uses `sudo` or your password. A command that needs root is refused, and Ouh Llama tells you what to run in your terminal.
  - **What you see:** each step shows what happened: the file and its size, or the command with its live output and exit code. Esc stops the turn and kills a running command, and steps are saved with the chat.
  - **Requirements:** commands see your desktop session's PATH with fnm's default Node first, as in your terminal. Agent needs a model that reports tool support (all three qwen3.5 tags do) and uses an 8192-token context.
- **Without Ollama:** the app still opens and shows your chats, and tells you how to start Ollama (`systemctl start ollama`, which asks for your password because Ollama runs as a system service). Ouh Llama never starts or stops the service itself.

## Where things are

| What | Where |
| --- | --- |
| Chats (an index, one file per chat, images by hash, `.bak` files, 7 daily snapshots) | `~/.local/share/local-chat/` (folders 0700, files 0600) |
| Log (metadata only, never prompts or replies) | `~/.local/state/local-chat/logs/main.log` |
| Electron profile | `~/.config/local-chat/` |
| Agent mode's Python (for documents) | `~/.local/lib/local-chat-python/` |

If a data file is damaged, the app keeps the original bytes and offers explicit choices: restore from the backup or a snapshot, or start empty with the old files set aside. It never overwrites anything silently.

## Security model

- **Renderer:** one sandboxed window with context isolation and no Node. A strict CSP: scripts, styles and fonts come from the app only, and the renderer makes no network requests of its own. Navigation and pop-ups are blocked.
- **Main process:** owns the filesystem, dialogs, logs and HTTP to Ollama. Ollama traffic is loopback HTTP only, refuses redirects and bypasses proxies. Every IPC argument is validated in main, and errors come back as fixed messages.
- **Agent mode:** listing, reading and finding run without asking. File changes run without asking only while that setting is on, and each one is shown as a step. Commands always wait for your approval, unless you allowed commands for the current chat, which lasts until the app closes. Commands with `sudo`, `pkexec`, `su`, `doas` or `run0` are refused before they run, as are Python scripts that start them through `subprocess` or `os`. Python scripts need the same approval as commands. Commands run in a login bash shell as your user, with your normal network access, so `pip install` works. Stop kills the command's whole process group. File contents and command output are treated as data.
- **Model output:** Markdown is rendered with vendored `marked` and sanitized with DOMPurify. Links ask before opening, and only http(s) links can open.
- **Packaging:** Electron fuses are set: no RunAsNode, no `NODE_OPTIONS` or `--inspect`, and the app loads only from its asar. The asar integrity fuse is set but not enforced on Linux.

## Development

```sh
npm ci
npm start                               # run from source
npm test                                # unit tests (node --test)
LC_E2E_HEADLESS=1 npm run test:e2e      # 13 end-to-end suites, throwaway HOME, mock Ollama
npm run test:live                       # visible window against the real Ollama
npm run test:e2e:packaged               # the e2e matrix against a packaged build (--app <path> for another)
```

- **Isolation:** automated tests never contact the real Ollama; they point at a mock or at a dead port.
- **Installed app:** `LC_E2E_APP=<path>` runs any suite against an installed binary. Adding `LC_E2E_LAUNCHER=1` starts it through a desktop entry with `gio launch`.

Layout:

- `src/main/` (main process)
- `src/preload/` (the bridge)
- `src/renderer/` (UI, with vendored libraries and fonts)
- `test/unit`, `test/e2e`, `test/live`
- `docs/design/` (front-end spec and mockups)
- `docs/screenshots/` (screenshots of the installed app)

## Licenses

The app is MIT; see [LICENSE](LICENSE). Its internal ID, folders and executable are `local-chat` (the app's earlier name). Bundled third-party code and fonts:

- [marked](https://github.com/markedjs/marked) (MIT);
- [DOMPurify](https://github.com/cure53/DOMPurify) (Apache-2.0 or MPL-2.0);
- [Inter](https://github.com/rsms/inter) (SIL OFL 1.1).

Their license texts are in `src/renderer/vendor/` and `src/renderer/fonts/`. The llama mascot and icon are original artwork made for this app.
