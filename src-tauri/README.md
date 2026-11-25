# Lemma desktop

The macOS shell uses Tauri and the system WebKit renderer. The window, CLI, and browser development view share one local service and workspace. The Rust shell does not maintain a second mathematical model.

Global CLI installation also builds and installs `~/Applications/Lemma.app`:

```sh
npm install
npm install --global --foreground-scripts /absolute/path/to/lemma
```

For a linked checkout, use `npm link --foreground-scripts` after `npm install`. Both commands install the CLI and app together. Node 24 or newer, Rust, the locked Cargo dependencies, and macOS developer tools are required for the initial build. No global Tauri CLI is required. Set `LEMMA_APPLICATIONS_DIR` to choose another application directory.

Open the installed app from Finder, Spotlight, or any terminal directory:

```sh
lemma desktop
```

Normal launches open the installed app without running Cargo. If it is missing, `lemma desktop` installs it first. The installer stages a complete bundle, applies an ad-hoc signature, and replaces the previous Lemma app after staging succeeds. It does not publish or notarize the app.

`Contents/Resources/app` holds the compiled runtime, web assets, package version, and pinned Lean project files. `Contents/Resources/runtime.json` resolves its `workspaceRoot` relative to the bundle and records the existing Node executable plus absolute default data and library directories. Environment overrides take precedence. The app remains installed independently of the npm runtime or checkout; reinstall if its recorded Node executable moves. Service identity follows the selected data directory, allowing the app to reuse a matching `lemma serve` backend from another package location.

## DMG installer

Build a standalone macOS disk image from this checkout:

```sh
LEMMA_DMG_NODE_ROOT=/absolute/path/to/node-distribution node tools/dmg.mjs
```

Use an official standalone Node 24+ distribution for the host architecture, with `bin/node` and `LICENSE` at that location. The packager rejects Node builds that depend on Homebrew or other external libraries. Install npm dependencies first. The build requires Rust, macOS developer tools, and a desktop session where Finder can save the installer layout.

The script builds the release shell, reuses the desktop installer to stage the compiled runtime, and embeds Node and its license. Its relative resource paths remain valid after dragging the app into Applications. Project data, logs, Jupyter environments, and Lean libraries stay in the current user's data directory outside the app. Python and Lean still require their separately documented setup.

The compressed, verified image is saved as `.native/releases/Lemma-<version>-macOS-<architecture>.dmg`. It contains the app, an Applications shortcut, and the custom Retina background in `src-tauri/dmg/background.png`. The source prompt is beside the image. Builds are ad-hoc signed and are not notarized. This command stages its own bundle without replacing the app in `~/Applications`.

## Native development

Use `lemma desktop --dev` to build and run the shell through Cargo with two build jobs. Linked checkouts keep `runtime.json` and build products under `src-tauri`. Copied installations stage native sources, runtime configuration, and Cargo build products under the user data directory's `desktop/src-tauri` (`~/Library/Application Support/Lemma/desktop/src-tauri` on macOS), with an absolute path to the installed web assets. The shell prefers `dist/src/server.js` and falls back to `src/server.ts` in a development checkout. Prepare the runtime file before invoking Cargo directly from the repository:

```sh
lemma desktop --prepare
cargo build --locked --jobs 2 --manifest-path src-tauri/Cargo.toml
```

The installed CLI uses compiled JavaScript; the source fallback uses native TypeScript stripping. Rebuild JavaScript with `npm run build` after source changes. Repeat `npm link --foreground-scripts` to refresh the installed app's copied runtime.

## Local app bundle

After building the debug executable:

```sh
node src-tauri/tools/bundle-debug.mjs
open .native/Lemma.app
```

This creates a local development app bundle. Its executable contains the absolute package and existing Node paths from `runtime.json`, and it loads the service and assets from that package. Moving the checkout or replacing the recorded Node installation requires preparing the runtime configuration, rebuilding, and recreating the bundle. The helper does not sign, notarize, install, or publish the app.

The service serves the compiled frontend from `dist/web` when using the package build, or transpiles the source frontend in source mode. `frontendDist` names the web directory for Tauri configuration; installed copies use its absolute path. The desktop window always loads `http://127.0.0.1:4317`. Custom service ports are for browser development and the CLI. The launcher resolves relative `LEMMA_DATA_DIR` and `LEMMA_LEAN_PROJECT` paths before starting the app, so desktop and independently launched services use the same directories.

## App icon

The original generated artwork lives in `src-tauri/icons/lemma-master.png`. Export the Dock icon from the repository root:

```sh
swift src-tauri/tools/export-icon.swift
cargo build --locked --jobs 2 --manifest-path src-tauri/Cargo.toml
node src-tauri/tools/bundle-debug.mjs
```

The exporter writes a 1024×1024 `src-tauri/icons/icon.png` with transparent padding. Cargo tracks this PNG so artwork changes refresh the embedded icon; the bundle helper also creates the macOS ICNS resource. Quit and reopen Lemma to display the updated Dock icon.

## Service ownership

Before starting a service, the shell checks its bounded `/api/health` response. It reuses a service only when its application marker, protocol, and selected data directory match. An incompatible process on port 4317 causes startup to fail rather than being stopped or replaced.

For an owned service, the shell retains its only stdin pipe writer. Normal Quit or closing the main window returns from the Tauri event loop, closes that pipe, and reaps the child. The Node service treats EOF as shutdown and cancels owned proof work. If the child does not finish within three seconds, the shell kills and reaps it. Unexpected native process death also closes the operating system pipe. A service started independently with `lemma serve` is adopted without ownership and remains running when the desktop app quits.

The main webview can open the system print dialog for project PDF export through Tauri's `core:webview:allow-print` capability. This permission is scoped to the main window at `http://127.0.0.1:4317`; the webview has no shell or filesystem permissions. On macOS, Tauri routes `window.print()` to the native WebKit print operation. Navigation stays on the loopback service. When started through the launcher, desktop service output goes to `.native/desktop.log` inside the selected data directory. Direct development bundles retain the checkout's `.native/desktop.log` fallback. One previous log is retained when it grows past 1 MiB.

## Checks

```sh
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo test --locked --jobs 2 --manifest-path src-tauri/Cargo.toml
cargo clippy --locked --jobs 2 --all-targets --manifest-path src-tauri/Cargo.toml -- -D warnings
```

Native tests cover compiled/source service selection, service identity, configuration validation, and graceful child completion after closing the lifetime pipe. The TypeScript integration tests cover actual desktop-service EOF shutdown and proof cancellation.
