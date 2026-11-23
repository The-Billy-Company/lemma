import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkLean, compileWorkspace, generateLean, getCheckTimeout, inspectLeanEnvironment, type LeanResult } from './lean.ts';
import { applyAction, initialWorkspace, type Block, type Workspace } from './model.ts';

function project(content: string, lean = '', kind: Block['kind'] = 'theorem'): Workspace {
  return { revision: 1, title: 'Untitled', events: [], blocks: [{ id: 'claim', kind, title: 'A claim', content, lean }] };
}

async function checked(workspace: Workspace, signal?: AbortSignal): Promise<LeanResult> {
  const directory = await mkdtemp(join(tmpdir(), 'lemma-lean-test-'));
  try {
    const result = await checkLean(generateLean(workspace), directory, signal);
    assert.deepEqual(await readdir(directory), [], 'verification must clean its temporary files');
    return result;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('an empty project stays blank and does not manufacture a theorem', () => {
  const compiled = compileWorkspace(initialWorkspace());
  assert.deepEqual(compiled.blocks, []);
  assert.equal(compiled.autoCheck, false);
  assert.doesNotMatch(compiled.source, /\btheorem\b|agent|ownership|budget/i);
});

test('the automatic converter uses explicit domains and exact parsed statements', () => {
  const compiled = compileWorkspace(project('∀ n : Nat, (n + 0) = n'));
  assert.equal(compiled.blocks[0]?.status, 'generated');
  assert.equal(compiled.autoCheck, true);
  assert.match(compiled.source, /∀ \(«n» : Nat\)/);
  assert.match(compiled.source, /intro «n»/);
  assert.match(compiled.source, /omega/);
  assert.equal(generateLean(project('∀ n : Nat, (n + 0) = n')), compiled.source);
});

test('prose, free variables, injected commands, and unsupported domains stay unformalized', () => {
  for (const content of ['Every group has an identity.', 'n + 0 = n', '1 = 1\nrun_cmd IO.println "execute"', 'forall x : Real, x = x']) {
    const compiled = compileWorkspace(project(content));
    assert.equal(compiled.blocks[0]?.status, 'unformalized', content);
    assert.equal(compiled.autoCheck, false, content);
    assert.doesNotMatch(compiled.source, /run_cmd|IO\.println/);
  }
});

test('notes are not interpreted as claims and unsupported claims prevent automatic checking', () => {
  const workspace = project('1 + 1 = 2');
  workspace.blocks.push({ id: 'notes', kind: 'text', title: '', content: 'Consider a different approach.', lean: '' });
  assert.equal(compileWorkspace(workspace).autoCheck, true);
  workspace.blocks.push({ id: 'other', kind: 'theorem', title: '', content: 'A conjecture about groups.', lean: '' });
  assert.equal(compileWorkspace(workspace).autoCheck, false);
});

test('authored Lean is preserved with imports hoisted and never checked automatically', () => {
  const compiled = compileWorkspace(project('A custom definition', 'import Std\n\ndef identity (n : Nat) : Nat := n', 'definition'));
  assert.equal(compiled.blocks[0]?.status, 'attached');
  assert.equal(compiled.autoCheck, false);
  assert.ok(compiled.source.indexOf('import Std') < compiled.source.indexOf('namespace Lemma'));
  assert.match(compiled.source, /def identity \(n : Nat\) : Nat := n/);
  assert.equal(compiled.blocks[0]?.correspondence, 'unreviewed');
});

test('a successful Lean check cannot renew correspondence after the mathematics changes', async () => {
  let workspace = applyAction(initialWorkspace(), { type: 'add', kind: 'theorem', title: 'Identity', content: '∀ n : Nat, n = n', lean: 'theorem identity (n : Nat) : n = n := by rfl' });
  const id = workspace.blocks[0]!.id;
  assert.equal(compileWorkspace(workspace).blocks[0]?.correspondence, 'current');
  workspace = applyAction(workspace, { type: 'update', id, patch: { content: '1 + 1 = 3' } });
  assert.equal(compileWorkspace(workspace).blocks[0]?.correspondence, 'stale');
  const result = await checked(workspace);
  assert.equal(result.status, 'verified', result.diagnostics);
  assert.equal(compileWorkspace(workspace).blocks[0]?.correspondence, 'stale');
  assert.match(compileWorkspace(workspace).blocks[0]?.correspondenceReason ?? '', /mathematics.*changed/);
});

test('earlier context edits invalidate downstream authored formalization without changing its Lean', () => {
  let workspace = applyAction(initialWorkspace(), { type: 'add', kind: 'definition', title: 'Domain', content: 'Let n be a natural number.', lean: 'def domain := Nat' });
  workspace = applyAction(workspace, { type: 'add', kind: 'theorem', title: 'Identity', content: '∀ n : Nat, n = n', lean: 'theorem identity (n : Nat) : n = n := by rfl' });
  assert.equal(compileWorkspace(workspace).blocks[1]?.correspondence, 'current');
  workspace = applyAction(workspace, { type: 'update', id: workspace.blocks[0]!.id, patch: { content: 'Let n be an integer.' } });
  const compiled = compileWorkspace(workspace);
  assert.equal(compiled.blocks[1]?.status, 'attached');
  assert.equal(compiled.blocks[1]?.correspondence, 'stale');
  assert.match(compiled.blocks[1]?.correspondenceReason ?? '', /earlier mathematical context/);
});

test('full authored Lean modules preserve module mode and public imports', () => {
  const compiled = compileWorkspace(project('', 'module\npublic import Init\npublic theorem identity (n : Nat) : n = n := by rfl'));
  assert.ok(compiled.source.indexOf('\nmodule\n') < compiled.source.indexOf('public import Init'));
  assert.ok(compiled.source.indexOf('public import Init') < compiled.source.indexOf('namespace Lemma'));
  assert.equal(compiled.autoCheck, false);
});

test('only actual umbrella imports receive the measured five-minute checking budget', () => {
  assert.equal(getCheckTimeout('import Mathlib\nexample : True := by trivial'), 300_000);
  assert.equal(getCheckTimeout('module\npublic import Cslib'), 300_000);
  assert.equal(getCheckTimeout('import Std Mathlib'), 300_000);
  assert.equal(getCheckTimeout('import Mathlib.Data.Real.Basic'), 30_000);
  assert.equal(getCheckTimeout('-- import Mathlib\nexample : True := by trivial'), 30_000);
  assert.equal(getCheckTimeout('def label : String := "import Mathlib"'), 30_000);
});

test('Lean actually checks generated quantified and closed arithmetic', async () => {
  for (const content of ['∀ n : Nat, n + 0 = n', 'forall n : Int, n + (-1) <= n', '(2 ^ 10) = 1024', '1 < 2 and 2 <= 2', '-2 ^ 2 = -4', 'False -> True <-> True', 'forall constructor : Nat, constructor = constructor']) {
    const result = await checked(project(content));
    assert.equal(result.status, 'verified', `${content}\n${result.diagnostics}`);
    assert.match(result.version ?? '', /^4\./);
  }
});

test('false generated propositions fail the real Lean checker', async () => {
  for (const content of ['1 + 1 = 3', 'False -> True <-> False', '1 - 2 = 0']) {
    const result = await checked(project(content));
    assert.equal(result.status, 'failed', content);
    assert.match(result.diagnostics, /decide|false/i);
  }
});

test('explicit authored declarations can be checked and comments and strings are not proof holes', async () => {
  for (const source of [
    '/- nested /- sorry -/ comment -/\n-- axiom is only a word here\ndef label : String := "admit sorry axiom"\ntheorem reflexive (n : Nat) : n = n := by rfl',
    'module\npublic import Init\npublic theorem identity (n : Nat) : n = n := by rfl',
  ]) {
    const result = await checked(project('', source));
    assert.equal(result.status, 'verified', result.diagnostics);
  }
});

test('authored Mathlib, CSLib, and local-library imports use the pinned Lake environment', async () => {
  const source = [
    'import Mathlib.Basic.Real.Basic',
    'import Mathlib.Tactic.Ring',
    'import Cslib.Foundations.Data.OmegaSequence.Init',
    'import Lemma',
    'example (x y : ℝ) : (x + y)^2 = x^2 + 2*x*y + y^2 := by ring',
    'example (a : Nat) (s : Cslib.ωSequence Nat) : Cslib.ωSequence.head (Cslib.ωSequence.cons a s) = a := Cslib.ωSequence.head_cons a s',
  ].join('\n');
  const result = await checked(project('', source));
  assert.equal(result.status, 'verified', result.diagnostics);
  assert.equal(result.version, '4.36.0');
});

test('proof holes and added axiom declarations never receive verified status', async () => {
  for (const source of ['theorem unfinished : True := by sorry', 'example : True := by admit', 'axiom impossible : False']) {
    const result = await checked(project('', source));
    assert.equal(result.status, 'failed');
    assert.match(result.diagnostics, /holes|axiom/i);
  }
});

test('pre-cancelled checking does not execute Lean', async () => {
  const controller = new AbortController();
  controller.abort();
  const result = await checked(project('1 = 1'), controller.signal);
  assert.notEqual(result.status, 'verified');
  assert.match(result.diagnostics, /cancelled/);
});

test('missing project configuration reports unavailable instead of claiming libraries are installed', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'lemma-environment-test-'));
  const previous = process.env.LEMMA_LEAN_PROJECT;
  process.env.LEMMA_LEAN_PROJECT = directory;
  try {
    const environment = await inspectLeanEnvironment();
    assert.equal(environment.status, 'unavailable');
    assert.equal(environment.projectRoot, directory);
    assert.match(environment.diagnostics.join('\n'), /configuration.*unavailable/i);
  } finally {
    if (previous === undefined) delete process.env.LEMMA_LEAN_PROJECT;
    else process.env.LEMMA_LEAN_PROJECT = previous;
    await rm(directory, { recursive: true, force: true });
  }
});
