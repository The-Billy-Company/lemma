import type { Block } from '../src/model.ts';

export type DraftValues = Pick<Block, 'title' | 'content' | 'lean'> & { python: string };
export type DraftField = keyof DraftValues;
export type DraftPatch = Partial<DraftValues>;
export interface Draft { kind: Block['kind']; values: DraftValues; patch: DraftPatch }
export interface RecoveredDraft extends DraftValues { id: string; kind: Block['kind'] }
const fields: readonly DraftField[] = ['title', 'content', 'lean', 'python'];

export function draftValues(block: Block, draft?: Draft): DraftValues {
  return { title: block.title, content: block.content, lean: block.lean, python: block.python ?? '', ...draft?.patch };
}

export function editDraft(block: Block, previous: Draft | undefined, field: DraftField, value: string): Draft {
  const patch = { ...previous?.patch, [field]: value };
  return { kind: block.kind, values: { ...draftValues(block, previous), [field]: value }, patch };
}

export function acknowledgeDraft(draft: Draft, submitted: DraftPatch, current: Block): Draft | undefined {
  const patch = { ...draft.patch };
  for (const field of fields) if (field in submitted && patch[field] === submitted[field]) delete patch[field];
  return Object.keys(patch).length ? { kind: current.kind, values: draftValues(current, { ...draft, patch }), patch } : undefined;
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
