# Jupyter in Lemma

Every saved Lemma project owns one live Python kernel (`ipykernel`) hosted by
the local Lemma service. Both the desktop app and the `lemma` CLI talk to that
same kernel, so variables, streams, tracebacks, and Matplotlib figures stay in
sync without embedding an agent runtime — while each project's state stays
isolated from other projects.

## Setup

```sh
lemma setup-jupyter
lemma doctor --jupyter --json
```

Setup requires Python 3.9+ and installs the pinned packages in
[`requirements.txt`](requirements.txt) (`jupyter-client`, `ipykernel`, SymPy,
and Matplotlib) into `<Lemma user data>/jupyter/.venv` without running any
notebook code or modifying the desktop app bundle.

- `LEMMA_JUPYTER_ENV` selects an alternate virtual-environment directory.
- `LEMMA_PYTHON` points directly at an existing Python executable.
- Without an override, the service uses the managed environment when present
  and falls back to `python3`. A running service discovers a newly created
  managed environment on the next kernel start; restart the service to pick up
  changed environment variables.

## Collaborating from the CLI

Select a project once with `lemma project use <id>` (independent of the project
open in the app), or pin `LEMMA_PROJECT=<id>` when multiple agents work in
parallel.

```sh
lemma status --json
lemma add python 'Parameters' --python 'n = 12'
lemma run explore.py --title 'Explore the sequence' --json
lemma set explore-the-sequence --python-file revised.py
lemma python explore-the-sequence --json
lemma python --all --json
```

- **Publish vs. execute**: `add` and `set` save Python source without running
  it. `run` publishes a new cell and executes it. `python <id>` runs one
  existing cell; `python` or `python --all` runs every block with Python source
  in notebook order, stopping on the first failure (`jupyter` and `jupy` are
  aliases for `python`). Any mathematical block can attach Python via
  `--python` or `--python-file` (paths resolve from the CLI's working
  directory).
- **Revision-stamped results**: Execution checks the current workspace revision
  to reject concurrent edits, and stamps every output with the revision and
  kernel session that produced it. Editing a cell or restarting the kernel
  marks earlier results stale until rerun.
- **Recovery on failure**: `--json` returns one snapshot containing workspace
  and Jupyter state (id, source, revision, session, execution count, status,
  duration, and structured outputs), exiting nonzero on failure while keeping
  published source intact. If `run --json` fails or drops its connection after
  publishing, read `retainedBlockId` and `publishedRevision` and retry with
  `lemma python <retainedBlockId>` instead of calling `run` again.

## Kernel lifecycle & limits

```sh
lemma python --interrupt
lemma python --restart
```

Kernels start lazily on first execution and run one cell at a time per project.
Switching projects leaves other kernels warm; shutting down the service stops
all owned kernels. Saved outputs remain visible after a session ends, labeled
with the session and revision that produced them.

- **Working directory**: Code runs in `projects/<id>/` under the Lemma data
  root; use absolute paths for files elsewhere.
- **Timeouts & output bounds**: Cells time out after 120 seconds by default
  (`LEMMA_JUPYTER_TIMEOUT_MS` sets 100 to 3,600,000 ms). On timeout, Lemma
  interrupts the cell and stops the kernel if it cannot recover. Output limits
  appear in cell diagnostics; older outputs may be cleared to stay bounded
  while keeping execution metadata.
- **Long runs**: A slow cell or `--all` sequence can outlast the CLI's ~5-minute
  HTTP connection without stopping the shared run. Check `lemma status --json`
  or follow `lemma watch --json` before retrying.
