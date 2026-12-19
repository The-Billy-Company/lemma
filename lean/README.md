# Lean in Lemma

This Lake workspace pins **Lean 4.36.0** together with Mathlib and CSLib for
both the desktop app and the `lemma` CLI. Lemma keeps prose and formal proofs
separate: notebooks start blank, and exported Lean blocks are checked by a
direct Lean 4.36.0 subprocess rather than downloading dependencies mid-check or
pretending prose is proof.

| Path | Contents |
| --- | --- |
| [`lean-toolchain`](lean-toolchain) | Pins `leanprover/lean4:v4.36.0` |
| [`lakefile.toml`](lakefile.toml) | Declares the `Lemma` library (`autoImplicit = false`, `warningAsError = true`) and direct `mathlib` / `cslib` pins |
| [`lake-manifest.json`](lake-manifest.json) | Locked revisions for every transitive dependency |
| [`Lemma.lean`](Lemma.lean) | Initially empty umbrella module for reusable project theories |
| [`Checks/Environment.lean`](Checks/Environment.lean) | Environment smoke tests (`Mathlib`, `Cslib`, `ring`, `Cslib.ωSequence.head_cons`); never inserted into notebooks |

## Setup

Requires Node 24+ and an existing Lean 4.36.0 installation with its matching
Lake binary. `lemma setup-lean` detects a pinned `mise` toolchain
automatically; for another installation, point to its executables first:

```sh
export LEMMA_LEAN=/absolute/path/to/lean-4.36.0/bin/lean
export LEMMA_LAKE=/absolute/path/to/lean-4.36.0/bin/lake
lemma setup-lean
```

Setup resolves pinned dependencies, restores the official compiled Mathlib
cache, builds CSLib elaboration artifacts, and checks
[`Checks/Environment.lean`](Checks/Environment.lean) with two workers and
bounded stage deadlines. Interrupting it stops its owned process group, and
re-running reuses completed work. It never installs Lean or Lake globally.

- **Project location**: Copied installs seed a writable Lake project under
  `~/Library/Application Support/Lemma/lean` on macOS (caches and `.lake/` stay
  outside the package). A development checkout with an existing `lean/.lake/`
  reuses itself. Set `LEMMA_LEAN_PROJECT` to choose another directory; existing
  files there are preserved.
- **Health check**: Run `lemma doctor` from any terminal to inspect the live
  service's compiler version, project path, and library readiness.

## Using libraries & reusable modules

Author a normal `.lean` file with its own imports, then add and check it in the
shared notebook:

```sh
lemma compile /absolute/path/to/Claim.lean --title 'A claim'
```

- **Library names**: Use `Mathlib` and **`Cslib`** (note capitalization). Narrow
  imports like `Mathlib.Data.Real.Basic` and
  `Cslib.Foundations.Data.OmegaSequence.Init` check much faster than umbrella
  imports.
- **Reusable modules**: Create `Lemma/MyTheory.lean` in the active Lean project,
  build it with `"$LEMMA_LAKE" build Lemma.MyTheory`, and import it with
  `import Lemma.MyTheory` in any file or block. Re-export shared modules from
  [`Lemma.lean`](Lemma.lean) if you want an umbrella entry point.
- **Scope**: Authored Lean is preserved verbatim and compiled only on explicit
  checks. The automatic formula converter stays intentionally smaller than Lean;
  a verified result covers only the exported declarations, not unconverted prose.

## Pins & checker boundaries

Direct library pins:

- [Mathlib v4.36.0](https://github.com/leanprover-community/mathlib4/tree/fc4f59e577feb1a4956671bc04ac18aaaf8cd842)
- [CSLib 22b39634](https://github.com/leanprover/cslib/tree/22b39634cb3dc80d829683ad1f65c5680b722309)
  (whose [package file](https://github.com/leanprover/cslib/blob/22b39634cb3dc80d829683ad1f65c5680b722309/lakefile.toml)
  requires Mathlib v4.36.0)

Before checking, Lemma validates the compiler version and asks Lake for module
paths, then runs a single-threaded Lean subprocess with bounded diagnostics,
cancellation, and temp-file cleanup.

- **Time & memory budgets**: Narrow and generated checks get 30 seconds and a
  2 GiB Lean memory threshold; umbrella `import Mathlib` or `import Cslib`
  checks get 5 minutes and 8 GiB. Because Lean
  [samples resident memory at runtime checkpoints](https://github.com/leanprover/lean4/blob/v4.36.0/src/runtime/memory.cpp#L139),
  imports can briefly overshoot before the next checkpoint — these are runtime
  thresholds, not OS hard limits.
- **Trust boundary**: This local checker runs trusted authored code and is not a
  sandbox for hostile Lean or metaprograms. Explicit proof holes and axiom
  declarations are rejected by application policy, while imported or
  metaprogram-generated axioms are not independently audited.
