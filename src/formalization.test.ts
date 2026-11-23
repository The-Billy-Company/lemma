import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { bindFormalization, formalizationContexts, formalizationCorrespondence } from './formalization.ts';
import { applyAction, initialWorkspace, parseWorkspace, type Block } from './model.ts';

const definition: Block = { id: 'domain', kind: 'definition', title: 'Domain', content: 'Let n be a natural number.', lean: 'def domain := Nat' };
const claim: Block = { id: 'claim', kind: 'theorem', title: 'Identity', content: '∀ n : Nat, n = n', lean: 'theorem identity (n : Nat) : n = n := by rfl' };

test('browser-compatible source fingerprints agree with SHA-256 for Unicode and block boundaries', () => {
  for (const lean of ['', 'abc', 'x'.repeat(55), 'x'.repeat(56), 'x'.repeat(63), 'x'.repeat(64), 'x'.repeat(65), '∀ n ∈ ℕ, n = n\n'.repeat(1000)]) {
    assert.equal(bindFormalization({ ...claim, lean }, []).sourceHash, createHash('sha256').update(lean).digest('hex'));
  }
});

test('legacy Lean is unreviewed, and a binding records intended correspondence without asserting proof', () => {
  assert.equal(formalizationCorrespondence(claim, [definition]).status, 'unreviewed');
  const linked = { ...claim, formalization: bindFormalization(claim, [definition]) };
  const result = formalizationCorrespondence(linked, [definition]);
  assert.equal(result.status, 'current');
  assert.match(result.reason, /intended correspondence/);
  assert.match(result.reason, /not whether.*matches your intent/);
  assert.equal(formalizationCorrespondence({ ...linked, lean: '' }, [definition]).status, 'none');
});

test('mathematics, formal source, and prior context invalidate independently while labels do not', () => {
  const linked = { ...claim, formalization: bindFormalization(claim, [definition]) };
  for (const changed of [{ ...linked, content: '1 + 1 = 3' }, { ...linked, kind: 'definition' as const }, { ...linked, lean: `${linked.lean}\n` }]) {
    assert.equal(formalizationCorrespondence(changed, [definition]).status, 'stale');
  }
  assert.match(formalizationCorrespondence({ ...linked, content: '1 + 1 = 3' }, [definition]).reason, /Checking Lean alone does not update this link/);
  for (const earlier of [{ ...definition, content: 'Let n be an integer.' }, { ...definition, lean: 'def domain := Int' }, { ...definition, python: 'n = 2' }]) {
    assert.equal(formalizationCorrespondence(linked, [earlier]).status, 'stale');
  }
  assert.equal(formalizationCorrespondence({ ...linked, title: 'New label' }, [{ ...definition, title: 'Renamed context' }]).status, 'current');
  assert.equal(formalizationCorrespondence(linked, []).status, 'stale');
  assert.equal(formalizationCorrespondence(linked, [definition, { ...definition, id: 'new-context' }]).status, 'stale');
});

test('ordered context fingerprints agree with independent bindings and detect reordered declarations', () => {
  const blocks = [definition, { ...definition, id: 'second', content: 'Assume n is positive.' }, claim];
  const contexts = formalizationContexts(blocks);
  for (const [index, block] of blocks.entries()) assert.equal(contexts[index], bindFormalization(block, blocks.slice(0, index)).contextHash);
  const linked = { ...claim, formalization: bindFormalization(claim, blocks.slice(0, 2)) };
  assert.equal(formalizationCorrespondence(linked, [blocks[1]!, blocks[0]!]).status, 'stale');
});

test('attachment persists its binding, content-only edits stale it, and explicit reattachment rebinds', () => {
  let workspace = applyAction(initialWorkspace(), { type: 'add', kind: 'definition', title: definition.title, content: definition.content, lean: definition.lean });
  workspace = applyAction(workspace, { type: 'add', kind: 'theorem', title: claim.title, content: claim.content, lean: claim.lean });
  const id = workspace.blocks[1]!.id;
  let block = workspace.blocks[1]!;
  assert.equal(formalizationCorrespondence(block, workspace.blocks.slice(0, 1)).status, 'current');
  assert.deepEqual(parseWorkspace(JSON.parse(JSON.stringify(workspace))).blocks[1]?.formalization, block.formalization);
  workspace = applyAction(workspace, { type: 'update', id, patch: { content: '1 + 1 = 3' } });
  block = workspace.blocks[1]!;
  assert.equal(formalizationCorrespondence(block, workspace.blocks.slice(0, 1)).status, 'stale');
  workspace = applyAction(workspace, { type: 'update', id, patch: { lean: block.lean } });
  assert.equal(formalizationCorrespondence(workspace.blocks[1]!, workspace.blocks.slice(0, 1)).status, 'current');
  workspace = applyAction(workspace, { type: 'update', id, patch: { lean: '' } });
  assert.equal(workspace.blocks[1]?.formalization, undefined);
});
