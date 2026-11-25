# Authoring in Lemma

These commands assume `LEMMA_PROJECT` is pinned to the intended project ID. Add `--if-revision` using the revision from the read informing each mutation; reread after a conflict. Use returned IDs in subsequent commands.

## Mathematical text and executable source

Blocks have kinds `text`, `definition`, `theorem`, `example`, and `python`. Their `content` is Markdown, with inline math in `$...$` and display math between separate `$$` lines. Executable source lives in the `python` and `lean` fields. Use quoted heredocs to preserve dollar signs and backslashes:

```sh
lemma add definition 'Squared loss' --if-revision <revision> --content-file - --json <<'MATH'
For $x,a \in \mathbb{R}$, define

$$
L(x) = (x-a)^2.
$$
MATH
```

Source flags include `--content-file`, `--python-file`, and `--lean-file`. `-` reads stdin, but one command can consume stdin for only one source. CLI file inputs resolve from the agent's current directory. Prefer files or quoted heredocs to shell-interpolated mathematical strings.

After the definition, add a `text` explanation immediately following it. For this example: `x` is a prediction, `a` is the target, and the loss is their squared gap. An analogy is squared distance on a number line. At `x=5`, `a=2`, the loss is `9`; at the target it is `0`. A real square cannot be negative. The real-domain assumption matters: a complex gap of `i` would square to `-1`.

Attach a short Python demonstration to an explanation when useful:

```sh
lemma add text 'In plain words: squared loss' \
  --content-file /absolute/path/to/explanation.md \
  --python-file /absolute/path/to/demo.py --if-revision <revision> --json
lemma move <returned-explanation-id> --before <next-block-id> \
  --if-revision <revision-after-add> --json
lemma python <returned-explanation-id> --json
```

New blocks are appended. Move the explanation before the next existing block when necessary; no move is needed when it already follows its statement. Block order matters for later Python and Lean dependencies.

## Suggestions and direct edits

For a requested suggestion, use:

```sh
lemma propose <block-id> --content-file /absolute/path/to/suggestion.md \
  --explanation 'State the parameter domain explicitly.' \
  --if-revision <revision> --json
```

Read the returned proposal ID. The user can review it in the app, or an authorized agent can resolve it with `lemma accept <proposal-id> --json` or `lemma reject <proposal-id> --json`. A changed target cannot be overwritten by a stale proposal. Use `set` for an edit the user already authorized; proposals are not a mandatory approval step.

For related changes that must appear together, `lemma batch <file|-> --if-revision <revision> --json` takes a nonempty JSON array of actions. Prefer the ordinary commands unless an atomic batch is useful. Check the installed interface rather than inventing an action schema.

## Lean interpretation

```sh
lemma set <block-id> --lean-file /absolute/path/to/Claim.lean \
  --if-revision <revision> --json
lemma lean --check --if-revision <revision-after-set> --json
```

Attaching Lean records the author's claimed relationship to the mathematical content and preceding context. Changing that mathematics or context can make the relationship need review. A compiler run does not renew it.

After actually reviewing or correcting the Lean against the current mathematics and context, use `lemma set <block-id> --rebind-lean --if-revision <revision> --json`. Rebinding records that review; it does not prove prose and formal source have identical meaning. Lean recovered from a draft or carried over from an edited proposal may also need review.

Keep claims precise: Python demonstrates an execution; Lean verifies its formal declarations under their assumptions; the mathematical prose still needs a faithful interpretation.
