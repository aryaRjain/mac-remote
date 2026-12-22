# MacRemote

A lightweight, self-hosted MacBook remote-control web app served locally from your Mac and installable as a phone PWA (iPhone Safari & Android Chrome). Zero fragile native npm addons — built with **3 npm packages** (`express`, `ws`, `qrcode-terminal`) and two small Swift helpers compiled locally.

## Features

- **Trackpad (`Pad`):** Smooth `requestAnimationFrame`-batched cursor movement and 2-finger scrolling, tap/double-tap click, 2-finger tap right-click, 3-finger swipes (Mission Control, App Exposé, Switch Spaces), Drag Lock toggle, sensitivity/acceleration/natural-scroll tuning, haptic feedback, and Wake Lock toggle.
- **Screen Viewer (`Screen`):**
  - **Live Stream (Hardware H.264 + WebCodecs):** Uses macOS `ScreenCaptureKit` + `VideoToolbox` (`NV12` → low-latency H.264 Baseline, zero B-frames) decoded via browser `VideoDecoder` over HTTPS (e.g. Tailscale Serve) with automatic fallback.
  - **JPEG Stream (Option A+):** Binary `"MRSF"` framing with client `ack` pacing, `32 KB` backpressure drop, `createImageBitmap` → `<canvas>` rendering, and instant static initial frame.
  - **Snap on Tap:** Lowest CPU/heat mode — grabs one crisp frame on entry, Refresh tap, or ~200 ms after interactions.
  - **Snapshot:** Configurable `1/2/4 fps` polling with `Fast` (960px) / `Crisp` (1440px) presets.
  - Multi-monitor switcher, pinch-to-zoom (1×–4×) & pan, accurate normalized `tapAbs` coordinate mapping, double-tap, long-press right-click, Drag mode, and live stats readout.
- **Macro Decks (`Deck`):** One-tap buttons and multi-step workflows (`key`, `type`, `paste`, `open`, `url`, `volume`, `media`, `gesture`, `sys`, `delay`), automatic per-app deck switching via `lsappinfo`, in-app visual editor, Export/Import JSON, and Reset defaults.
- **File Transfer (`Files`):** Streaming Phone → Mac uploads to `~/Downloads/MacRemote` (with progress bar, cancel, filename sanitization, and collision numbering), Mac → Phone downloads with HTTP `Range` support and short-lived tickets, strict path-traversal/symlink containment, stored-XSS prevention (`.html`/`.svg`/etc. forced to attachment), safe inline previews, Finder Reveal, Copy Path, and two-tap Inbox Delete.
- **Keys & Searchable Clipboard History (`Keys`):** Unicode live typing, **Send & Paste ⌘V**, sticky modifiers (`⌘`/`⌃`/`⌥`/`⇧`) with auto-clear toggle, arrow D-pad, Shortcuts grid, Volume/Media controls, allowlisted app launcher, guarded Sleep/Lock, and searchable clipboard history with Pin, Pause, Session-only mode, and plain-`http://` copy fallback.
- **System Health Strip & Running Apps Sheet:** Tappable strip under the topbar showing Battery, CPU, RAM (dynamic `vm_stat` page-size parsing for both Intel `4096` and Apple Silicon `16384`), Storage, Network (Wi-Fi/LAN/Tailscale IP), and Volume. Opens a slide-up sheet with live foreground app switching and guarded Quit/Force Quit.

## Architecture

- **Server:** Node.js + Express (`server.js`) with `ws` WebSockets (`/ws` control & `/ws-stream` video), plus modular backend files (`macros.js`, `files.js`, `clipboard.js`, `system.js`).
- **Native macOS helpers (compiled locally with `swiftc`):**
  - `mac-input.swift` — persistent CoreGraphics keyboard/mouse/scroll/gesture helper.
  - `mac-stream.swift` — `ScreenCaptureKit` + `VideoToolbox` H.264 / `ImageIO` JPEG streamer.
- **Frontend:** Vanilla HTML/CSS/ES modules (`public/`) with a safe static-shell Service Worker (`public/sw.js`).
- **Dependencies (`package.json`):** `express`, `ws`, `qrcode-terminal` (3 packages total).

## Prerequisites

- **macOS** (Intel `x86_64` or Apple Silicon `arm64`; ScreenCaptureKit requires macOS 12.3+, `SCScreenshotManager` initial static frames use macOS 14+)
- **Xcode Command Line Tools** (`swiftc`):
  ```bash
  xcode-select --install
  ```
- **Node.js** 18+ (tested on Node `v24`)
- **Phone browser:** iPhone Safari or Android Chrome

## Quick Start (Local Wi-Fi)

```bash
git clone https://github.com/aryaRjain/mac-remote.git
cd mac-remote
npm install
npm start
```

`npm start` automatically compiles `mac-input` and `mac-stream` on first run (and skips rebuilding on future runs unless the `.swift` files change, preserving your macOS permissions). You can also run `npm run build:helper` or `npm run doctor` manually.

Scan the QR code printed in Terminal (or open `http://<LAN-IP>:3000/?token=...`) on your phone while connected to the same Wi-Fi network.

