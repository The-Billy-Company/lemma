import assert from 'node:assert/strict';
import test from 'node:test';
import type { Block } from './model.ts';
import { acknowledgeDraft, draftValues, editDraft, hasFormalEdits, reconcileDrafts, type DraftField } from '../web/drafts.ts';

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
