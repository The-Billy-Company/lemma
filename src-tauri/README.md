# Lemma desktop (`src-tauri/`)

`lemma-desktop` is Lemma's native macOS shell, built with Tauri 2 and the system
WebKit renderer. It does not maintain a second mathematical model — it opens a
single WebKit window on the local loopback service (`http://127.0.0.1:4317`) and
owns that service's process lifetime so quitting the app cleanly stops running
Lean checks and Jupyter kernels.

| Path | Contents |
| --- | --- |
| [`src/main.rs`](src/main.rs) | Main WebKit window setup, loopback-only navigation guard, and clean exit handling |
| [`src/service.rs`](src/service.rs) | `RuntimeConfig` resolution, `/api/health` identity checks, stdin-pipe service ownership, and log rotation |
| [`tauri.conf.json`](tauri.conf.json) | Bundle metadata (`company.billy.lemma`), macOS 13.0 minimum, and the `project-pdf` print capability |
| [`build.rs`](build.rs) | Tracks `runtime.json` and `icons/icon.png` for Cargo rebuilds |
| [`tools/bundle-debug.mjs`](tools/bundle-debug.mjs) | Stages a local unsigned `.native/Lemma.app` debug bundle with macOS `.icns` |
| [`tools/export-icon.swift`](tools/export-icon.swift) | Exports the 1024×1024 Dock icon (`icons/icon.png`) from [`icons/lemma-master.png`](icons/lemma-master.png) |

## Install & launch

Requires Node 24+, Rust, and macOS developer tools (no global Tauri CLI). One
install builds both the `lemma` CLI and `~/Applications/Lemma.app` (override
with `LEMMA_APPLICATIONS_DIR`):

```sh
npm install
npm install --global --foreground-scripts /absolute/path/to/lemma
lemma desktop
```

Use `npm link --foreground-scripts` for a linked checkout. Normal
`lemma desktop` launches open the installed app directly without invoking Cargo
(installing it first if missing). The installer stages a complete ad-hoc signed,
unnotarized bundle and swaps it in only after staging succeeds.

Inside the bundle, `Contents/Resources/app` holds the compiled runtime, web
assets, and pinned Lean files, while `Contents/Resources/runtime.json` resolves
`workspaceRoot` relative to the bundle and records the Node path and default
data directory (environment overrides always win). Reinstall if the recorded
Node binary moves.

## Service ownership & security

- **Safe reuse**: Before starting Node, the shell checks `/api/health` for a
  matching app marker, protocol version (`2`), and selected data directory. An
  independent `lemma serve` for the same data directory is adopted without
  ownership and stays running when the app quits; an incompatible process on
  port `4317` fails startup instead of being killed.
- **Pipe-bound lifetime**: For a service it spawns, the shell keeps the only
  stdin pipe writer. Quitting or closing the main window closes that pipe; Node
  treats EOF as shutdown and cancels active proof work, and the shell kills and
  reaps the child if it has not exited after 3 seconds. Unexpected shell death
  closes the OS pipe the same way.
- **Tight webview surface**: Navigation is locked to `http://127.0.0.1:4317`.
  The webview has no shell or filesystem permissions — only
  `core:webview:allow-print` on the main window so `window.print()` opens
  native WebKit PDF export.
- **Logs**: Managed service output goes to `<data dir>/.native/desktop.log`
  (falling back to the checkout's `.native/desktop.log` in direct debug
  bundles), keeping one rotated `desktop.previous.log` once it passes 1 MiB.

## Local development, icons & DMG

Run `lemma desktop --dev` to build and launch through Cargo (`--jobs 2`). Linked
checkouts keep `runtime.json` and build outputs under `src-tauri/`; copied
installs stage them under `~/Library/Application Support/Lemma/desktop/src-tauri`.
The shell prefers `dist/src/server.js` and falls back to `src/server.ts`
(rebuild compiled JS with `npm run build`).

Build a local unsigned `.native/Lemma.app` debug bundle directly:

```sh
lemma desktop --prepare
cargo build --locked --jobs 2 --manifest-path src-tauri/Cargo.toml
node src-tauri/tools/bundle-debug.mjs
open .native/Lemma.app
```

Refresh the Dock icon after editing [`icons/lemma-master.png`](icons/lemma-master.png)
(quit and reopen Lemma to see the new icon):

```sh
swift src-tauri/tools/export-icon.swift
cargo build --locked --jobs 2 --manifest-path src-tauri/Cargo.toml
node src-tauri/tools/bundle-debug.mjs
```

Build a standalone, ad-hoc signed macOS DMG without replacing
`~/Applications/Lemma.app` (requires an official standalone Node 24+
distribution with `bin/node` and `LICENSE`, no Homebrew/external dylibs, and a
desktop Finder session):

```sh
LEMMA_DMG_NODE_ROOT=/absolute/path/to/node-distribution node tools/dmg.mjs
```

This writes `.native/releases/Lemma-<version>-macOS-<architecture>.dmg` with an
Applications shortcut and the Retina background in
[`dmg/background-v2.png`](dmg/background-v2.png).

## Checks

```sh
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo test --locked --jobs 2 --manifest-path src-tauri/Cargo.toml
cargo clippy --locked --jobs 2 --all-targets \
  --manifest-path src-tauri/Cargo.toml -- -D warnings
```

Rust tests cover bundle/embedded `RuntimeConfig` loading, compiled vs. source
entrypoint selection, `/api/health` matching, and graceful EOF shutdown.
