# Contributing to MacRemote

Thanks for helping improve MacRemote!

## Guidelines

1. **Keep dependencies minimal:** MacRemote intentionally uses only `express`, `ws`, and `qrcode-terminal` — no `robotjs`, `nut.js`, or `node-gyp` native addons. Prefer built-in Node.js modules and macOS frameworks.
2. **Preserve macOS permissions:** `scripts/build-helper.js` skips recompiling `mac-input.swift` and `mac-stream.swift` unless the source file is newer than the binary. Do not unnecessarily touch `.swift` files in JS/UI pull requests.
3. **Security first:**
   - Never use shell execution (`child_process.exec`); always use `execFile` / `execFileSync` with argument arrays.
   - Keep all REST and WebSocket endpoints behind the existing pairing token auth (or single-use/short-lived file tickets).
   - Maintain strict `realpath()` containment in `files.js` and strict schema allowlisting in `macros.js`.
4. **Verify before opening a PR:**
   - Run `node --check` on every modified JS file.
   - Run `npm run doctor` to verify helper freshness and environment health.
   - If you change a `.swift` file, confirm clean compilation with `npm run build:helper`.
5. **Bug reports:** Include your macOS version, CPU architecture (`x86_64` or `arm64`), Node.js version, phone browser/OS, and whether you connected over LAN HTTP or Tailscale HTTPS.
