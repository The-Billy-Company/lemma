# Working in this repository

## Shared mathematical workspace

- Agents collaborate with the user as external CLI clients; Lemma does not host agents. Read the live workspace through `lemma status --json` or `lemma get <id> --json`, and use `lemma watch --json` to observe saved changes.
- When a mutation depends on a snapshot, pass its revision with `--if-revision`. On a conflict, read the current state and reconcile before submitting again.

## Scope and authority

- Use the requested outcome and applicable repository guidance to define the scope. Read the relevant local documentation and existing implementation before choosing tools or changing behavior.
- Preserve unrelated work. Check current state at its authoritative source before repeating an operation that may already have taken effect.

## Execution and recovery

- Track the conditions that make the task complete. For changes with an uncertain dependency, test it early through the smallest useful real path.
- Investigate recurring failures using retained output and the tool's documented recovery steps. Retry after correcting a cause, finding new evidence, or identifying a documented transient failure. When evidence invalidates the approach, change it.
- At a handoff, record the remaining conditions, relevant evidence, and next useful step. If authorized paths are exhausted, state what is blocked and what would let the work resume.

## Engineering

- Reuse the repository's established primitives and conventions. Change a contract at its authoritative definition and update its consumers and verification together. Preserve compatibility for existing callers unless the requested change requires otherwise.
- Model valid states explicitly and validate external data at the boundary. Give runtime resources a clear owner and cleanup path, including cancellation and failure.
- Ground performance work in representative measurements. Keep claims scoped to the cases and conditions the evidence covers.

## Verification

- Exercise the affected behavior through its normal entry point. Check relevant failure and recovery paths, then run the repository's required checks. Preserve the strength of those checks when fixing a failure.
- Report the result, verification performed, and any remaining gaps. Add standing guidance only when it changes future work, and keep specialist detail in the relevant documentation.

## Shared mathematical workspace

- Collaborate through the `lemma` CLI against the user's running app or service. Agents run outside Lemma; the app and CLI share source, results, and runtime state.
- All notebook operations belong to a saved project. Use `lemma project list` and `lemma project use <id>` once; subsequent commands remember that choice independently of the app's open project. For parallel agents, pin `LEMMA_PROJECT=<id>` or use `--project <id>` so another terminal's selection cannot redirect work.
- Python/Jupyter and Lean are both supported working media. Choose the one that fits the mathematical task. See `jupyter/README.md` for shared Python execution and `lean/README.md` for Lean.
- Read `lemma status --json` before editing. Run Python with `lemma python <id> --json` or publish a file with `lemma run <file> --json`. Python variables belong to the shared kernel; coordinate interruption and restart, and check result revision and session before relying on outputs.
