# Lemma

A local Tauri workspace for working through mathematics together with prose, Jupyter/Python, and Lean. Open or create a saved project from the app's landing page, then add notes, definitions, theorems, examples, and Python cells in the app or through the CLI. Both views share that project's source, execution results, and live Jupyter kernel.

See [Writing mathematics with an external agent](docs/authoring.md) for the visual equation editor, shared Markdown and LaTeX, reviewable suggestions, and the relationship between mathematics, Lean, and programs.

## Install

On macOS, one installation adds both the global `lemma` command and `~/Applications/Lemma.app`. Use Node.js 24 or newer, Rust, and macOS developer tools for the initial build:

```sh
npm install
npm install --global --foreground-scripts /absolute/path/to/lemma
```

Then run Lemma from any directory:

```sh
lemma --version # 0.1.0
lemma --help
lemma desktop
```

`lemma -v` and `lemma version` also print the installed version. Open the app with `lemma desktop`, Finder, or Spotlight. Opening the installed app does not run Cargo. The package includes compiled JavaScript and its web assets; the CLI has no runtime npm dependencies. `LEMMA_APPLICATIONS_DIR` selects another application directory.

After upgrading from the single-notebook version, quit and reopen Lemma (or restart `lemma serve`) to load project support. The CLI and desktop launcher reject an older running service before sending notebook operations.

The native window owns its local service. Quitting the app stops that owned service, its project kernels, and any running Lean checks. Select a project once for the CLI:

```sh
lemma project create 'My mathematical project'
lemma status
lemma title 'A mathematical question'
lemma add text --content 'What should we investigate?'
lemma add theorem 'A claim' --content-file claim.txt --lean-file claim.lean
lemma set a-claim --content 'A revised statement.'
lemma setup-jupyter
lemma run exploration.py --title 'An experiment'
lemma python --all --json
lemma doctor
lemma compile claim.lean --title 'A formal argument'
lemma lean --check
lemma lean --out Workspace.lean
```

Run `lemma --help` for all commands. File arguments resolve from your current directory. Blocks retain their order so Python cells and formal declarations can depend on earlier ones. New projects start blank.

## Saved projects

The app opens to a project picker with saved projects ordered by their latest edit. Create a project there or open an existing one. Edits save automatically; the **Projects** button saves pending changes before returning to the picker. Reopening a project restores its notebook and saved outputs.

Projects created in the app and CLI appear in the same list. To select an existing project for terminal work:

```sh
lemma project list
lemma project use 'My mathematical project'
lemma project current
lemma status --json
```

`project create` and `project use` remember the selection across commands and working directories for that service origin and data directory. Use a project ID when names are duplicated. The CLI selection is independent of the project open in the app, so switching the app cannot redirect an agent's edits. For concurrent agents, pin each process with `LEMMA_PROJECT=<id>` or pass `--project <id>` for a single command; these overrides do not change the remembered selection. `--project` takes precedence over `LEMMA_PROJECT`, which takes precedence over the saved choice.

Every notebook read, edit, Lean check, and Python operation requires a project. Without a selection, the CLI explains how to choose one. Each project owns its revisions, drafts, proof state, saved results, and Python variables. Switching projects does not restart another project's running computation; quitting the service ends all kernels.

New installations store projects outside the package: `~/Library/Application Support/Lemma` on macOS, `$XDG_DATA_HOME/lemma` (or `~/.local/share/lemma`) on Linux, and `%LOCALAPPDATA%\Lemma` on Windows. `LEMMA_DATA_DIR` selects another data directory. Projects live in `projects/<id>/` beneath it. An existing checkout's `data/` remains the data root when running that checkout or linking it for development. An older `workspace.json` and its saved outputs are copied into the saved project `legacy` on first start; the original files are preserved. Select it with `lemma project use legacy`.

## Project PDF export

Open a project and choose **Export PDF** from any view to preview the entire project as one document. **Print / Save PDF** opens the system print dialog; choose **Save as PDF** to save it. The export uses LaTeX-style typography and includes every block in order, with typeset equations, attached Python and Lean source, and saved Python figures and results. Pending edits are saved first; out-of-date results stay labeled, and exporting never runs code.

## CLI collaboration

Agents run outside Lemma and work alongside you through the CLI. Choose a project with `lemma project use <id>` before collaborating, or pin `LEMMA_PROJECT` for parallel work. Read `lemma status --json` for the complete workspace, proof status, generated Lean source, and conversion details. State envelopes include the project identity. `lemma get <id> --json` returns one block, its project, and workspace revision; without `--json`, it prints the block's contents.