## macOS Permissions (One-Time Setup)

Open **System Settings → Privacy & Security**:

1. **Accessibility** (on newer macOS versions, also check *Device Control and Data Access*):
   - Enable `mac-input` (or the terminal/IDE app running Node).
   - If **Terminal** isn't listed yet, click `+` → press `⌘+Shift+G` → enter `/System/Applications/Utilities/Terminal.app`.
2. **Screen & System Audio Recording**:
   - Enable **Terminal** (or the app running Node / `mac-stream`).

After granting permissions, **fully quit (`⌘+Q`)** and reopen Terminal, then restart MacRemote. Run `npm run doctor` anytime to verify both permissions.

> Recompiling `mac-input.swift` or `mac-stream.swift` changes the binary signature and may require toggling its entry off/on once in System Settings.

## Remote Access & HTTPS via Tailscale Serve (Recommended)

For secure access away from home — **and to enable HTTPS-required WebCodecs H.264 decoding on your phone** — use **Tailscale Serve**:

1. Install the standalone Tailscale macOS app (**do not** run bare `brew install tailscale`, which installs `tailscaled` instead):
   ```bash
   brew install --cask tailscale-app
   ```
   *(Or download the standalone `.pkg` from https://pkgs.tailscale.com/stable/.)*
2. Install the **Tailscale** app on your phone and sign in to the same account.
3. Check connection mode (`direct` vs `relay`):
   ```bash
   tailscale status
   # If `tailscale` isn't on PATH:
   /Applications/Tailscale.app/Contents/MacOS/Tailscale status
   ```
4. Launch MacRemote bound to `127.0.0.1` with Tailscale Serve:
   ```bash
   npm run start:tailscale
   ```
   *(Manual equivalent: `HOST=127.0.0.1 npm start` and `tailscale serve --bg http://127.0.0.1:3000`.)*
5. Approve the one-time Tailscale Serve consent link shown in Terminal. Note that enabling Tailscale HTTPS certificates publishes your `*.ts.net` hostname in a public Certificate Transparency log.
6. **Do not use `tailscale funnel`** — keep MacRemote private to your tailnet. To turn Serve off later:
   ```bash
   tailscale serve --https=443 off
   # or: tailscale serve reset
   ```

### Install on Phone Home Screen
- **iPhone (Safari):** Open the pairing URL → **Share → Add to Home Screen**. Home Screen web apps have isolated storage, so paste the pairing token once on first launch.
- **Android (Chrome):** Open the pairing URL → **⋮ → Install app**.

## Background Auto-Start (LaunchAgent)

```bash
npm run service:install                   # run automatically on login
npm run service:install -- --caffeinate   # also keep Mac awake on AC power
npm run service:status                    # check status & log paths
npm run service:uninstall                 # remove LaunchAgent
```

## Security Notes

- **Pairing token:** Randomly generated and persisted in `.remote-token` (`chmod 600`) with timing-safe comparison and per-IP failed-auth rate limiting. Override with `REMOTE_TOKEN` env var or rotate anytime via:
  ```bash
  npm run rotate-token
  ```
- **Private binding only:** Never forward or expose port `3000` directly to the public internet. Use LAN Wi-Fi or Tailscale Serve.
- **No arbitrary shell execution:** App launching, macros, file paths, and URLs are strictly allowlisted and invoked via `execFile` argument arrays.
- **App Quit behavior:** Quitting apps from the System sheet sends `SIGTERM` to avoid per-app Automation prompts; for editors with unsaved documents, prefer switching to the app and pressing `⌘Q`. Protected system shells and the host app running MacRemote cannot be force-quit.

## Troubleshooting

- **Port `3000` already in use:** Find and stop the stale process:
  ```bash
  lsof -nP -iTCP:3000 -sTCP:LISTEN
  kill <PID>
  ```
- **Can't find `Terminal.app` in Privacy & Security:** Click `+`, press `⌘+Shift+G`, and paste `/System/Applications/Utilities/Terminal.app`.
- **Stale Accessibility entry after an update/rebuild:** Select the entry, click `−` to remove it, then re-add with `+` and restart Terminal (`⌘+Q`).
- **Idle or slow Wi-Fi on Screen tab:** Switch the Screen toolbar to **Snap on Tap** for near-zero CPU and instant sharp frames after interactions.
- **Copy to Phone over plain `http://`:** MacRemote automatically falls back to `textarea` + `document.execCommand('copy')` when `navigator.clipboard` requires HTTPS.
- **Custom browser deck matching:** In **Deck → Edit**, add app names or bundle IDs (e.g. `brave`, `safari`, `chrome`, `com.brave.Browser`) to auto-match rules.
- **`tailscale` command not found:** `scripts/start-tailscale.sh` automatically falls back to `/Applications/Tailscale.app/Contents/MacOS/Tailscale`.

## Screenshots

`[Add phone screenshots here — e.g. docs/pad.png, docs/screen.png, docs/deck.png, docs/files.png]`

## Roadmap

- Optional built-in Live Terminal tab (zero native addons)
- Multi-monitor preview grid in Screen tab
- Custom icon uploads / theme accents

## License

[MIT](LICENSE)
