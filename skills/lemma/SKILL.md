---
name: lemma
description: Use Lemma (also called Lema), the user's shared mathematical workspace, through its CLI from any repository. Use for reading or writing saved project mathematics, Python/Jupyter experiments, Lean proofs, or continuing work in Lemma. Do not activate merely because a mathematical statement or code declaration is called a lemma.
---

# Lemma

Lemma is a local mathematical notebook shared by the user in a desktop app and external agents through the global `lemma` CLI. Prose, Python results, and Lean source live in saved projects. Work from the current repository; the Lemma source checkout is not required. Use the CLI to read and change the notebook rather than editing its saved data files or creating a separate notebook.

## Connect and recover context

1. Run `lemma --version` and `lemma --help` when the installed interface is unfamiliar. If the command is missing, report that the Lemma CLI must be installed or made available on PATH; do not assume this repository contains its source.
2. Run `lemma project list --json` and inspect `lemma project current --json` when a selection exists. Use the user's intended saved project, not an arbitrary first result. If the intended project is unclear, ask which one; create a project when the task calls for a new one.
3. Select with `lemma project use <id>` when appropriate, then pin subsequent commands and delegated work with `--project <id>` or `LEMMA_PROJECT=<id>`. Selection persists across directories independently of the app's open project. Explicit pinning prevents another terminal from redirecting your work.
4. Read `lemma status --project <id> --json` before changes. Recover the mathematical question, accepted blocks, attached source, pending proposals, proof status, and Python results from that state. Use `lemma get <block-id> --project <id> --json` for a specific block.

Every notebook operation needs a saved project. `--project` overrides `LEMMA_PROJECT`, which overrides the remembered selection. Carry the project ID explicitly into another agent's instructions.

The CLI connects to the running app/service at `http://127.0.0.1:4317`; `LEMMA_URL` selects another local HTTP origin. For `connection_failed`, start the app with `lemma desktop` or use an independently owned `lemma serve` when that suits the task. For `incompatible_service`, the running app/service needs the updated runtime and a restart. Report the condition and coordinate a restart because quitting the service ends its shared kernels and Lean checks. Do not work around incompatibility by editing project files directly.

## Read, edit, and follow changes

Use the workspace revision returned by the read that informed a mutation:

```sh
lemma get <block-id> --project <project-id> --json
lemma set <block-id> --project <project-id> \
  --content-file /absolute/path/to/revision.md --if-revision <revision> --json
```

Use actual returned block and proposal IDs. Do not guess IDs from titles. A revision guard covers the whole workspace, including block order and preceding context. On conflict, reread, reconcile, and submit against the new revision. JSON errors go to stderr; exit codes are 0 for success, 1 for failure, and 2 for conflict.

Use `set` for authorized edits. Use `propose --explanation` when the user requests a reviewable suggestion; proposals leave the accepted block unchanged until resolved. Do not require proposal approval for every ordinary edit. Read [authoring](references/authoring.md) when composing mathematics, making proposals, or attaching Lean.

After saving or starting execution, inspect the returned state and follow changes with a bounded watch when needed:

```sh
lemma watch --project <project-id> --after <revision> --once --timeout 30 --json
```

Watch emits newline-delimited state envelopes; a timeout returns code `timeout`. Only saved edits are visible. App drafts may not have saved yet. Proof or execution updates can arrive at the same workspace revision: `--after` filters those snapshots too, so inspect `status --json` or watch without `--after` when waiting for results rather than a later edit.

If a command loses its connection after submission, inspect current state before retrying. It may already have committed. `run` and `compile` publish a block before executing/checking it; recover using that retained block rather than publishing a duplicate.

## Write mathematics that can be continued

Follow each definition, theorem, or algorithm with a `text` block titled `In plain words: <topic>`, positioned directly after it. Name the symbols, give an analogy with the same structure, work a concrete numerical example, explain why the claim holds, and show what breaks when a hypothesis fails. Connect to the next step or open question. Attach and run a short Python demonstration when it helps make the claim visible.

Keep useful decisions, assumptions, and unresolved work in project text blocks when the task needs a durable handoff. Another agent can read the saved project; it cannot recover reasoning that exists only in this chat.

## Choose the working medium

- Put readable mathematics in Markdown/LaTeX `content`. Python and Lean belong in their separate executable source fields, not only in code fences.
- Use Python/Jupyter for exploration, symbolic or numerical calculations, and figures. Run through `lemma python <block-id> --project <id> --json` or publish a file with `lemma run /absolute/path/to/file.py --project <id> --json` so the user sees the source and results.
- Use Lean when a formal argument fits the task. `lemma lean --project <id> --check --if-revision <revision> --json` checks a specific observed revision. Exporting source alone is not verification. Review whether the formal statement expresses the prose; a successful check does not establish that correspondence automatically.

Read [execution](references/execution.md) before running or recovering Python/Lean work, setting up either environment, or controlling a shared kernel. CLI input paths resolve from your terminal directory, but Python executes in the saved project's data directory. Use absolute paths inside cells for files in the repository you are working on.
