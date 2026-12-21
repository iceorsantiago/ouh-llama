# Local Chat design contract

Source: the front-end spec ([frontend-spec.json](frontend-spec.json), prompt_version 1, received 2026-11-19 during Day 1) and the approved mockups in [mockups/](mockups/). The spec covers how the renderer looks. The project build plan still won on scope, security and schedule. Where the two disagree, this file records it below.

The spec's `references.mockups` array had a trailing comma, which is invalid JSON. The stored copy fixes it, uses repo paths and adds mockup 4.

## Where each part lands

| Spec part | Day | Notes |
| --- | --- | --- |
| Mode menu: 4 presets, exact tags, one-line use, capability chips from `/api/show` | 4 (mapping), 10 (other installed models, Manage) | Live check 2026-11-19: all three qwen3.5 tags report `completion, vision, tools, thinking`. Chips show text/images/thinking. Hide the `agent` chip until agent mode is approved. |
| Shell: 52 px toolbar, 256 px sidebar, centered 720 px transcript, window controls on the right | 4 | Requires a frameless window (`frame: false`) with `-webkit-app-region: drag` on the toolbar, our own minimize/maximize/close buttons (44 px targets, labelled), and a drag region kept clear of controls. niri runs without server decorations, so this matches the desktop. |
| Composer: multiline, Enter / Shift+Enter, Send becomes Stop, status line (Thinking / Responding) | 4–5 | "Waiting for approval" only arrives with agent mode. |
| Sidebar groups Today / Previous 7 days, Search Ctrl+K, New chat Ctrl+N | 8–9 | |
| Ollama status dot + "Nothing leaves this computer" footer | 2 (status probe), 4 (UI) | Footer must name the state and next action when offline, e.g. "Ollama isn't running · Start it with systemctl". |
| Thinking block "Thought for N s", collapsed by default | 5, 12 | Matches the contract ("thinking is collapsed"). |
| Code blocks with language label and Copy; meta line model · mode · timing · tok/s with copy and retry | 11–12 | Syntax colors must pass AA on the code surface in both themes. tok/s comes from `eval_count / eval_duration`. |
| Attach button (file-picker images) | 13 | Clipboard paste is on the cut list. |
| Tokens → CSS custom properties, light + dark, 3:1 input border, focus rings | 14 | See the contrast table below. |
| Mascot (8 states), app icon | 14 (SVG + states), 16 (icon set for packaging) | |
| Accessibility: AA, focus, labels, live region, 600 px, 200% zoom, axe 0 | 15 | |
| Agent mode: step list, approval card, Activity panel (mockup 3) | Not scheduled | Future scope. Needs an explicit decision (see below). |

## Token check (WCAG 2.x contrast, computed 2026-11-19)

| Pair | Light | Dark | Need | Result |
| --- | --- | --- | --- | --- |
| ink / bg | 16.83 | 14.89 | 4.5 | pass |
| ink2 / bg | 5.07 | 6.47 | 4.5 | pass |
| ink2 / sidebar | 4.62 | 5.71 | 4.5 | pass |
| ink2 / bubble | **4.46** | 5.41 | 4.5 | **light fails** |
| accent / bg | 5.74 | 7.79 | 4.5 | pass |
| accent / accentSoft | 4.87 | 5.25 | 4.5 | pass |
| warn / warnSoft | 4.88 | 7.20 | 4.5 | pass |
| white on light accent (Send) / bg on dark accent | 5.74 | 7.79 | 4.5 | pass |
| line / bg (as an input border) | **1.26** | **1.42** | 3.0 | **fails** |

Changes needed on Day 14:
- Keep `line` for 1px separators only, which have no contrast requirement. Add `--border-input` (light `#8a8a8f`: 3.44 on bg, 3.13 on sidebar; dark `#76767b`: 3.68 on bg, 3.25 on sidebar) for the composer, search field and the mode-menu button.
- Never put `ink2` text on `bubble` in light mode, or darken light `ink2` to `#68686d` or darker.
- Focus ring: 2 px `accent` with a 2 px offset, at least 3:1 against every surface it sits on.

## Constraints from the build contract

- **Fonts:** CSP is `font-src 'self'`, so Inter must be bundled under `src/renderer/fonts/` (OFL license, recorded in third-party notices). No Google Fonts or other CDN. Fall back to `system-ui`.
- **Translucent sidebar:** CSS `backdrop-filter` cannot blur the desktop behind an Electron window. Real translucency would need `transparent: true` on the window, which disables the opaque background color and is fragile on Wayland and NVIDIA. Default to the opaque `sidebar` token. Use translucency only if a Day 4 test on niri looks right, and keep the opaque fallback under `prefers-reduced-transparency` and in high-contrast mode.
- **Glass limited to toolbar and sidebar chrome**, one accent (`accent`), and the mascot as the one expressive element.
- **Mascot runtime:** inline SVG + CSS animation, `animation-play-state: paused` when `document.hidden`, static under `prefers-reduced-motion`, and a setting to turn it off. The "sweating" state polls `/api/ps` from main over loopback only while a turn is active, never on an idle timer. Sleeping uses a single 10-minute timeout, not polling. Pause states are checked with Chromium's performance monitor on Day 15 (idle CPU near 0).
- **Live region:** announce status changes and finished replies only, never each streamed token.
- **Copy is in English** (system locale). The Spanish chat titles in the mockups are sample user data, not UI strings.

## Visual acceptance

Gate 3 adds these checks to its existing ones: the running window is compared side by side with mockups 1 and 2 (light) and the non-agent parts of 3 (dark) at 1280 px. The empty state and transcript are checked at 600 px. The mascot is checked in all eight states, driven by the mock Ollama, with the scenario that triggers each one. Screenshots go in `docs/evidence/day-14/` and `day-15/`.
