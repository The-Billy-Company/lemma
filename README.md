# Lemma

Lemma is a local mathematical workspace where prose, visual equations, Python/Jupyter experiments, and Lean 4 proofs live together in saved projects. It is designed around two goals:

- **One live notebook, two equal surfaces**: You write and review mathematics in a visual macOS desktop app while external coding agents work in their own terminal through the `lemma` CLI. There is no embedded chat box or second model — both views read and mutate the same ordered blocks, revision history, and live Jupyter kernel over a local loopback service.
- **Three kinds of evidence, kept honest**: Readable Markdown/LaTeX, executable Python cells, and formal Lean 4 declarations stay attached to the same block without pretending one proves the other. Editing prose or earlier context marks attached Lean as stale until reviewed, and code only runs when explicitly requested.

We built Lemma because working through real mathematics with an agent usually fragments across chat transcripts, throwaway scripts, and disconnected proof files. Keeping the narrative, numerical experiments, and formal checks in one local, revision-guarded project lets humans and terminal agents collaborate without stepping on each other's work.

| Folder | Contents |
| --- | --- |
| [`src/`](src/) | Local HTTP/SSE service, saved-project store, workspace model, SHA-256 formalization bindings, Lean 4 checker, Jupyter kernel bridge, and zero-dependency CLI |
| [`web/`](web/) | Visual notebook editor (Tiptap, MathLive, KaTeX) and LaTeX-style whole-project PDF export |
| [`src-tauri/`](src-tauri/README.md) | Native macOS Tauri shell (`lemma-desktop`) that owns the loopback service lifecycle and WebKit printing |
| [`lean/`](lean/README.md) | Pinned Lean 4.36.0 Lake workspace with Mathlib and CSLib |
| [`jupyter/`](jupyter/README.md) | Pinned Python/Jupyter environment (`jupyter-client`, `ipykernel`, SymPy, Matplotlib) |
| [`skills/lemma/`](skills/lemma/SKILL.md) | Portable agent skill (`SKILL.md` and references) for collaborating from any repository |
| [`docs/`](docs/authoring.md) & [`tools/`](tools/) | Authoring guide, desktop installer, DMG packager, build scripts, and Playwright E2E checks |

## Overview

Lemma runs a single Node.js loopback service (`http://127.0.0.1:4317`, overridable via `LEMMA_URL` / `LEMMA_PORT`) shared by the native Tauri window and any number of CLI clients.

```text
Desktop App (src-tauri, WebKit + web/)   External Agents / Terminal (lemma CLI)
                │                                        │
                └────────── http://127.0.0.1:4317 ───────┘
                                    │
                       Local Service (src/server.ts)
                        ├── ProjectStore (data/projects/<id>/)
                        │     ├── workspace.json (ordered blocks, revisions, proposals)
                        │     ├── jupyter.json   (saved cell outputs & session metadata)
                        │     └── Workspace.lean (exported formal declarations)
                        ├── JupyterKernel (one shared ipykernel per project)
                        └── Lean 4.36.0   (direct subprocess, module paths via Lake)
```

Every saved project is an ordered list of typed blocks (`text`, `definition`, `theorem`, `example`, `python`). Each block keeps its readable Markdown/LaTeX (`content`), executable Python (`python`), and formal Lean (`lean`) in separate fields rather than scraping code fences out of prose.

All mutations flow through the same revision-numbered model (`src/model.ts`). Writes accept `--if-revision <n>` for whole-workspace optimistic concurrency, `set` checks field-level expectations, `batch` applies related edits atomically, and `propose` queues reviewable suggestions with an explanation before changing accepted mathematics. The native Tauri shell retains the only stdin pipe writer to an owned Node service: quitting the app closes that pipe, cancels running Lean checks, and shuts down every project's Jupyter kernel.

## Highlights

