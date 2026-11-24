# Jupyter in Lemma

The app and external agent CLI clients share one Python kernel per saved project, owned by the local Lemma service. Each project's variables and outputs are independent. Jupyter/Python cells support exploration, symbolic calculations, numerical experiments, and figures alongside prose and Lean. There is no embedded agent runtime.

## Setup

```sh
lemma setup-jupyter
lemma doctor --jupyter --json
```

Setup needs Python 3.9 or newer and installs the pinned packages in `requirements.txt`, including `jupyter-client`, `ipykernel`, SymPy, and Matplotlib. The managed environment is `<Lemma user data>/jupyter/.venv`; `LEMMA_JUPYTER_ENV` selects another environment directory. `LEMMA_PYTHON` selects an existing Python executable, including a prepared virtual environment. Without an override, the service uses the managed environment when present and otherwise tries `python3`.

Setup prepares dependencies without executing notebook code. A service that was started before setup can discover the new managed environment on its next kernel start. Restart the service to change its environment variables. A copied desktop app uses the same user environment as the CLI, so setup does not need to modify the app bundle.

## Collaborating through the CLI

Select a saved project once with `lemma project use <id>`, or create one with `lemma project create 'My project'`. Later commands remember that choice. Pin `LEMMA_PROJECT=<id>` when several agents work in parallel. The selection is independent of the project open in the app.

```sh
lemma status --json
lemma add python 'Parameters' --python 'n = 12'
lemma run explore.py --title 'Explore the sequence' --json
lemma set explore-the-sequence --python-file revised.py
lemma python explore-the-sequence --json
lemma python --all --json
```

`run` publishes a new cell before executing it. `add` and `set` save source without running it. `python <id>` executes one existing cell using the current kernel variables. `python` or `python --all` executes every block containing Python source in notebook order, stopping on the first failure. Any mathematical block can carry Python source through `--python` or `--python-file`, just as it can carry Lean source. Relative input paths resolve from the CLI's working directory.

If execution cannot start or its connection fails after publication, `run --json` reports `retainedBlockId` and `publishedRevision` when available. Inspect the current workspace and results, then retry with `lemma python <retainedBlockId>` if needed. Submitting `run` again would publish another cell.

Execution commands with `--json` write one JSON snapshot containing the workspace and Jupyter state. Results include cell id, source, revision, session, execution count, status, duration, and structured Jupyter outputs. Failed or unavailable execution returns a nonzero exit status while preserving published source and outputs. `status --json` lets an agent read results produced in the app. `jupyter` and `jupy` are aliases for `python`.

Read the current source before changing a collaborator's cell. Execution requests use the workspace revision to reject changes made while a request is being prepared. Results remain tied to the revision and session that produced them; editing cells or restarting the kernel requires rerunning affected calculations.

## Kernel lifecycle

```sh
lemma python --interrupt
lemma python --restart
```

The kernel starts when code is first run and retains variables between runs from either the app or CLI in that project. There is one active execution at a time per project. Interrupt stops the current project's computation; restart starts a fresh session with empty variables. Run all rebuilds state in notebook order. Switching projects leaves other projects' kernels available; service shutdown ends all owned kernels. Python source is saved with the workspace; saved results can remain visible after the session that produced them has ended, with their session and revision recorded.

Code runs in the project's data directory, `projects/<id>/` beneath the Lemma data root. Use absolute paths when accessing files elsewhere. Cells run for up to 120 seconds by default; `LEMMA_JUPYTER_TIMEOUT_MS` sets another timeout from 100 to 3,600,000 milliseconds. A timeout first interrupts the cell and stops the kernel if it cannot recover. Output limits are reported in cell diagnostics; older outputs may be cleared to keep saved results bounded while retaining their execution metadata.

Long executions, including a sequence of cells run with `--all`, can outlast the CLI's HTTP connection (about five minutes). Losing that connection does not stop the shared run. Inspect `lemma status --json` or follow `lemma watch --json` for its results before deciding whether to execute again.
