# Writing mathematics with an external agent

Lemma saves your mathematics in projects. Open or create a project from the app's landing page. You write and review mathematics in the app; your agent works in its own terminal through `lemma`. There is no embedded agent or chat to configure. Lean and Python are optional companions to your mathematical writing.

## Write and edit in the app

Add a note, definition, statement, or example, then write directly in its notebook editor. Use **Equation** for mathematics inside a sentence and **Display equation** for mathematics on its own line. Click an existing equation to edit it visually. **Cmd+Shift+E** on macOS, or **Ctrl+Shift+E** elsewhere, opens the equation composer; **Cmd+Enter** or **Ctrl+Enter** inside its visual math field inserts or saves the equation.

The equation composer has a searchable symbol and structure palette. Search by familiar names such as “fraction,” “real numbers,” “for all,” “matrix,” “cases,” or “integral”; filter by category when useful. Templates provide places for numerators, denominators, limits, and matrix entries. **Math keyboard** opens the mathematical keyboard. You can also type or paste notation into the visual field, or open its optional **LaTeX source** section.

The notebook toolbar provides ordinary formatting, lists, code, undo, and redo. **Source** exposes the Markdown and LaTeX exchanged with agents; **Visual editor** returns to normal editing. Available palette entries cover common notation, and the source field supports additional LaTeX commands. Unsupported notation is preserved as source; displaying a symbol does not establish its mathematical meaning or Lean support.

Edits save automatically. Agent changes appear in the same notebook. Review an agent proposal in the app, edit its proposed mathematics if needed, then accept or reject it. Acceptance updates the original block. A proposal whose target has changed cannot overwrite that newer work; request a revised suggestion against the current block.

## Exchange mathematics as text

Block `content` is a Markdown string with inline math in `$...$` and display math between separate `$$` lines. This keeps human and agent edits portable without making Lean the writing format:

```markdown
For $x \in \mathbb{R}$, define the squared loss by

$$
L(x) = (x-a)^2.
$$

Then $L(x) \geq 0$, with equality exactly when $x=a$.
```

Lean source lives separately in `lean`; executable Python lives in `python`. Put these in their own fields rather than interpreting a code fence in the mathematical text as executable source.

## Work through the CLI

Choose the project once, then read the notebook before editing it. The CLI remembers the selection across commands and directories; switching projects in the app does not change it. Use `LEMMA_PROJECT=<id>` to pin a concurrent agent to its project. JSON output includes project identity, block IDs and versions, workspace revision, attached source, proposals, and available proof/execution results:

```sh
lemma project list
lemma project use 'My project'
lemma status --json
lemma get loss --json
```

For a new block, use a quoted heredoc so the shell preserves dollar signs and backslashes:

```sh
lemma add definition 'Loss' --content-file - --json <<'MATH'
For $x \in \mathbb{R}$, let $L(x) = (x-a)^2$.
MATH
```

The assigned ID appears in the returned workspace. In these examples the title `Loss` produces `loss` if that ID is available. Always use the returned ID when one already exists.

Propose a reviewable revision with an explanation:

```sh
lemma propose loss --content-file - \
  --explanation 'State the parameter domain explicitly.' --json <<'MATH'
For $x,a \in \mathbb{R}$, let $L(x) = (x-a)^2$.
MATH
```

This creates a pending record in `workspace.proposals` and leaves the accepted mathematical block unchanged. Read the returned proposal ID, then review it in the app or resolve it through the CLI:

```sh
# Replace proposal-3 with the actual returned proposal ID.
lemma accept proposal-3 --json
# Alternatively, reject it:
lemma reject proposal-3 --json
```

Only one resolution succeeds. `accept` also accepts ordinary block options such as `--content-file reviewed.md` to revise the suggestion before applying it. `set` directly edits an existing block and is appropriate when an edit is already agreed:

```sh
lemma set loss --content-file revised.md --json
```

`set` reads the current block and checks the old values of the fields it changes before writing. A concurrent edit to the same field produces a conflict; a concurrent change to an untouched field is preserved. For reasoning based on a prior read, add a whole-workspace revision guard. If your read returned revision 12:

```sh
lemma set loss --content-file revised.md --if-revision 12 --json
```

All mutations support `--if-revision`. A conflict exits with status 2; JSON errors are written to stderr and include `status: 409`. Read the current state, reconcile the mathematical change, and resubmit against that state. Do not retry the same overwrite blindly. If a connection fails after submission, inspect the notebook or proposal status before repeating the command; it may have committed.

At the HTTP action boundary, a guarded field edit is shaped like this:

```json
{
  "type": "update",
  "id": "loss",
  "patch": { "content": "For $x,a \\in \\mathbb{R}$, let $L(x)=(x-a)^2$." },
  "expected": { "content": "The exact previously read content string." },
  "expectedRevision": 12,
  "actor": "cli"
}
```

Use the actual prior content and revision; this example's placeholder intentionally will not match arbitrary notebook text. `ifRevision` is also supported for compatibility. Proposal actions carry the exact base block plus their patch and explanation; prefer the CLI to assemble this contract.

## Explain alongside the mathematics

Write so the notebook teaches as well as states. Keep each definition, theorem, or algorithm precise, and place a `text` block titled `In plain words: <topic>` directly after it. The explanation:

- names each symbol in everyday terms before relying on it;
- gives an analogy whose structure matches the mathematics, not only its topic;
- works one example with concrete numbers;
- says in a sentence or two why the result holds, and what breaks, and where, when a hypothesis fails;
- connects to the next block or to an open question.

When a computation makes the claim visible, attach a short Python demonstration to the explanation and run it so its output appears in both views. A demonstration illustrates the claim; it does not replace the statement or its Lean proof.

Add the explanation, position it after its block, and run its demonstration. Use the returned ID:

```sh
lemma add text 'In plain words: layers' --content-file layers.md --python-file layers.py --json
lemma move in-plain-words-layers --before <next-block-id> --json
lemma python in-plain-words-layers --json
```

## Link formal work and experiments

An agent can attach a Lean interpretation of your accepted mathematics:

```sh
lemma set loss --lean-file loss.lean --json
lemma lean --check --json
```

Attaching Lean records the author's claimed relationship to the current mathematical content and earlier notebook context. Changing that mathematics or context marks the relationship as needing review. Legacy Lean without a recorded link remains unreviewed. Running the compiler again does not renew the relationship.

Restoring a recovered draft preserves its Lean source as unreviewed: recovery alone does not establish that the old source expresses the recovered mathematics or its new context.

After reviewing or correcting the interpretation against the current mathematics, the agent can explicitly renew that record:

```sh
lemma set loss --rebind-lean --json
```

Lean attachment and rebinding guard the full workspace revision to avoid linking against context that changed during the command. A Lean proposal also requires its preceding context to remain current when accepted.

If you revise a suggestion's mathematical content while keeping its proposed Lean unchanged, that Lean keeps its original recorded interpretation and needs review against your revision. Accepting the edited mathematics does not automatically renew the formal relationship.

A successful Lean check proves the attached formal declarations under their formal assumptions. You still review whether those declarations express your intended mathematical claim. A current correspondence record reports that reviewer's intention; it is not an automatic proof that prose and formalization have identical meaning.

Use Python/Jupyter to explore numerical examples, symbolic calculations, and programs:

```sh
lemma set loss --python-file explore_loss.py --json
lemma python loss --json
```

Python outputs and passing program tests are evidence about those executions. They do not turn an unproved mathematical statement into a Lean theorem. Keep the readable mathematics, its formal interpretation, and executable experiments connected through the same block while assessing each kind of evidence on its own terms.
