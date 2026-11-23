# Lemma's Lean environment

This Lake project supplies the compiler and libraries used by the native app and CLI. The notebook starts blank. Source files in `Checks/` test the environment and are not inserted into the notebook.

## Setup

After installing the Lemma CLI, use Node 24 or newer and an existing Lean **4.36.0** installation with its matching Lake executable. The setup helper recognizes an existing mise installation; for another installation, select its executables:

```sh
export LEMMA_LEAN=/absolute/path/to/lean-4.36.0/bin/lean
export LEMMA_LAKE=/absolute/path/to/lean-4.36.0/bin/lake
lemma setup-lean
```

Run this from any directory. If the pinned mise toolchain is already installed, omit the two exports. The helper resolves the pinned dependencies, restores the official compiled Mathlib cache, builds CSLib elaboration artifacts, and checks `import Mathlib`, `import Cslib`, a real-number identity with `ring`, and CSLib's infinite-sequence theorem. It uses two workers and bounds each setup stage. Interrupting it terminates its owned process group. Repeating setup reuses completed work. The helper does not install Lean or Lake globally.

For copied installations, setup seeds a writable project in the `lean` subdirectory of Lemma's user data directory (`~/Library/Application Support/Lemma/lean` on macOS). Dependency checkouts, build products, and caches remain under that project's `.lake/` and `.cache/`, outside the installed package. A development checkout with an existing `lean/.lake/` reuses that project. Set `LEMMA_LEAN_PROJECT` to choose another project directory; setup preserves existing files there. The app never downloads dependencies while checking a notebook. From another terminal, use `lemma doctor` to inspect the live service's compiler, project path, and library readiness.

## Use libraries in a notebook

Agents can author an ordinary Lean file, then add and check it in the shared notebook:

```sh
lemma compile /absolute/path/to/Claim.lean --title 'A claim'
```

Put the required imports in that file. `Mathlib` is the mathematical library; the computer-science library's actual module name is **`Cslib`**, including its capitalization. Narrow imports such as `Mathlib.Data.Real.Basic` and `Cslib.Foundations.Data.OmegaSequence.Init` reduce checking cost. The app preserves authored Lean and compiles it only after an explicit check. This local compiler executes trusted authored code; it is not a sandbox for hostile Lean or imported metaprograms.

The automatic formula converter remains deliberately smaller than Lean. Unsupported notation and prose stay unformalized. A verified result applies to the exported declarations; it does not formalize unconverted notebook text.

## Reusable project modules

The `Lemma` library is declared in `lakefile.toml`. Agents can create `Lemma/MyTheory.lean` inside the active project and build it with the matching Lake executable from that project directory:

```sh
"$LEMMA_LAKE" build Lemma.MyTheory
```

Import the resulting module with `import Lemma.MyTheory` in another file or notebook block. Add imports to the initially empty `Lemma.lean` entry point when a project wants an umbrella module. No project mathematics is assumed by this environment.

## Pins and verification

`lean-toolchain` pins Lean 4.36.0. `lake-manifest.json` records every resolved dependency revision. The direct library pins are:

- [Mathlib v4.36.0](https://github.com/leanprover-community/mathlib4/tree/fc4f59e577feb1a4956671bc04ac18aaaf8cd842).
- [CSLib 22b39634](https://github.com/leanprover/cslib/tree/22b39634cb3dc80d829683ad1f65c5680b722309), whose [own package file](https://github.com/leanprover/cslib/blob/22b39634cb3dc80d829683ad1f65c5680b722309/lakefile.toml) requires Mathlib v4.36.0.

The checker validates the actual compiler version and obtains module paths through Lake. It then owns a direct Lean subprocess, with one thread, bounded diagnostics, cancellation, and temporary-file cleanup. Generated and narrow-import checks have a 30-second deadline and a 2 GiB Lean memory threshold. Explicit umbrella imports of `Mathlib` or `Cslib` receive five minutes and 8 GiB because loading every module requires more time and memory. Lean [samples resident memory at runtime checkpoints](https://github.com/leanprover/lean4/blob/v4.36.0/src/runtime/memory.cpp#L139); imported pages count, and imports can overshoot before the next checkpoint. These thresholds are not operating-system memory limits. Dependency setup has separate stage deadlines. Explicit proof-hole and axiom declarations are rejected as an application policy; a successful result means Lean accepted the exported declarations, not that imported or metaprogram-generated axioms were independently audited. Third-party source and licenses remain in the ignored dependency checkouts.