- **Visual authoring & whole-project PDF** — Write directly in a Tiptap notebook with a MathLive visual equation composer (`Cmd+Shift+E` / `Ctrl+Shift+E`), searchable symbol palette, KaTeX typesetting, and a Markdown/LaTeX source toggle. **Export PDF** renders the entire project in LaTeX-style layout via native WebKit print — including typeset equations, attached source, and saved figures — without running code. See the [authoring guide](docs/authoring.md).
- **CLI collaboration & concurrency** — The zero-dependency `lemma` CLI remembers your active project across directories independently of the app (`project use`, overridable per process via `LEMMA_PROJECT` or `--project`). Conflicts return exit code `2` with JSON diagnostics on stderr, and `lemma watch --json` streams newline-delimited state envelopes so collaborators wait on edits or proof updates without polling.
- **Shared Jupyter/Python kernels** — Each saved project owns one live `ipykernel` shared between app cells and CLI runs (`lemma run`, `lemma python`). Variables, text streams, tracebacks, and Matplotlib figures appear in both views, stamped with the workspace revision and kernel session so edited or earlier-session results stay visibly marked out of date. See [Jupyter setup](jupyter/README.md).
- **Pinned Lean 4.36.0 & correspondence tracking** — Ordered formal blocks export into one file checked by a direct Lean 4.36.0 subprocess backed by Mathlib v4.36.0 and CSLib, with bounded deadlines/memory thresholds and application-level rejection of explicit proof holes and axioms. Each attached Lean block records SHA-256 hashes of its source, mathematics, and preceding context (`src/formalization.ts`), distinguishing `current`, `stale`, and `unreviewed` links until explicitly rebound (`--rebind-lean`). See [Lean setup](lean/README.md).
- **Portable agent skill** — [`skills/lemma/SKILL.md`](skills/lemma/SKILL.md) ships inside the package so external agents can collaborate with your saved projects from any other repository without opening the Lemma checkout.

## Getting Started

Requires Node.js 24+, Rust, and macOS developer tools for the initial build. One global installation builds both the `lemma` CLI and `~/Applications/Lemma.app`:

```sh
npm install
npm install --global --foreground-scripts /absolute/path/to/lemma
```

Launch the desktop app and optionally prepare Python/Jupyter (Python 3.9+) and Lean 4.36.0:

```sh
lemma --version
lemma desktop
lemma setup-jupyter
lemma setup-lean
lemma doctor
```

Start a project and collaborate from any terminal directory:

```sh
lemma project create 'My mathematical project'
lemma add definition 'Loss' --content 'For $x \in \mathbb{R}$, let $L(x) = (x-a)^2$.'
lemma run exploration.py --title 'An experiment'
lemma compile claim.lean --title 'A formal argument'
lemma status --json
lemma watch --after 1 --once --timeout 60 --json
```

Run `lemma --help` for the full command list (including `propose`, `accept`, `reject`, `batch`, `python --interrupt|--restart`, and `lean --check --out`). New installations store projects under `~/Library/Application Support/Lemma` on macOS (`LEMMA_DATA_DIR` overrides it).

To install the portable agent skill for Codex or other skill-aware agents:

```sh
mkdir -p "$HOME/.agents/skills"
ln -s "$PWD/skills/lemma" "$HOME/.agents/skills/"
```

## Build & Check Locally

For a linked development checkout:

```sh
npm install
npm link --foreground-scripts
npm run build
```

Run `lemma serve` for standalone browser development or `lemma desktop --dev` to build and launch the native Tauri shell through Cargo. See [`src-tauri/README.md`](src-tauri/README.md) for local app bundles and standalone macOS DMG packaging (`tools/dmg.mjs`).

Run the TypeScript, integration, E2E, and Rust checks:

```sh
npm run typecheck
npm test
npm run test:e2e
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo test --locked --jobs 2 --manifest-path src-tauri/Cargo.toml
cargo clippy --locked --jobs 2 --all-targets --manifest-path src-tauri/Cargo.toml -- -D warnings
```

## Ideas & Prior Art

Lemma builds on established work in literate computing, formal verification, and local-first tools:

- **Literate & computational notebooks**: Knuth's literate programming and Jupyter's kernel protocol (`jupyter-client`, `ipykernel`) paired with SymPy and Matplotlib for live, shared symbolic and numerical experiments.
- **Interactive theorem proving**: Lean 4, Lake, Mathlib4, and CSLib — combined with explicit SHA-256 correspondence hashing so human-readable statements and formal declarations evolve together without conflating prose with proof.
- **Structured rich-text & math authoring**: ProseMirror and Tiptap's typed document model, MathLive's interactive visual math field, and KaTeX's fast client-side TeX typesetting.
- **Optimistic concurrency & local-first shells**: Revision-guarded compare-and-swap mutations, newline-delimited JSON event streams, and Tauri's native WebKit shell with OS-pipe-bound child service ownership.
