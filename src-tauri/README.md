# Lemma desktop

The macOS shell uses Tauri and the system WebKit renderer. The window, CLI, and browser development view all use the same local TypeScript service and workspace. The Rust shell does not maintain a second mathematical model.

After installing the CLI, run from any directory:

```sh
lemma desktop
```

The launcher records the installed package and Node executable, then runs Cargo with two build jobs. Linked checkouts keep `runtime.json` and build products under `src-tauri`. Copied installations stage native sources, runtime configuration, and Cargo build products under the user data directory's `desktop/src-tauri` (`~/Library/Application Support/Lemma/desktop/src-tauri` on macOS), with an absolute path to the installed web assets. The shell prefers `dist/src/server.js` and falls back to `src/server.ts` in a development checkout. Prepare the runtime file before invoking Cargo directly from the repository:

```sh
lemma desktop --prepare
cargo build --locked --jobs 2 --manifest-path src-tauri/Cargo.toml
```

Node 24 or newer is required. The installed CLI uses compiled JavaScript; the source fallback uses native TypeScript stripping. Building also requires Rust, the locked Cargo dependencies, and macOS developer tools. No global Tauri CLI is required.

## Local app bundle

After building the debug executable:

```sh
node src-tauri/tools/bundle-debug.mjs
open .native/Lemma.app
```

This creates a local development app bundle. Its executable contains the absolute package and existing Node paths from `runtime.json`, and it loads the service and assets from that package. Moving the checkout or replacing the recorded Node installation requires preparing the runtime configuration, rebuilding, and recreating the bundle. The helper does not sign, notarize, install, or publish the app.

The service serves the compiled frontend from `dist/web` when using the package build, or transpiles the source frontend in source mode. `frontendDist` names the web directory for Tauri configuration; installed copies use its absolute path. The desktop window always loads `http://127.0.0.1:4317`. Custom service ports are for browser development and the CLI. The launcher resolves relative `LEMMA_DATA_DIR` and `LEMMA_LEAN_PROJECT` paths before starting Cargo, so desktop and independently launched services use the same directories.

## App icon

The original generated artwork lives in `src-tauri/icons/lemma-master.png`. Export the Dock icon from the repository root:

```sh
swift src-tauri/tools/export-icon.swift
cargo build --locked --jobs 2 --manifest-path src-tauri/Cargo.toml
node src-tauri/tools/bundle-debug.mjs
```

The exporter writes a 1024×1024 `src-tauri/icons/icon.png` with transparent padding. Cargo tracks this PNG so artwork changes refresh the embedded icon; the bundle helper also creates the macOS ICNS resource. Quit and reopen Lemma to display the updated Dock icon.

## Service ownership

Before starting a service, the shell checks its bounded `/api/health` response. It reuses a service only when its application marker, protocol, and workspace path match. An incompatible process on port 4317 causes startup to fail rather than being stopped or replaced.

For an owned service, the shell retains its only stdin pipe writer. Normal Quit or closing the main window returns from the Tauri event loop, closes that pipe, and reaps the child. The Node service treats EOF as shutdown and cancels owned proof work. If the child does not finish within three seconds, the shell kills and reaps it. Unexpected native process death also closes the operating system pipe. A service started independently with `lemma serve` is adopted without ownership and remains running when the desktop app quits.

The webview has no Tauri IPC capabilities or shell permissions. Navigation stays on the loopback service. When started through the launcher, desktop service output goes to `.native/desktop.log` inside the selected data directory. Direct development bundles retain the checkout's `.native/desktop.log` fallback. One previous log is retained when it grows past 1 MiB.

## Checks

```sh
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo test --locked --jobs 2 --manifest-path src-tauri/Cargo.toml
cargo clippy --locked --jobs 2 --all-targets --manifest-path src-tauri/Cargo.toml -- -D warnings
```

Native tests cover compiled/source service selection, service identity, configuration validation, and graceful child completion after closing the lifetime pipe. The TypeScript integration tests cover actual desktop-service EOF shutdown and proof cancellation.
