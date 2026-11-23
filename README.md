# Lemma

A local Tauri workspace for working through mathematics together. Start with a blank page. Add text, definitions, theorems, and examples in the app or through the CLI. Both views update together.

## Install

Use Node.js 24 or newer. Install once from the checkout:

```sh
npm install
npm install --global /absolute/path/to/lemma
```

Then run Lemma from any directory:

```sh
lemma --version # 0.1.0
lemma --help
lemma desktop
```

`lemma -v` and `lemma version` also print the installed version. The package includes compiled JavaScript and its web assets; the CLI has no runtime npm dependencies. Opening the native app still requires Rust, Tauri dependencies, and macOS developer tools.

The native window owns its local TypeScript service. Quitting the app stops that owned service and any running Lean check. The CLI uses the same workspace:

```sh
lemma status
lemma title 'A mathematical question'
lemma add text --content 'What should we investigate?'
lemma add theorem 'A claim' --content-file claim.txt --lean-file claim.lean
lemma set a-claim --content 'A revised statement.'
lemma doctor
lemma compile claim.lean --title 'A formal argument'
lemma lean --check
lemma lean --out Workspace.lean
```

Run `lemma --help` for all commands. File arguments resolve from your current directory. Blocks retain their order so formal declarations can depend on earlier ones. The app starts with no preset mathematical topic.

New installations store notebooks outside the package: `~/Library/Application Support/Lemma` on macOS, `$XDG_DATA_HOME/lemma` (or `~/.local/share/lemma`) on Linux, and `%LOCALAPPDATA%\Lemma` on Windows. `LEMMA_DATA_DIR` selects another workspace directory. An existing checkout's `data/workspace.json` remains in use when running that checkout or linking it for development.

## Local development

For a CLI linked to this checkout, run these commands once in the repository:

```sh
npm install
npm link
```

Rebuild after source changes with `npm run build`. The global `lemma` command then uses the checkout's compiled code and can reuse its prepared Lean libraries.

`lemma serve` runs the service independently for browser development and prints its local URL. Stop that terminal process when finished. `LEMMA_PORT` changes the server port; `LEMMA_URL` points the CLI at that local HTTP origin.

`lemma desktop --prepare` records the package and Node paths without launching a build. Linked checkouts use ignored `src-tauri/runtime.json`; copied installations stage the native sources, configuration, and build products under the user data directory's `desktop/src-tauri`. `lemma desktop` prepares this configuration, then runs Cargo with two build jobs. Termination is forwarded to the launcher's owned process group. The native shell uses the compiled service when available, with a source fallback for local development. The launcher resolves `LEMMA_DATA_DIR` and `LEMMA_LEAN_PROJECT` from the calling directory before starting the native app.

The service and CLI use Node's built-in APIs. Lean checks require an existing matching Lean 4 and Lake installation. Run `lemma setup-lean` to prepare the pinned libraries; `LEMMA_LEAN`, `LEMMA_LAKE`, and `LEMMA_LEAN_PROJECT` select existing executables and a project directory. See [Lean setup](lean/README.md).

## Formal work

Each mathematical block can contain editable Lean source. Ordered formal blocks export into one file. The checker reports actual Lean diagnostics and ties results to the current revision. Exporting source alone is not proof. Prose and formal statements remain separate so we can refine their correspondence as we work.

`lemma compile <file> [--title <text>]` adds the complete Lean file as a new formal block and checks the ordered workspace. The source and diagnostics appear in the app. A failed check leaves the source available for editing and returns a nonzero CLI exit status. To revise an existing block, use `lemma set <id> --lean-file <file>` followed by `lemma lean --check`.

`lemma doctor` reports the backend's exact Lean toolchain and library readiness. Use `--json` for agent-readable environment details.

## Checks

```sh
npm run typecheck
npm test
```

Tests cover typed block updates, ordering, persistence failures, concurrent verification, revision consistency, desktop service shutdown, and a real package installation invoked from another directory. `npm test` builds the package first.
