import { bindFormalization } from './formalization.ts';

export type Actor = 'user' | 'cli' | 'system';
export type BlockKind = 'text' | 'definition' | 'theorem' | 'example' | 'python';
export interface Formalization { sourceHash: string; mathHash: string; contextHash: string }
export interface Block { id: string; kind: BlockKind; title: string; content: string; lean: string; python?: string; version?: number; formalization?: Formalization }
export interface WorkspaceEvent { id: string; revision: number; at: string; actor: Actor; message: string }
export interface Workspace { revision: number; title: string; blocks: Block[]; events: WorkspaceEvent[]; proposals?: Proposal[] }
export type BlockPatch = Partial<Pick<Block, 'kind' | 'title' | 'content' | 'lean' | 'python'>>;
export interface Proposal { id: string; blockId: string; base: Block; contextHash: string; patch: BlockPatch; explanation: string; actor: Actor; status: 'pending' | 'accepted' | 'rejected'; createdAt: string; resolvedAt?: string }
type ActionBody =
  | { type: 'add'; kind: BlockKind; title?: string; content?: string; lean?: string; python?: string; linkLean?: boolean }
  | { type: 'update'; id: string; patch: BlockPatch; expected?: BlockPatch }
  | { type: 'propose'; id: string; base: Block; patch: BlockPatch; explanation: string }
  | { type: 'accept'; id: string; patch?: BlockPatch }
  | { type: 'reject'; id: string }
  | { type: 'remove'; id: string }
  | { type: 'move'; id: string; beforeId: string | null }
  | { type: 'title'; text: string }
  | { type: 'reset' };
export type SingleAction = ActionBody & { actor?: Actor };
export type Action = (ActionBody | { type: 'batch'; actions: SingleAction[] }) & { actor?: Actor; ifRevision?: number; expectedRevision?: number };

export class ConflictError extends Error {
  constructor(message: string) { super(message); this.name = 'ConflictError'; }
}
export class RevisionConflict extends ConflictError {
  expectedRevision: number;
  currentRevision: number;

