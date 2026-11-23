import { parseAction, type Block, type BlockPatch } from '../src/model.ts';
import type { Draft, DraftField, DraftPatch, DraftValues, RecoveredDraft } from './drafts.ts';

export interface TitleDraft { value: string; base: string }
export interface LocalDraftState {
  drafts: Map<string, Draft>;
  recoveries: Map<string, RecoveredDraft>;
  proposalPatches: Map<string, BlockPatch>;
  title?: TitleDraft;
}
export interface LocalDraftInput {
  drafts: ReadonlyMap<string, Draft>;
  recoveries: ReadonlyMap<string, RecoveredDraft>;
  proposalPatches?: ReadonlyMap<string, BlockPatch>;
  title?: TitleDraft;
}

const fields: readonly DraftField[] = ['title', 'content', 'lean', 'python'];
const kinds: readonly Block['kind'][] = ['text', 'definition', 'theorem', 'example', 'python'];
const maximumLength = 16 * 1024 * 1024;

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${label} must be an object.`);
  return value as Record<string, unknown>;
}
function keys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const extra = Object.keys(value).find(key => !allowed.includes(key));
  if (extra) throw new Error(`Unknown ${label} field: ${extra}.`);
}
function text(value: unknown, label: string, maximum: number): string {
  if (typeof value !== 'string' || value.length > maximum) throw new Error(`${label} must be a string of at most ${maximum} characters.`);
  return value;
}
function identifier(value: unknown): string {
  const id = text(value, 'Draft id', 80);
  if (!/^[a-z][a-z0-9-]*$/.test(id)) throw new Error('Draft id is invalid.');
  return id;
}
function kind(value: unknown): Block['kind'] {
  for (const candidate of kinds) if (value === candidate) return candidate;
  throw new Error('Draft kind is invalid.');
}
function fieldValue(value: unknown, field: DraftField): string { return text(value, `Draft ${field}`, field === 'title' ? 160 : 40_000); }
function values(value: unknown): DraftValues {
  const input = record(value, 'Draft values');
  keys(input, fields, 'draft values');
  return { title: fieldValue(input.title, 'title'), content: fieldValue(input.content, 'content'), lean: fieldValue(input.lean, 'lean'), python: input.python === undefined ? '' : fieldValue(input.python, 'python') };
}
function patch(value: unknown, label: string, empty = false): DraftPatch {
  const input = record(value, label);
  keys(input, fields, label);
  if (!empty && !Object.keys(input).length) throw new Error(`${label} must contain a changed field.`);
  const result: DraftPatch = {};
  for (const field of fields) if (field in input) result[field] = fieldValue(input[field], field);
  return result;
}
function draft(value: unknown): Draft {
  const input = record(value, 'Draft');
  keys(input, ['kind', 'values', 'patch', 'base'], 'draft');
  const result: Draft = { kind: kind(input.kind), values: values(input.values), patch: patch(input.patch, 'Draft patch') };
  if (input.base !== undefined) result.base = patch(input.base, 'Draft baseline', true);
  for (const field of fields) {
    if (field in result.patch && result.values[field] !== result.patch[field]) throw new Error('Draft values do not match their pending changes.');
    if (result.base && field in result.base && !(field in result.patch)) throw new Error('A draft baseline must belong to a changed field.');
  }
  return result;
}
function recovery(value: unknown): RecoveredDraft {
  const input = record(value, 'Recovered draft');
  keys(input, ['id', 'kind', ...fields], 'recovered draft');
  const { id, kind: blockKind, ...content } = input;
  return { id: identifier(id), kind: kind(blockKind), ...values(content) };
}
function entries<T>(value: unknown, label: string, parse: (value: unknown, id: string) => T): Map<string, T> {
  if (!Array.isArray(value) || value.length > 128) throw new Error(`${label} must contain at most 128 entries.`);
  const result = new Map<string, T>();
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 2) throw new Error(`${label} contains an invalid entry.`);
    const id = identifier(entry[0]);
    if (result.has(id)) throw new Error(`${label} contains a duplicate id.`);
    result.set(id, parse(entry[1], id));
  }
  return result;
}

/** No storage side effects: callers can retain corrupt data for recovery. */
export function parseLocalDrafts(value: string | null): LocalDraftState {
  if (value === null) return { drafts: new Map(), recoveries: new Map(), proposalPatches: new Map() };
  if (value.length > maximumLength) throw new Error('Stored drafts exceed the recovery size limit.');
  const input = record(JSON.parse(value) as unknown, 'Stored drafts');
  keys(input, ['version', 'drafts', 'recoveries', 'proposalPatches', 'title'], 'stored drafts');
  if (input.version !== 1) throw new Error('Stored drafts use an unsupported version.');
  const proposalPatches = entries(input.proposalPatches === undefined ? [] : input.proposalPatches, 'Proposal drafts', (value, id): BlockPatch => {
    const action = parseAction({ type: 'update', id, patch: value });
    if (action.type !== 'update') throw new Error('Invalid proposal draft.');
    return action.patch;
  });
  const result: LocalDraftState = { drafts: entries(input.drafts, 'Drafts', draft), recoveries: entries(input.recoveries, 'Recovered drafts', recovery), proposalPatches };
  for (const [id, recovered] of result.recoveries) if (id !== recovered.id) throw new Error('Recovered draft id does not match its storage key.');
  if (input.title !== undefined) {
    const title = record(input.title, 'Title draft');
    keys(title, ['value', 'base'], 'title draft');
    result.title = { value: text(title.value, 'Title draft', 160), base: text(title.base, 'Title baseline', 160) };
  }
  return result;
}

export function serializeLocalDrafts(value: LocalDraftInput): string {
  if (value.drafts.size > 128 || value.recoveries.size > 128 || (value.proposalPatches?.size ?? 0) > 128) throw new Error('There are too many drafts for local recovery.');
  const serialized = JSON.stringify({ version: 1, drafts: [...value.drafts], recoveries: [...value.recoveries], ...(value.proposalPatches === undefined ? {} : { proposalPatches: [...value.proposalPatches] }), ...(value.title === undefined ? {} : { title: value.title }) });
  if (serialized.length > maximumLength) throw new Error('Drafts exceed the local recovery size limit.');
  return serialized;
}