Use the revision from a read as a precondition when writing. Workspace mutations accept `--if-revision <n>` and `--json`, including `add`, `set`, `remove`, `move`, `title`, `reset`, `compile`, `run`, and `batch`:

```sh
lemma get a-claim --json
# If the returned revision is 12:
lemma set a-claim --content-file claim.txt --if-revision 12 --json
```

If someone changes the workspace first, the write returns a conflict without applying it. Read the current state, reconcile the changes, and submit against the new revision. This explicit precondition covers the whole workspace, including edits to other blocks and ordering. Commands may also protect conflicting edits to the same fields automatically.

Successful JSON mutations print one state envelope, with the resulting `workspace.revision` and assigned block IDs in `workspace.blocks`. `compile --json` prints the final checked state once. Inspect the typed `proof.status` or Jupyter execution results before treating a command's output as a successful verification or computation. JSON errors go to stderr as an object containing `error` and `code`; HTTP errors also include `status`. Conflicts exit with status 2; revision conflicts additionally include `expectedRevision` and `currentRevision`. Other failures exit with status 1. A failed Lean check still prints its state and diagnostics to stdout, so the submitted work remains inspectable. If a command loses its connection after submission, inspect the live workspace before retrying; the write may already have committed.

Source can arrive through stdin using `--content-file -`, `--lean-file -`, `--python-file -`, `compile -`, or `run -`. One command can consume stdin for only one input:

```sh
cat claim.txt | lemma set a-claim --content-file - --if-revision 12 --json
cat claim.lean | lemma compile - --title 'A formal argument' --json
```

Submit related edits atomically with `lemma batch <file|->`. The input is a nonempty JSON array of the same action objects used by the CLI. Nested batches and per-action revision guards are rejected; the outer revision guard applies to the entire batch. Each action advances the revision and records an event, but all actions persist and appear together. Invalid actions or persistence failures leave the workspace unchanged:

```sh
lemma batch - --if-revision 12 --json <<'JSON'
[
  { "type": "title", "text": "A mathematical question" },
  { "type": "update", "id": "a-claim", "patch": { "content": "A revised statement." } }
]
JSON
```

Wait for a collaborator's next edit without polling:

```sh
lemma watch --after 12 --once --timeout 60 --json
```

`watch --json` writes newline-delimited state envelopes, including proof updates. It starts with the current snapshot; `--after <n>` filters out snapshots at revision `n` or earlier. `--once` exits after the first matching snapshot, and `--timeout <seconds>` bounds the wait (a timeout exits with status 1 and code `timeout`). Stop an ongoing watch with Ctrl-C.

Only saved changes appear in CLI reads and watches. The app saves block edits after you pause typing; title edits save when committed or when the field loses focus. Unsaved browser drafts are local to that browser and project.

HTTP clients list or create projects with `GET /api/projects` or `POST /api/projects` with `{ "title": "My project" }`. Scope notebook endpoints using the `X-Lemma-Project: <id>` header or `?project=<id>` query parameter, including event streams and Lean exports. Missing or unknown selections fail instead of falling back to another project.

To verify an exact revision, use `lemma lean --check --if-revision <n> --json`. `compile` checks the revision containing its submitted block and reports a conflict if the workspace changes first. A failed or interrupted check retains the block; inspect it before submitting another `compile`. JSON errors after publishing with `compile` or `run` include `retainedBlockId` and `publishedRevision` when available. When combining `--check` with `--out`, the exported source comes from the checked snapshot.

## Agent guidance across repositories

The reusable [Lemma skill](skills/lemma/SKILL.md) teaches external agents to use the shared workspace from another repository. It includes project selection, revision guards, mathematical explanations, and Python/Lean recovery. Its references are self-contained, and the skill ships with the npm package.

For Codex, install the skill once at user scope. From the Lemma checkout (or installed package directory):

```sh
mkdir -p "$HOME/.agents/skills"
ln -s "$PWD/skills/lemma" "$HOME/.agents/skills/"
```

The link follows updates to this source; keep the source directory available. If a skill already exists at the destination, inspect it before replacing it. To install independently of this directory, copy the entire `skills/lemma` folder there instead.

