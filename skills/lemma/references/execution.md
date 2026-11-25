# Python and Lean execution

Pin `LEMMA_PROJECT` or pass `--project <id>` on every project command. Read the current state before running or changing shared work.

## Python/Jupyter

```sh
lemma doctor --jupyter --json
lemma run /absolute/path/to/explore.py --title 'An experiment' \
  --if-revision <revision> --json
lemma set <block-id> --python-file /absolute/path/to/revised.py \
  --if-revision <revision> --json
lemma python <block-id> --json
```

- `run` publishes a new block and then executes it.
- `add` and `set` save source without executing it. Any mathematical block can carry Python.
- `python <id>` executes one block using current shared variables.
- `python --all` (also `python` without an ID) runs every Python-bearing block in order, stopping at the first failure. Use it when rebuilding all state is intended.

Use `lemma setup-jupyter` if the environment needs preparation. It requires Python 3.9 or newer and creates a managed environment with Jupyter, SymPy, and Matplotlib. `LEMMA_PYTHON` can select an existing Python executable. Environment changes to a running service require a restart to take effect; setup of the default managed environment can be discovered on its next kernel start.

The service owns one persistent kernel per project, shared with the app. There is one active execution at a time per project. Variables created by either collaborator are visible to the other. Inspect results' source, workspace revision, and kernel session before relying on them. Saved outputs may outlive their kernel; edited source and earlier-session results are stale.

**Paths differ across the boundary:** the CLI reads `explore.py` relative to your terminal directory, but its code executes in `projects/<id>/` beneath Lemma's data directory. Use absolute paths inside cells for input files and outputs in another repository. Do not change the shared kernel's working directory just to match your terminal.

`lemma python --interrupt` stops the current project's computation. `lemma python --restart` clears its variables by starting a new session. Coordinate these actions with anyone using the project. Quitting the service ends all of its project kernels.

### Failure and recovery

A failed `run` retains its published source and available error output. JSON errors after publication can include `retainedBlockId` and `publishedRevision`. Inspect `lemma status --json` and rerun that block with `lemma python <retainedBlockId> --json` after correcting the cause; another `run` would create another block.

Losing the CLI's HTTP connection does not stop a shared computation. Inspect status or a bounded watch before rerunning or interrupting. Execution updates may use the same workspace revision, so do not filter them out with `watch --after <that-revision>`. A watch timeout alone does not establish execution failure.

Inspect structured execution status and diagnostics as well as exit code. Execution failure leaves the source and results available for recovery. Do not rerun unrelated cells or restart the kernel merely to hide a failure.

## Lean

```sh
lemma doctor --json
lemma compile /absolute/path/to/Claim.lean --title 'A formal argument' \
  --if-revision <revision> --json
lemma lean --check --if-revision <revision-after-compile> --json
lemma lean --out /absolute/path/to/Workspace.lean
```

`compile` adds a complete Lean file as a new formal block and checks the ordered workspace. It already performs a check; a second `lean --check` is needed only after changes or to verify another specific revision. To revise existing work, use `set --lean-file`, then `lean --check`. Export without `--check` writes source without proving it.

If preparation is needed, `lemma setup-lean` prepares the CLI's pinned libraries using an existing matching Lean and Lake installation; it does not globally install those tools. Use `doctor` to diagnose the live backend's toolchain, library project, and readiness. Overrides include `LEMMA_LEAN`, `LEMMA_LAKE`, and `LEMMA_LEAN_PROJECT`. Use the installed version's setup and diagnostics rather than assuming another repository's Lean toolchain is compatible.

Library module names include `Mathlib` and **`Cslib`** (that capitalization). Include required imports in authored files; narrow imports reduce checking cost. Formal blocks export in notebook order.

Inspect `proof.status` and actual diagnostics, not just exported source or a command's JSON output. A failed check retains its published block. After a connection error or check failure, inspect it and edit/check the same block rather than resubmitting `compile` blindly. JSON errors may report `retainedBlockId` and `publishedRevision`.

A successful check applies to the formal declarations at the checked revision. It does not formalize unsupported prose or establish that a Lean attachment still expresses changed mathematics. See [authoring](authoring.md) for interpretation review and `--rebind-lean`.