  constructor(expectedRevision: number, currentRevision: number) {
    super(`Workspace revision changed: expected ${expectedRevision}, current ${currentRevision}. Read the current workspace before editing again.`);
    this.name = 'RevisionConflict';
    this.expectedRevision = expectedRevision;
    this.currentRevision = currentRevision;
  }
}
const BLOCK_KINDS: readonly BlockKind[] = ['text', 'definition', 'theorem', 'example', 'python'];

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${label} must be an object.`);
  return value as Record<string, unknown>;
}
function text(value: unknown, label: string, maximum: number, empty = false): string {
  if (typeof value !== 'string' || value.length > maximum || (!empty && !value.trim())) throw new Error(`${label} must be ${empty ? 'a' : 'a nonempty'} string of at most ${maximum} characters.`);
  return value;
}
function natural(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error(`${label} must be a nonnegative safe integer.`);
  return value;
}
function choice<const T extends string>(value: unknown, options: readonly T[], label: string): T {
  for (const option of options) if (value === option) return option;
  throw new Error(`${label} must be ${options.join(' or ')}.`);
}
function identifier(value: unknown, label: string): string {
  const result = text(value, label, 80);
  if (!/^[a-z][a-z0-9-]*$/.test(result)) throw new Error(`${label} must start with a lowercase letter and contain only lowercase letters, digits, or hyphens.`);
  return result;
}
function keys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const extra = Object.keys(value).find((key) => !allowed.includes(key));
  if (extra) throw new Error(`Unknown ${label} field: ${extra}.`);
}
function parseBlock(value: unknown): Block {
  const block = record(value, 'Block');
  keys(block, ['id', 'kind', 'title', 'content', 'lean', 'python', 'version', 'formalization'], 'block');
  const result: Block = { id: identifier(block.id, 'Block id'), kind: choice(block.kind, BLOCK_KINDS, 'Block kind'), title: text(block.title, 'Block title', 160, true), content: text(block.content, 'Block content', 40_000, true), lean: text(block.lean, 'Lean source', 40_000, true), python: block.python === undefined ? '' : text(block.python, 'Python source', 40_000, true), version: block.version === undefined ? 0 : natural(block.version, 'Block version') };
  if (block.formalization !== undefined) {
    const binding = record(block.formalization, 'Formalization');
    keys(binding, ['sourceHash', 'mathHash', 'contextHash'], 'formalization');
    const hash = (name: string): string => { const value = text(binding[name], name, 64); if (!/^[a-f0-9]{64}$/.test(value)) throw new Error(`${name} must be a lowercase SHA-256 hash.`); return value; };
    result.formalization = { sourceHash: hash('sourceHash'), mathHash: hash('mathHash'), contextHash: hash('contextHash') };
  }
  return result;
}
function timestamp(value: unknown, label: string): string {
  const at = text(value, label, 40);
  if (!Number.isFinite(Date.parse(at))) throw new Error(`${label} must be an ISO timestamp.`);
  return at;
}
export function parseProposal(value: unknown): Proposal {
  const proposal = record(value, 'Proposal');
  keys(proposal, ['id', 'blockId', 'base', 'contextHash', 'patch', 'explanation', 'actor', 'status', 'createdAt', 'resolvedAt'], 'proposal');
  const result: Proposal = { id: identifier(proposal.id, 'Proposal id'), blockId: identifier(proposal.blockId, 'Proposal block id'), base: parseBlock(proposal.base), contextHash: text(proposal.contextHash, 'Proposal context hash', 64), patch: parsePatch(proposal.patch), explanation: text(proposal.explanation, 'Proposal explanation', 4000), actor: choice(proposal.actor, ['user', 'cli', 'system'], 'Proposal actor'), status: choice(proposal.status, ['pending', 'accepted', 'rejected'], 'Proposal status'), createdAt: timestamp(proposal.createdAt, 'Proposal creation time') };
  if (!/^[a-f0-9]{64}$/.test(result.contextHash)) throw new Error('Proposal context hash must be a lowercase SHA-256 hash.');
  if (result.base.id !== result.blockId) throw new Error('Proposal base must belong to its target block.');
  if (proposal.resolvedAt !== undefined) result.resolvedAt = timestamp(proposal.resolvedAt, 'Proposal resolution time');
  if ((result.status === 'pending') === (result.resolvedAt !== undefined)) throw new Error('Only resolved proposals must have a resolution time.');
  return result;
}
export function parseWorkspace(value: unknown): Workspace {
  const input = record(value, 'Workspace');
  keys(input, ['revision', 'title', 'blocks', 'events', 'proposals'], 'workspace');
  if (!Array.isArray(input.blocks) || input.blocks.length > 128) throw new Error('Blocks must be an array of at most 128 entries.');
  const blocks = input.blocks.map(parseBlock);
  if (new Set(blocks.map((block) => block.id)).size !== blocks.length) throw new Error('Duplicate block ids.');
  if (!Array.isArray(input.events) || input.events.length > 100) throw new Error('Events must be an array of at most 100 entries.');
  const events = input.events.map((value: unknown): WorkspaceEvent => {
    const event = record(value, 'Event');
    keys(event, ['id', 'revision', 'at', 'actor', 'message'], 'event');
    const at = text(event.at, 'Event time', 40);
    if (!Number.isFinite(Date.parse(at))) throw new Error('Event time must be an ISO timestamp.');
    return { id: text(event.id, 'Event id', 80), revision: natural(event.revision, 'Event revision'), at, actor: choice(event.actor, ['user', 'cli', 'system'], 'Event actor'), message: text(event.message, 'Event message', 500) };
  });
  if (input.proposals !== undefined && (!Array.isArray(input.proposals) || input.proposals.length > 128)) throw new Error('Proposals must be an array of at most 128 entries.');
  const proposals = ((input.proposals as unknown[] | undefined) ?? []).map(parseProposal);
  if (new Set(proposals.map(proposal => proposal.id)).size !== proposals.length) throw new Error('Duplicate proposal ids.');
  return { revision: natural(input.revision, 'Revision'), title: text(input.title, 'Title', 160), blocks, events, proposals };
}
function parsePatch(value: unknown): BlockPatch {
  const patch = record(value, 'Patch');
  keys(patch, ['kind', 'title', 'content', 'lean', 'python'], 'patch');
  if (!Object.keys(patch).length) throw new Error('Patch must contain at least one field.');
  const result: BlockPatch = {};
  if ('kind' in patch) result.kind = choice(patch.kind, BLOCK_KINDS, 'Kind');
  if ('title' in patch) result.title = text(patch.title, 'Title', 160, true);
  if ('content' in patch) result.content = text(patch.content, 'Content', 40_000, true);
  if ('lean' in patch) result.lean = text(patch.lean, 'Lean source', 40_000, true);
  if ('python' in patch) result.python = text(patch.python, 'Python source', 40_000, true);
  return result;
}
export function parseAction(value: unknown): Action {
  const input = record(value, 'Action');
  const actor = input.actor === undefined ? 'user' : choice(input.actor, ['user', 'cli', 'system'], 'Actor');
  const metadata: { actor: Actor; ifRevision?: number; expectedRevision?: number } = { actor };
  if ('ifRevision' in input) metadata.ifRevision = natural(input.ifRevision, 'Expected revision');
  if ('expectedRevision' in input) metadata.expectedRevision = natural(input.expectedRevision, 'Expected revision');
  if (metadata.ifRevision !== undefined && metadata.expectedRevision !== undefined && metadata.ifRevision !== metadata.expectedRevision) throw new Error('Revision guards must agree.');
  const allowed = (fields: string[]): void => keys(input, ['type', 'actor', 'ifRevision', 'expectedRevision', ...fields], 'action');
  switch (input.type) {
    case 'add': {
      allowed(['kind', 'title', 'content', 'lean', 'python', 'linkLean']);
      const result: Extract<Action, { type: 'add' }> = { type: 'add', kind: choice(input.kind, BLOCK_KINDS, 'Kind'), ...metadata };
      if ('title' in input) result.title = text(input.title, 'Title', 160, true);
      if ('content' in input) result.content = text(input.content, 'Content', 40_000, true);
      if ('lean' in input) result.lean = text(input.lean, 'Lean source', 40_000, true);
      if ('python' in input) result.python = text(input.python, 'Python source', 40_000, true);
      if ('linkLean' in input) {
        if (typeof input.linkLean !== 'boolean') throw new Error('linkLean must be a boolean.');
        result.linkLean = input.linkLean;
      }
      return result;
    }
    case 'update': allowed(['id', 'patch', 'expected']); return { type: 'update', id: identifier(input.id, 'Block id'), patch: parsePatch(input.patch), ...(input.expected === undefined ? {} : { expected: parsePatch(input.expected) }), ...metadata };
    case 'propose': allowed(['id', 'base', 'patch', 'explanation']); return { type: 'propose', id: identifier(input.id, 'Block id'), base: parseBlock(input.base), patch: parsePatch(input.patch), explanation: text(input.explanation, 'Proposal explanation', 4000), ...metadata };
    case 'accept': allowed(['id', 'patch']); return { type: 'accept', id: identifier(input.id, 'Proposal id'), ...(input.patch === undefined ? {} : { patch: parsePatch(input.patch) }), ...metadata };
    case 'reject': allowed(['id']); return { type: 'reject', id: identifier(input.id, 'Proposal id'), ...metadata };
    case 'remove': allowed(['id']); return { type: 'remove', id: identifier(input.id, 'Block id'), ...metadata };
    case 'move': allowed(['id', 'beforeId']); return { type: 'move', id: identifier(input.id, 'Block id'), beforeId: input.beforeId === null ? null : identifier(input.beforeId, 'Before id'), ...metadata };
    case 'title': allowed(['text']); return { type: 'title', text: text(input.text, 'Title', 160), ...metadata };
    case 'reset': allowed([]); return { type: 'reset', ...metadata };
    case 'batch': {
      allowed(['actions']);
      if (!Array.isArray(input.actions) || input.actions.length < 1 || input.actions.length > 128) throw new Error('Batch actions must be an array of 1 to 128 entries.');
      const actions = input.actions.map((value: unknown): SingleAction => {
        const child = record(value, 'Batch action');
        if (child.type === 'batch') throw new Error('Nested batches are not supported.');
        if ('ifRevision' in child || 'expectedRevision' in child) throw new Error('Set ifRevision on the batch, not its individual actions.');
        const action = parseAction(child);
        if (action.type === 'batch') throw new Error('Nested batches are not supported.');
        return action;
      });
      return { type: 'batch', actions, ...metadata };
    }
    default: throw new Error('Unknown action type.');
  }
}
export function parseCheckRequest(value: unknown): { ifRevision?: number } {
  const input = record(value, 'Check request');
  keys(input, ['ifRevision'], 'check request');
  return 'ifRevision' in input ? { ifRevision: natural(input.ifRevision, 'Expected revision') } : {};
}
export function initialWorkspace(): Workspace {
  return { revision: 0, title: 'Untitled', blocks: [], proposals: [], events: [{ id: 'event-0', revision: 0, at: new Date().toISOString(), actor: 'system', message: 'Workspace ready.' }] };
}
export function sameBlock(left: Block, right: Block): boolean { return JSON.stringify(parseBlock(left)) === JSON.stringify(parseBlock(right)); }
export function applyAction(workspace: Workspace, rawAction: Action, actor?: Actor): Workspace {
  const action = parseAction(rawAction);
  const expectedRevision = action.expectedRevision ?? action.ifRevision;
  if (expectedRevision !== undefined && expectedRevision !== workspace.revision) throw new RevisionConflict(expectedRevision, workspace.revision);
  if (action.type === 'batch') {
    let candidate = workspace;
    for (const child of action.actions) candidate = applyAction(candidate, child, actor ?? action.actor);
    return candidate;
  }
  let next: Workspace = { ...workspace, blocks: workspace.blocks.map((block) => ({ ...block })), events: [...workspace.events], proposals: (workspace.proposals ?? []).map(proposal => ({ ...proposal })) };
  let message: string;
  const get = (id: string): Block => {
    const block = next.blocks.find((candidate) => candidate.id === id);
    if (!block) throw new Error(`Unknown block: ${id}.`);
    return block;
  };
  const update = (block: Block, patch: BlockPatch): void => {
    Object.assign(block, patch);
    block.version = workspace.revision + 1;
    if ('lean' in patch) {
      if (block.lean.trim()) block.formalization = bindFormalization(block, next.blocks.slice(0, next.blocks.indexOf(block)));
      else delete block.formalization;
    }
  };
  switch (action.type) {
    case 'add': {
      if (next.blocks.length >= 128) throw new Error('Maximum of 128 blocks reached.');
      const stem = (action.title ?? action.kind).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
      const base = /^[a-z]/.test(stem) ? stem : `${action.kind}-${stem || 'new'}`;
      let id = base;
      let suffix = 2;
      while (next.blocks.some((block) => block.id === id)) id = `${base}-${suffix++}`;
      const block: Block = { id, kind: action.kind, title: action.title ?? '', content: action.content ?? '', lean: action.lean ?? '', python: action.python ?? '', version: workspace.revision + 1 };
      if (block.lean.trim() && action.linkLean !== false) block.formalization = bindFormalization(block, next.blocks);
      next.blocks.push(block);
      message = `Added ${block.title || block.kind}.`;
      break;
    }
    case 'update': {
      if (action.expected && !next.blocks.some(block => block.id === action.id)) throw new ConflictError('The block was removed after your read. Your edit was not applied; read the current workspace before retrying.');
      const block = get(action.id);
      for (const field of ['kind', 'title', 'content', 'lean', 'python'] as const) if (action.expected && field in action.expected && action.expected[field] !== (block[field] ?? '')) throw new ConflictError(`${block.title || block.id} changed in ${field}. Your edit was not applied; read the current block before retrying.`);
      update(block, action.patch); message = `Updated ${block.title || block.kind}.`; break;
    }
    case 'propose': {
      if (!next.blocks.some(block => block.id === action.id)) throw new ConflictError('The proposal target was removed. Read the current workspace before suggesting another edit.');
      const block = get(action.id);
      if (!sameBlock(block, action.base)) throw new ConflictError('The proposal target changed. Read the current block and revise your suggestion.');
      const proposals = next.proposals ?? [];
      while (proposals.length >= 128) {
        const resolved = proposals.findIndex(proposal => proposal.status !== 'pending');
        if (resolved < 0) throw new Error('Maximum of 128 pending proposals reached. Review existing proposals before adding another.');
        proposals.splice(resolved, 1);
      }
      const id = `proposal-${workspace.revision + 1}`;
      proposals.push({ id, blockId: block.id, base: parseBlock(block), contextHash: bindFormalization(block, next.blocks.slice(0, next.blocks.indexOf(block))).contextHash, patch: { ...action.patch }, explanation: action.explanation, actor: actor ?? action.actor ?? 'user', status: 'pending', createdAt: new Date().toISOString() });
      next.proposals = proposals;
      message = `Proposed ${id} for ${block.title || block.kind}.`; break;
    }
    case 'accept': case 'reject': {
      const proposal = next.proposals?.find(candidate => candidate.id === action.id);
      if (!proposal) throw new Error(`Unknown proposal: ${action.id}.`);
      if (proposal.status !== 'pending') throw new ConflictError(`Proposal ${proposal.id} was already ${proposal.status}. Read its current status.`);
      if (action.type === 'accept') {
        const block = next.blocks.find(candidate => candidate.id === proposal.blockId);
        if (!block || !sameBlock(block, proposal.base)) throw new ConflictError('The proposal target changed. Keep the current mathematics and ask for a revised proposal.');
        const patch = { ...proposal.patch, ...action.patch };
        if ('lean' in patch && bindFormalization(block, next.blocks.slice(0, next.blocks.indexOf(block))).contextHash !== proposal.contextHash) throw new ConflictError('The mathematical context changed after this Lean proposal. Review that context and request a revised proposal.');
        // Editing a suggested statement must not silently claim that the agent's
        // unchanged Lean expresses that new statement. Preserve its original link.
        const proposedBinding = proposal.patch.lean?.trim() && patch.lean === proposal.patch.lean
          ? bindFormalization({ ...proposal.base, ...proposal.patch }, next.blocks.slice(0, next.blocks.indexOf(block))) : undefined;
        update(block, patch);
        if (proposedBinding) block.formalization = proposedBinding;
        proposal.patch = patch;
      }
      proposal.status = action.type === 'accept' ? 'accepted' : 'rejected';
      proposal.resolvedAt = new Date().toISOString();
      message = `${action.type === 'accept' ? 'Accepted' : 'Rejected'} ${proposal.id}.`; break;
    }
    case 'remove': { const block = get(action.id); next.blocks = next.blocks.filter((candidate) => candidate.id !== block.id); message = `Removed ${block.title || block.kind}.`; break; }
    case 'move': {
      const block = get(action.id);
      if (action.beforeId === action.id) throw new Error('A block cannot be moved before itself.');
      if (action.beforeId !== null) get(action.beforeId);
      next.blocks = next.blocks.filter((candidate) => candidate.id !== block.id);
      const index = action.beforeId === null ? next.blocks.length : next.blocks.findIndex((candidate) => candidate.id === action.beforeId);
      next.blocks.splice(index, 0, block);
      message = `Moved ${block.title || block.kind}.`;
      break;
    }
    case 'title': next.title = action.text; message = 'Renamed the workspace.'; break;
    case 'reset': next = initialWorkspace(); message = 'Cleared the workspace.'; break;
  }
  next.revision = workspace.revision + 1;
  next.events = [...workspace.events, { id: `event-${next.revision}`, revision: next.revision, at: new Date().toISOString(), actor: actor ?? action.actor ?? 'user', message }].slice(-100);
  return parseWorkspace(next);
}