Mention Lemma naturally, or explicitly select the `lemma` skill in your agent. For a persistent Codex reminder, add this sentence to `~/.codex/AGENTS.md`: “When I mention Lemma or Lema as my mathematical workspace, use the lemma skill and CLI to collaborate with it.” Start a new chat after changing global instructions. The skill carries usage knowledge; the saved Lemma project carries the mathematical context.

## Local development

For a CLI linked to this checkout, run these commands once in the repository:

```sh
npm install
npm link --foreground-scripts
```

`npm install` prepares JavaScript locally; `npm link` installs both the global command and the macOS app. Rebuild after source changes with `npm run build` to refresh the linked CLI. Repeat `npm link --foreground-scripts` to update the installed app's copied runtime. The checkout can reuse its prepared Lean libraries.

`lemma serve` runs the service independently for browser development and prints its local URL. Stop that terminal process when finished. `LEMMA_PORT` changes the server port; `LEMMA_URL` points the CLI at that local HTTP origin.

`lemma desktop` opens the installed app, installing it first if missing. Use `lemma desktop --dev` to build and run the native shell from the checkout through Cargo; termination is forwarded to its owned process group. `lemma desktop --prepare` records runtime paths without launching a build. Linked checkouts use ignored `src-tauri/runtime.json`; copied installations stage native sources, configuration, and build products under the user data directory's `desktop/src-tauri`. The native shell uses the compiled service when available, with a source fallback for local development. The launcher resolves `LEMMA_DATA_DIR` and `LEMMA_LEAN_PROJECT` from the calling directory before starting the native app.

The installed app carries its own compiled runtime and assets, so removing or moving the checkout does not remove the app. It records the existing Node executable and default data/library paths; environment variables can override those defaults. Reinstall if that Node executable moves.

The service and CLI use Node's built-in APIs. Lean checks require an existing matching Lean 4 and Lake installation. Run `lemma setup-lean` to prepare the pinned libraries; `LEMMA_LEAN`, `LEMMA_LAKE`, and `LEMMA_LEAN_PROJECT` select existing executables and a project directory. See [Lean setup](lean/README.md).

## Jupyter/Python work

Python computations are a first-class part of the shared notebook, alongside Lean arguments. The app's Python cells and the CLI use one real Jupyter kernel per project: variables defined by either collaborator are available to the other within that project, and outputs appear in both views. Agents collaborate through the CLI as external clients; Lemma does not host an embedded agent.

Run `lemma setup-jupyter` once with Python 3.9 or newer available. This creates a dedicated environment with Jupyter, SymPy, and Matplotlib. Then use **Add Python cell** in the app's Jupyter tab, or publish and execute a file:

```sh
lemma run exploration.py --title 'An experiment'
lemma add python 'Parameters' --python 'n = 12'
lemma set parameters --python-file parameters.py
lemma python parameters
lemma python --all --json
lemma doctor --jupyter --json
lemma python --interrupt
lemma python --restart
```

Use a cell's **Run cell** button or Shift+Enter to execute its saved source. **Run all Python** executes Python cells in notebook order and stops at the first failure. Individual runs use the current shared variables. Code runs only when requested. A failed run retains its source and error output for further work. Text, figures, and rich display results are shared; JSON output includes structured results for agents.

Execution results record the source, workspace revision, and kernel session that produced them. Edited source and results from an earlier session are marked as out of date. Restarting the kernel clears its variables; use Run all to rebuild them. Closing the service also ends the kernel. See [Jupyter setup and agent workflow](jupyter/README.md) for environment selection and lifecycle details.

## Lean work

Each mathematical block can contain editable Lean source. Ordered formal blocks export into one file. The checker reports actual Lean diagnostics and ties results to the current revision. Exporting source alone is not proof. Prose and formal statements remain separate so we can refine their correspondence as we work.

`lemma compile <file> [--title <text>]` adds the complete Lean file as a new formal block and checks the ordered workspace. The source and diagnostics appear in the app. A failed check leaves the source available for editing and returns a nonzero CLI exit status. To revise an existing block, use `lemma set <id> --lean-file <file>` followed by `lemma lean --check`.

`lemma doctor` reports the backend's exact Lean toolchain and library readiness. Use `--json` for agent-readable environment details.

## Checks

```sh
npm run typecheck
npm test
```

Tests cover typed block updates, ordering, persistence failures, concurrent verification, revision consistency, desktop service shutdown, and a real package installation invoked from another directory. `npm test` builds the package first.
