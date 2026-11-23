import assert from 'node:assert/strict';
import test from 'node:test';
import type { Block } from './model.ts';
import { acknowledgeDraft, draftConflicts, draftExpected, draftValues, editDraft, hasFormalEdits, rebaseDraft, reconcileDrafts, type DraftField } from '../web/drafts.ts';

const block: Block = { id: 'claim', kind: 'theorem', title: 'Original title', content: 'Original prose', lean: 'Original source' };

test('editing each field preserves concurrent changes to every untouched field', () => {
  for (const field of ['title', 'content', 'lean', 'python'] as const) {
    const draft = editDraft(block, undefined, field, 'Local edit');
    const remote: Block = { ...block, title: 'Remote title', content: 'Remote prose', lean: 'Remote source', python: 'remote_value = 42' };
    const reconciled = reconcileDrafts(new Map([[block.id, draft]]), [remote]).active.get(block.id);
    assert.ok(reconciled);
    assert.deepEqual(Object.keys(reconciled.patch), [field]);
    const view = draftValues(remote, reconciled);
    for (const key of ['title', 'content', 'lean', 'python'] as const) assert.equal(view[key], key === field ? 'Local edit' : remote[key]);
  }
});

test('acknowledging a submission retains newer local input and clears only acknowledged fields', () => {
  const submitted = editDraft(block, undefined, 'content', 'First edit');
  const newer = editDraft(block, submitted, 'content', 'Second edit');
  const titleAlsoChanged = editDraft(block, newer, 'title', 'New title');
  const remaining = acknowledgeDraft(titleAlsoChanged, submitted.patch, { ...block, content: 'First edit' });
  assert.ok(remaining);
  assert.deepEqual(remaining.patch, { content: 'Second edit', title: 'New title' });
  const next = acknowledgeDraft(remaining, { content: 'Second edit' }, { ...block, content: 'Second edit' });
  assert.deepEqual(next?.patch, { title: 'New title' });
});

test('an older save acknowledgement reveals the latest remote snapshot instead of stale editor text', () => {
  const draft = editDraft(block, undefined, 'content', 'Submitted prose');
  const newest: Block = { ...block, content: 'Newer remote prose', lean: 'Newer remote source' };
  const remaining = acknowledgeDraft(draft, draft.patch, newest);
  assert.equal(remaining, undefined);
  assert.deepEqual(draftValues(newest, remaining), { title: block.title, content: newest.content, lean: newest.lean, python: '' });
});

test('removed local work becomes a recoverable record without blocking active-block saves', () => {
  const removed = editDraft(block, undefined, 'content', 'Keep this unsaved text');
  const other: Block = { ...block, id: 'other', kind: 'example' };
  const active = editDraft(other, undefined, 'lean', 'Keep this pending source');
  const result = reconcileDrafts(new Map([[block.id, removed], [other.id, active]]), [other]);
  assert.deepEqual([...result.active.keys()], ['other']);
  assert.deepEqual(result.recovered.get('claim'), { id: 'claim', kind: 'theorem', title: block.title, content: 'Keep this unsaved text', lean: block.lean, python: '' });
  assert.equal(reconcileDrafts(new Map([['claim', removed]]), [], new Set(['claim'])).recovered.size, 0, 'Explicitly discarded work is not recovered.');
});

test('formal edits remain stale after failures and become current only after acknowledgement', () => {
  for (const field of ['content', 'lean'] as const) {
    const draft = editDraft(block, undefined, field, 'Unsubmitted formal change');
    assert.equal(hasFormalEdits(new Map([[block.id, draft]])), true);
    assert.equal(acknowledgeDraft(draft, draft.patch, { ...block, [field]: 'Unsubmitted formal change' }), undefined);
  }
  const titleOnly = editDraft(block, undefined, 'title', 'A label');
  assert.equal(hasFormalEdits(new Map([[block.id, titleOnly]])), false);
  const note = { ...block, kind: 'text' as const, lean: '' };
  assert.equal(hasFormalEdits(new Map([[note.id, editDraft(note, undefined, 'content' satisfies DraftField, 'A note')]])), false);
});

test('Python drafts survive deletion, concurrent saves, and recovery independently of Lean', () => {
  const python: Block = { ...block, kind: 'python', lean: '', python: 'value = 1' };
  const submitted = editDraft(python, undefined, 'python', 'value = 2');
  const newer = editDraft(python, submitted, 'python', 'value = 3');
  const remaining = acknowledgeDraft(newer, submitted.patch, { ...python, python: 'value = 2' });
  assert.equal(remaining?.patch.python, 'value = 3');
  assert.equal(hasFormalEdits(new Map([[python.id, newer]])), false);
  const recovered = reconcileDrafts(new Map([[python.id, newer]]), []).recovered.get(python.id);
  assert.equal(recovered?.python, 'value = 3');
  assert.equal(recovered?.kind, 'python');
});

test('a same-field remote edit stays a conflict while typing and reconciling newer local changes', () => {
  const first = editDraft(block, undefined, 'content', 'My first edit');
  assert.deepEqual(draftExpected(first), { content: block.content });
  const remote = { ...block, content: 'Agent edit', lean: 'Updated remote source' };
  const reconciled = reconcileDrafts(new Map([[block.id, first]]), [remote]).active.get(block.id)!;
  const newer = editDraft(remote, reconciled, 'content', 'My second edit');
  assert.deepEqual(draftExpected(newer), { content: block.content });
  assert.deepEqual(draftConflicts(remote, newer), ['content']);
  assert.equal(draftValues(remote, newer).lean, remote.lean);
  assert.deepEqual(draftConflicts({ ...remote, content: newer.patch.content! }, newer), []);
  const rebased = rebaseDraft(remote, newer);
  assert.deepEqual(draftExpected(rebased), { content: remote.content });
  assert.deepEqual(draftConflicts(remote, rebased), []);
  assert.equal(rebased.patch.content, newer.patch.content);
});

test('an acknowledged save advances only its own newer dirty field baseline', () => {
  const first = editDraft(block, undefined, 'content', 'Submitted edit');
  const newer = editDraft(block, first, 'content', 'Newer typing');
  const alsoLean = editDraft(block, newer, 'lean', 'My source');
  const current = { ...block, content: 'Submitted edit' };
  const remaining = acknowledgeDraft(alsoLean, first.patch, current)!;
  assert.deepEqual(draftExpected(remaining), { content: 'Submitted edit', lean: block.lean });
  assert.deepEqual(draftConflicts(current, remaining), []);
  const remoteAfterSave = { ...current, content: 'New remote edit after my save' };
  const afterRemote = acknowledgeDraft(alsoLean, first.patch, remoteAfterSave)!;
  assert.deepEqual(draftConflicts(remoteAfterSave, afterRemote), ['content']);
  assert.equal(afterRemote.base?.content, 'Submitted edit');
});

test('legacy drafts without a baseline require review before replacing different server content', () => {
  const legacy = { kind: block.kind, values: { title: block.title, content: 'Recovered local edit', lean: block.lean, python: '' }, patch: { content: 'Recovered local edit' } };
  assert.deepEqual(draftConflicts(block, legacy), ['content']);
  const continuing = editDraft(block, legacy, 'content', 'Continuing recovered work');
  assert.equal(draftExpected(continuing).content, 'Recovered local edit');
  assert.deepEqual(draftConflicts(block, continuing), ['content']);
  const reviewed = rebaseDraft(block, continuing);
  assert.deepEqual(draftConflicts(block, reviewed), []);
  assert.equal(draftExpected(reviewed).content, block.content);
});
