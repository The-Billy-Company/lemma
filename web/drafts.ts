import type { Block } from '../src/model.ts';

export type DraftValues = Pick<Block, 'title' | 'content' | 'lean'> & { python: string };
export type DraftField = keyof DraftValues;
export type DraftPatch = Partial<DraftValues>;
export interface Draft { kind: Block['kind']; values: DraftValues; patch: DraftPatch; base?: DraftPatch }
export interface RecoveredDraft extends DraftValues { id: string; kind: Block['kind'] }
const fields: readonly DraftField[] = ['title', 'content', 'lean', 'python'];

export function draftValues(block: Block, draft?: Draft): DraftValues {
  return { title: block.title, content: block.content, lean: block.lean, python: block.python ?? '', ...draft?.patch };
}

export function editDraft(block: Block, previous: Draft | undefined, field: DraftField, value: string): Draft {
  const patch = { ...previous?.patch, [field]: value };
  const base = { ...previous?.base };
  if (!(field in base)) base[field] = previous && field in previous.patch ? previous.values[field] : draftValues(block)[field];
  return { kind: block.kind, values: { ...draftValues(block, previous), [field]: value }, patch, base };
}

/** The values an update must still find before replacing any dirty field. */
export function draftExpected(draft: Draft): DraftPatch {
  const expected: DraftPatch = {};
  for (const field of fields) if (field in draft.patch) expected[field] = draft.base?.[field] ?? draft.values[field];
  return expected;
}

export function draftConflicts(block: Block, draft: Draft): DraftField[] {
  const current = draftValues(block), expected = draftExpected(draft);
  return fields.filter(field => field in draft.patch && current[field] !== expected[field] && current[field] !== draft.patch[field]);
}

/** An explicit "keep my changes" choice, after showing competing server edits. */
export function rebaseDraft(block: Block, draft: Draft): Draft {
  const current = draftValues(block), base: DraftPatch = {};
  for (const field of fields) if (field in draft.patch) base[field] = current[field];
  return { ...draft, kind: block.kind, values: draftValues(block, draft), base };
}

export function acknowledgeDraft(draft: Draft, submitted: DraftPatch, current: Block): Draft | undefined {
  const patch = { ...draft.patch };
  const base = { ...draft.base };
  for (const field of fields) if (field in submitted) {
    if (patch[field] === submitted[field]) { delete patch[field]; delete base[field]; }
    else if (field in patch) base[field] = submitted[field];
  }
  return Object.keys(patch).length ? { kind: current.kind, values: draftValues(current, { ...draft, patch }), patch, base } : undefined;
}

export function reconcileDrafts(drafts: ReadonlyMap<string, Draft>, blocks: readonly Block[], discarded: ReadonlySet<string> = new Set()): { active: Map<string, Draft>; recovered: Map<string, RecoveredDraft> } {
  const byId = new Map(blocks.map(block => [block.id, block]));
  const active = new Map<string, Draft>();
  const recovered = new Map<string, RecoveredDraft>();
  for (const [id, draft] of drafts) {
    const block = byId.get(id);
    if (block) active.set(id, { ...draft, kind: block.kind, values: draftValues(block, draft) });
    else if (!discarded.has(id)) recovered.set(id, { id, kind: draft.kind, ...draft.values });
  }
  return { active, recovered };
}

export function hasFormalEdits(drafts: ReadonlyMap<string, Draft>): boolean {
  for (const draft of drafts.values()) {
    if ('lean' in draft.patch) return true;
    if ('content' in draft.patch && (draft.kind === 'theorem' || draft.kind === 'example' || draft.values.lean.trim())) return true;
  }
  return false;
}
