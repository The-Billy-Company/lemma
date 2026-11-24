import { parseWorkspace, sameBlock, type Workspace, type Block, type Action, type BlockPatch, type Proposal } from '../src/model.ts';
import { formalizationContexts } from '../src/formalization.ts';
import { acknowledgeDraft, draftValues, editDraft, draftExpected, draftConflicts, rebaseDraft, hasFormalEdits, reconcileDrafts, type Draft, type DraftField, type RecoveredDraft } from './drafts.ts';
import { NotebookEditor } from './editor.ts';
import { createProjectDocument, prepareProjectDocument } from './pdf.ts';
import { parseLocalDrafts, serializeLocalDrafts } from './local-drafts.ts';
import { parseJupyterState, parseJupyterEnvironment, type JupyterState, type JupyterRun, type JupyterOutput } from '../src/jupyter-protocol.ts';
import type { ProjectSummary } from '../src/projects.ts';

interface Proof { status: 'idle' | 'checking' | 'verified' | 'failed' | 'unavailable'; revision: number; diagnostics: string; durationMs: number; version: string | null }
interface Conversion { id: string; status: 'generated' | 'attached' | 'unformalized'; reason: string; correspondence: 'none' | 'generated' | 'unreviewed' | 'current' | 'stale'; correspondenceReason: string }
interface Snapshot { project: ProjectSummary; workspace: Workspace; proof: Proof; leanSource: string; conversions: Conversion[]; jupyter: JupyterState }
// A document belongs to one project for its entire lifetime. Navigation creates
// a new document so late execution responses can never enter another project.
const projectId = new URL(window.location.href).searchParams.get('project');
const pendingActions = new Set<Promise<void>>();
let navigating = false;
let leavingProject = false;
let projectsLoading = false;
let current: Snapshot | undefined;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
const drafts = new Map<string, Draft>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const saving = new Map<string, Promise<boolean>>();
const recoveries = new Map<string, RecoveredDraft>();
const discarding = new Set<string>();
const saveFailures = new Set<string>();
const expanded = new Set<string>();
const notebookEditors = new Map<string, NotebookEditor>();
const conflictPreviews = new Map<string, NotebookEditor>();
const composing = new Set<string>();
const proposalEditors = new Map<string, { editor: NotebookEditor; baseEditor: NotebookEditor; patch: BlockPatch }>();
const proposalPatches = new Map<string, BlockPatch>();
const resolvingProposals = new Set<string>();
let storageKey: string | undefined;
let storageFailure = false;
let titleBase: string | undefined;
const pythonExpanded = new Set<string>();
const pythonCollapsed = new Set<string>();
const outputVersions = new WeakMap<HTMLElement, string>();
let titleDirty = false;
let titleSaving: Promise<boolean> | undefined;
let titleFailed = false;
let activeBlock: string | undefined;
let activeTab: 'notebook' | 'jupyter' | 'lean' = 'notebook';
let checkPending = false;
let pythonPending = false;
let environmentPending = false;
let pdfPending = false;
let pdfTitle: string | undefined;
const visibleBlocks = new Map<string, number>();
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const observer = new IntersectionObserver(entries => {
  for (const entry of entries) {
    const id = (entry.target as HTMLElement).dataset.id;
    if (id) visibleBlocks.set(id, entry.isIntersecting ? entry.intersectionRatio : 0);
  }
  if (activeTab !== 'notebook' || document.activeElement?.closest('.block')) return;
  const nearest = [...visibleBlocks].filter(([, ratio]) => ratio > 0).sort((a, b) => b[1] - a[1])[0];
  if (nearest) setActiveBlock(nearest[0]);
}, { rootMargin: '-12% 0px -25% 0px', threshold: [0, .15, .4, .7, 1] });

function element<T extends HTMLElement>(id: string, constructor: { new (...args: never[]): T }): T {
  const found = document.getElementById(id);
  if (!(found instanceof constructor)) throw new Error(`Missing ${id}.`);
  return found;
}
const button = (id: string): HTMLButtonElement => element(id, HTMLButtonElement);
const text = (id: string, value: string): void => { element(id, HTMLElement).textContent = value; };
const optionalText = (id: string, value: string): void => { const target = document.getElementById(id); if (target) target.textContent = value; };
function saveState(state: 'saved' | 'saving' | 'dirty' | 'error', message?: string): void {
  const messages = { saved: 'Saved on this Mac', saving: 'Saving…', dirty: 'Unsaved changes', error: 'Could not save. Edit again to retry.' };
  text('saved-state', message ?? messages[state]);
  element('saved-state', HTMLElement).dataset.state = state;
  const indicator = document.getElementById('save-indicator'); if (indicator) indicator.dataset.state = state;
}
function updateSaveState(): void {
  persistDrafts();
  if (saveFailures.size || titleFailed) saveState('error');
  else if (saving.size || titleSaving) saveState('saving');
  else if (drafts.size || titleDirty) saveState('dirty');
  else if (recoveries.size) saveState('dirty', 'Removed drafts available to restore');
  else if (proposalPatches.size) saveState('dirty', 'Revised proposals saved in this browser · accept when ready');
  else saveState('saved');
}
function persistDrafts(): void {
  if (!storageKey) return;
  try {
    if (!drafts.size && !recoveries.size && !titleDirty && !proposalPatches.size) localStorage.removeItem(storageKey);
    else localStorage.setItem(storageKey, serializeLocalDrafts({ drafts, recoveries, proposalPatches, ...(titleDirty ? { title: { value: element('project-title', HTMLTextAreaElement).value, base: titleBase ?? current?.workspace.title ?? 'Untitled' } } : {}) }));
    storageFailure = false;
  } catch {
    if (!storageFailure) notify('This browser could not retain unsaved drafts. Keep this window open until changes are saved.', true);
    storageFailure = true;
  }
}
function setActiveBlock(id: string): void {
  activeBlock = id;
  for (const block of document.querySelectorAll<HTMLElement>('#blocks > .block')) block.dataset.active = String(block.dataset.id === id);
  for (const item of document.querySelectorAll<HTMLButtonElement>('.outline-block')) {
    const active = item.dataset.id === id;
    item.classList.toggle('active', active);
    if (active) item.setAttribute('aria-current', 'location'); else item.removeAttribute('aria-current');
  }
}
function spotlight(container: HTMLElement, kind: 'arriving' | 'updated' | 'highlighted'): void {
  container.classList.remove(`is-${kind}`);
  requestAnimationFrame(() => { container.classList.add(`is-${kind}`); setTimeout(() => container.classList.remove(`is-${kind}`), 1800); });
}
function autosize(field: HTMLTextAreaElement): void {
  if (!field.offsetParent) return;
  field.style.height = 'auto';
  field.style.height = `${field.scrollHeight + 2}px`;
}
function sizeEditors(): void { for (const field of document.querySelectorAll<HTMLTextAreaElement>('.project-title,.block-content,.lean-editor,.python-editor')) autosize(field); }
const escape = (value: string): string => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
const kinds: Record<Block['kind'], { name: string; symbol: string; placeholder: string }> = {
  text: { name: 'Note', symbol: '¶', placeholder: 'Write something worth thinking about…' },
  definition: { name: 'Definition', symbol: '≔', placeholder: 'What do we mean, precisely?' },
  theorem: { name: 'Statement', symbol: '⊢', placeholder: 'State the claim you want to investigate…' },
  example: { name: 'Example', symbol: '∈', placeholder: 'Make it concrete…' },
  python: { name: 'Python', symbol: 'Py', placeholder: 'What are we exploring with this calculation?' },
};

function notify(message: string, error = false): void {
  const toast = element('toast', HTMLDivElement);
  toast.textContent = message; toast.className = `toast visible${error ? ' error' : ''}`;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('visible'), 4000);
}
function readProof(value: unknown): Proof {
  if (typeof value !== 'object' || value === null || !('status' in value) || !('revision' in value) || !('diagnostics' in value) || !('durationMs' in value) || !('version' in value)) throw new Error('Invalid proof response.');
  const status = value.status;
  if (status !== 'idle' && status !== 'checking' && status !== 'verified' && status !== 'failed' && status !== 'unavailable') throw new Error('Invalid proof status.');
  if (typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision) || typeof value.diagnostics !== 'string' || typeof value.durationMs !== 'number' || (typeof value.version !== 'string' && value.version !== null)) throw new Error('Invalid proof metadata.');
  return { status, revision: value.revision, diagnostics: value.diagnostics, durationMs: value.durationMs, version: value.version };
}
function readProject(value: unknown): ProjectSummary {
  if (typeof value !== 'object' || value === null || !('id' in value) || typeof value.id !== 'string' || !value.id || !('title' in value) || typeof value.title !== 'string' || !('createdAt' in value) || typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt)) || !('updatedAt' in value) || typeof value.updatedAt !== 'string' || !Number.isFinite(Date.parse(value.updatedAt))) throw new Error('Invalid project response.');
  return { id: value.id, title: value.title, createdAt: value.createdAt, updatedAt: value.updatedAt };
}
function projectPath(path: string): string {
  if (!projectId) throw new Error('Open a project before editing or running its notebook.');
  const url = new URL(path, window.location.origin);
  url.searchParams.set('project', projectId);
  return `${url.pathname}${url.search}`;
}
function receive(value: unknown): void {
  if (typeof value !== 'object' || value === null || !('project' in value) || !('workspace' in value) || !('proof' in value) || !('leanSource' in value) || !('conversions' in value) || typeof value.leanSource !== 'string' || !Array.isArray(value.conversions)) throw new Error('Invalid workspace response.');
  const project = readProject(value.project);
  if (project.id !== projectId) throw new Error('The update belongs to a different project.');
  const workspace = parseWorkspace(value.workspace), proof = readProof(value.proof);
  const conversions = value.conversions.map((item: unknown): Conversion => {
    if (typeof item !== 'object' || item === null || !('id' in item) || !('status' in item) || !('reason' in item) || typeof item.id !== 'string' || typeof item.reason !== 'string' || (item.status !== 'generated' && item.status !== 'attached' && item.status !== 'unformalized')) throw new Error('Invalid conversion response.');
    const correspondence = 'correspondence' in item ? item.correspondence : 'none';
    if (correspondence !== 'none' && correspondence !== 'generated' && correspondence !== 'unreviewed' && correspondence !== 'current' && correspondence !== 'stale') throw new Error('Invalid formal correspondence.');
    return { id: item.id, status: item.status, reason: item.reason, correspondence, correspondenceReason: 'correspondenceReason' in item && typeof item.correspondenceReason === 'string' ? item.correspondenceReason : '' };
  });
  if (proof.revision !== workspace.revision) throw new Error('Proof revision mismatch.');
  if (current && workspace.revision < current.workspace.revision) return;
  const previous = current;
  current = { project, workspace, proof, leanSource: value.leanSource, conversions, jupyter: parseJupyterState('jupyter' in value ? value.jupyter : { status: 'stopped', session: null, diagnostics: '', runningId: null, results: [] }) };
  document.body.dataset.projectOpen = 'true';
  const reconciled = reconcileDrafts(drafts, workspace.blocks, discarding);
  drafts.clear();
  for (const [id, draft] of reconciled.active) drafts.set(id, draft);
  for (const [id, draft] of reconciled.recovered) {
    recoveries.set(id, draft);
    const timer = timers.get(id); if (timer) clearTimeout(timer); timers.delete(id);
    saveFailures.delete(id);
  }
  render(); updateSaveState();
  if (previous && workspace.revision > previous.workspace.revision) {
    for (const block of workspace.blocks) {
      const old = previous.workspace.blocks.find(candidate => candidate.id === block.id);
      const container = blockElement(block.id); if (!container) continue;
      if (!old) spotlight(container, 'arriving');
      else if (!drafts.has(block.id) && !saving.has(block.id) && !container.contains(document.activeElement) && (old.title !== block.title || old.content !== block.content || old.lean !== block.lean || old.python !== block.python)) spotlight(container, 'updated');
    }
  }
}
function requestAction(action: Action): Promise<void> {
  const operation = performAction(action);
  pendingActions.add(operation);
  void operation.finally(() => pendingActions.delete(operation)).catch(() => {});
  return operation;
}
async function performAction(action: Action): Promise<void> {
  try {
    const response = await fetch(projectPath('/api/action'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(action), signal: AbortSignal.timeout(10_000) });
    if (!response.ok) {
      const failure: unknown = await response.json();
      if (response.status === 409) {
        const latest = await fetch(projectPath('/api/state'), { signal: AbortSignal.timeout(10_000) });
        if (latest.ok) receive(await latest.json());
      }
      throw new Error(typeof failure === 'object' && failure !== null && 'error' in failure && typeof failure.error === 'string' ? failure.error : 'Could not save this change.');
    }
    receive(await response.json());
  } catch (error) { notify(error instanceof Error ? error.message : 'Could not reach Lemma.', true); throw error; }
}
function switchTab(tab: 'notebook' | 'jupyter' | 'lean'): void {
  activeTab = tab; document.body.dataset.view = tab;
  const actions = {
    notebook: { label: 'Add a thought', caption: 'One thought leads to another.' },
    jupyter: { label: 'Add Python cell', caption: 'A calculation. A new direction.' },
    lean: { label: 'Add a statement', caption: 'Give a claim a precise shape.' },
  };
  optionalText('add-block-label', actions[tab].label);
  optionalText('action-caption', actions[tab].caption);
  for (const item of document.querySelectorAll<HTMLButtonElement>('[data-tab]')) {
    const active = item.dataset.tab === tab;
    item.classList.toggle('active', active);
    if (item.getAttribute('role') === 'tab') { item.setAttribute('aria-selected', String(active)); item.tabIndex = active ? 0 : -1; }
    else if (active) item.setAttribute('aria-current', 'page'); else item.removeAttribute('aria-current');
  }
  for (const view of document.querySelectorAll<HTMLElement>('.view')) {
    const active = view.id === `${tab}-view`; view.classList.toggle('active', active); view.setAttribute('aria-hidden', String(!active));
  }
  requestAnimationFrame(sizeEditors);
}
function blockElement(id: string): HTMLElement | undefined {
  for (const item of document.querySelectorAll<HTMLElement>('.block')) if (item.dataset.id === id) return item;
  return undefined;
}
async function saveBlock(id: string): Promise<boolean> {
  const timer = timers.get(id); if (timer) clearTimeout(timer); timers.delete(id);
  const pending = saving.get(id);
  if (pending) { const success = await pending; return !drafts.has(id) ? true : success ? saveBlock(id) : false; }
  const draft = drafts.get(id); if (!draft) return true;
  if (composing.has(id)) return false;
  const block = current?.workspace.blocks.find(block => block.id === id);
  if (!block) return false;
  if (draftConflicts(block, draft).length) { saveFailures.add(id); render(); updateSaveState(); return false; }
  const submitted = { ...draft.patch };
  const expected = draftExpected(draft);
  const alreadySaved: Partial<typeof submitted> = {};
  for (const field of Object.keys(submitted) as DraftField[]) if ((block[field] ?? '') === submitted[field]) { alreadySaved[field] = submitted[field]; delete submitted[field]; delete expected[field]; }
  if (!Object.keys(submitted).length) { drafts.delete(id); saveFailures.delete(id); render(); updateSaveState(); return true; }
  const operation = (async (): Promise<boolean> => {
    saveState('saving');
    try {
      await requestAction({ type: 'update', id, patch: submitted, expected, ...('lean' in submitted ? { expectedRevision: current?.workspace.revision } : {}) });
      const latest = drafts.get(id);
      const saved = current?.workspace.blocks.find(block => block.id === id);
      if (latest && saved) {
        const remaining = acknowledgeDraft(latest, { ...alreadySaved, ...submitted }, saved);
        if (remaining) drafts.set(id, remaining); else drafts.delete(id);
      }
      saveFailures.delete(id);
      return true;
    } catch {
      if (!drafts.has(id)) return true;
      saveFailures.add(id); return false;
    }
    finally { saving.delete(id); }
  })();
  saving.set(id, operation);
  const success = await operation;
  render(); updateSaveState();
  return success;
}
async function saveTitle(): Promise<boolean> {
  if (titleSaving) { const success = await titleSaving; return success && titleDirty ? saveTitle() : success; }
  if (!titleDirty) return true;
  const field = element('project-title', HTMLTextAreaElement), original = field.value;
  if (current && titleBase !== undefined && current.workspace.title !== titleBase && current.workspace.title !== original) { titleFailed = true; renderTitleConflict(); updateSaveState(); return false; }
  titleSaving = (async (): Promise<boolean> => {
    saveState('saving');
    try {
      await requestAction({ type: 'title', text: original.trim() || 'Untitled', expectedRevision: current?.workspace.revision });
      if (field.value === original) { titleDirty = false; titleBase = undefined; field.value = current?.workspace.title ?? original; }
      else titleBase = original.trim() || 'Untitled';
      titleFailed = false;
      return true;
    } catch { titleFailed = true; return false; }
  })();
  const success = await titleSaving; titleSaving = undefined;
  render(); updateSaveState();
  return success;
}
async function flushEdits(operation = 'running the workspace'): Promise<void> {
  while (drafts.size || saving.size || titleDirty || titleSaving) {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    const activeSaves = [...saving.values(), ...(titleSaving ? [titleSaving] : [])];
    if ((await Promise.all(activeSaves)).some(success => !success)) throw new Error(`Save your changes before ${operation}.`);
    // Formal attachments and title changes guard the whole revision, so each
    // save must observe the revision produced by the preceding save.
    for (const id of new Set([...drafts.keys(), ...saving.keys()])) {
      if (!await saveBlock(id)) throw new Error(`Save your changes before ${operation}.`);
    }
    if (!await saveTitle()) throw new Error(`Save your changes before ${operation}.`);
  }
}
function changeBlock(id: string, field: DraftField, value: string): void {
  const saved = current?.workspace.blocks.find(block => block.id === id); if (!saved) return;
  const maximum = field === 'title' ? 160 : 40_000;
  if (value.length > maximum) { notify(`This ${field === 'title' ? 'title' : 'field'} is limited to ${maximum.toLocaleString()} characters. Keep additional work in another block.`, true); render(); return; }
  drafts.set(id, editDraft(saved, drafts.get(id), field, value));
  saveFailures.delete(id); render(); updateSaveState();
  const timer = timers.get(id); if (timer) clearTimeout(timer);
  timers.set(id, setTimeout(() => { void saveBlock(id); }, 850));
}
function beginEquation(id: string): () => void {
  const block = current?.workspace.blocks.find(block => block.id === id); if (!block) return () => {};
  const previous = drafts.get(id), dirtyContent = previous?.patch.content !== undefined;
  const original = draftValues(block, previous).content;
  if (!dirtyContent) drafts.set(id, editDraft(block, previous, 'content', original));
  composing.add(id); updateSaveState();
  return () => {
    composing.delete(id);
    const draft = drafts.get(id);
    if (!dirtyContent && draft?.patch.content === original) {
      const patch = { ...draft.patch }, base = { ...draft.base }; delete patch.content; delete base.content;
      if (Object.keys(patch).length) drafts.set(id, { ...draft, patch, base }); else drafts.delete(id);
    }
    render(); updateSaveState();
    if (drafts.has(id)) void saveBlock(id);
  };
}
function pendingFormalBlocks(workspace: Workspace): Set<string> {
  const pending = new Set<string>();
  let priorContextChanged = false;
  for (const block of workspace.blocks) {
    const draft = drafts.get(block.id), patch = draft?.patch;
    const authored = Boolean((draft?.patch.lean ?? block.lean).trim());
    if (patch && ('lean' in patch || ('content' in patch && (authored || block.kind === 'theorem' || block.kind === 'example')))) pending.add(block.id);
    if (priorContextChanged && authored) pending.add(block.id);
    if (patch && ('content' in patch || 'lean' in patch || 'python' in patch)) priorContextChanged = true;
  }
  return pending;
}
function renderTitleConflict(): void {
  let tray = document.getElementById('title-conflict');
  const conflicting = titleDirty && titleBase !== undefined && current && current.workspace.title !== titleBase && current.workspace.title !== element('project-title', HTMLTextAreaElement).value;
  if (!conflicting) { tray?.remove(); return; }
  if (!tray) {
    tray = document.createElement('div'); tray.id = 'title-conflict'; tray.className = 'edit-conflict';
    const label = document.createElement('p'); label.className = 'conflict-label'; tray.append(label);
    const keep = document.createElement('button'); keep.className = 'button secondary'; keep.textContent = 'Keep my title';
    keep.addEventListener('click', () => { titleBase = current?.workspace.title; titleFailed = false; void saveTitle(); });
    const latest = document.createElement('button'); latest.className = 'button secondary'; latest.textContent = 'Use latest title';
    latest.addEventListener('click', () => { titleDirty = false; titleFailed = false; titleBase = undefined; render(); updateSaveState(); });
    tray.append(keep, latest); element('project-title', HTMLTextAreaElement).after(tray);
  }
  tray.querySelector('.conflict-label')!.textContent = `The workspace was renamed elsewhere to “${current!.workspace.title}”. Your title is retained above.`;
}
function renderBlockConflict(block: Block, container: HTMLElement): void {
  const draft = drafts.get(block.id), fields = draft ? draftConflicts(block, draft) : [];
  let tray = container.querySelector<HTMLElement>('.edit-conflict');
  if (!fields.length || saving.has(block.id)) {
    tray?.remove(); conflictPreviews.get(block.id)?.destroy(); conflictPreviews.delete(block.id); return;
  }
  if (!tray) {
    tray = document.createElement('div'); tray.className = 'edit-conflict'; tray.setAttribute('role', 'status');
    tray.innerHTML = '<p class="conflict-label"></p><details><summary>Latest saved version</summary><div class="conflict-latest"></div><pre class="conflict-other-fields"></pre></details><div class="conflict-actions"><button type="button" class="button secondary conflict-keep">Keep my version</button><button type="button" class="button secondary conflict-latest-button">Use latest version</button></div>';
    container.querySelector('.block-body')!.after(tray);
    const latest = new NotebookEditor(tray.querySelector<HTMLElement>('.conflict-latest')!, { label: `${block.id} latest version`, value: block.content, onChange: () => {} });
    latest.editor.setEditable(false); latest.host.querySelector<HTMLElement>('.math-toolbar')!.hidden = true; conflictPreviews.set(block.id, latest);
    tray.querySelector('.conflict-keep')!.addEventListener('click', () => {
      const saved = current?.workspace.blocks.find(candidate => candidate.id === block.id), local = drafts.get(block.id); if (!saved || !local) return;
      drafts.set(block.id, rebaseDraft(saved, local)); saveFailures.delete(block.id); void saveBlock(block.id);
    });
    tray.querySelector('.conflict-latest-button')!.addEventListener('click', () => {
      const saved = current?.workspace.blocks.find(candidate => candidate.id === block.id), local = drafts.get(block.id); if (!saved || !local) return;
      const patch = { ...local.patch }, base = { ...local.base };
      for (const field of draftConflicts(saved, local)) { delete patch[field]; delete base[field]; }
      if (Object.keys(patch).length) drafts.set(block.id, { ...local, patch, base }); else drafts.delete(block.id);
      saveFailures.delete(block.id); render(); updateSaveState(); if (drafts.has(block.id)) void saveBlock(block.id);
    });
  }
  tray.querySelector('.conflict-label')!.textContent = `Changed elsewhere: ${fields.join(', ')}. Your unsaved version is retained in the editor.`;
  conflictPreviews.get(block.id)?.setValue(block.content);
  const other = tray.querySelector<HTMLElement>('.conflict-other-fields')!;
  other.textContent = fields.filter(field => field !== 'content').map(field => `${field}:\n${block[field] ?? ''}`).join('\n\n'); other.hidden = !other.textContent;
}
function wireBlock(block: Block, container: HTMLElement): void {
  container.addEventListener('focusin', () => setActiveBlock(block.id));
  observer.observe(container);
  const host = container.querySelector<HTMLElement>('.block-mathematics');
  if (host) notebookEditors.set(block.id, new NotebookEditor(host, { label: block.id, value: draftValues(block, drafts.get(block.id)).content,
    onChange: value => changeBlock(block.id, 'content', value), onBeginEquation: () => beginEquation(block.id) }));
  for (const field of container.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('.block-title,.lean-editor,.python-editor')) {
    field.addEventListener('input', () => {
      const saved = current?.workspace.blocks.find(candidate => candidate.id === block.id); if (!saved) return;
      const key: DraftField = field.classList.contains('block-title') ? 'title' : field.classList.contains('block-content') ? 'content' : field.classList.contains('python-editor') ? 'python' : 'lean';
      changeBlock(block.id, key, field.value);
      if (field instanceof HTMLTextAreaElement) autosize(field);
    });
    field.addEventListener('blur', () => { if (drafts.has(block.id)) void saveBlock(block.id); });
  }
  container.querySelector<HTMLButtonElement>('.block-delete')?.addEventListener('click', event => {
    const remove = event.currentTarget as HTMLButtonElement;
    remove.disabled = true;
    const timer = timers.get(block.id); if (timer) clearTimeout(timer); timers.delete(block.id);
    void (async () => {
      try {
        await saving.get(block.id);
        discarding.add(block.id);
        await requestAction({ type: 'remove', id: block.id, expectedRevision: current?.workspace.revision });
        drafts.delete(block.id); saveFailures.delete(block.id); expanded.delete(block.id); pythonExpanded.delete(block.id); render(); updateSaveState();
      } catch { remove.disabled = false; }
      finally { discarding.delete(block.id); }
    })();
  });
  container.querySelector<HTMLButtonElement>('.block-lean')?.addEventListener('click', () => {
    if (expanded.has(block.id)) expanded.delete(block.id); else expanded.add(block.id);
    const open = expanded.has(block.id);
    const editor = container.querySelector<HTMLElement>('.lean-editor-wrap'); if (editor) editor.hidden = !open;
    const toggle = container.querySelector<HTMLButtonElement>('.block-lean');
    if (toggle) { toggle.setAttribute('aria-expanded', String(open)); toggle.textContent = open ? 'Hide source' : 'Lean source'; }
    requestAnimationFrame(() => { const field = container.querySelector<HTMLTextAreaElement>('.lean-editor'); if (field) { autosize(field); if (open) field.focus({ preventScroll: true }); } });
  });
  container.querySelector<HTMLButtonElement>('.block-python')?.addEventListener('click', () => {
    const open = container.querySelector<HTMLElement>('.python-editor-wrap')?.hidden === false;
    if (open) { pythonCollapsed.add(block.id); pythonExpanded.delete(block.id); }
    else { pythonCollapsed.delete(block.id); pythonExpanded.add(block.id); }
    render();
    requestAnimationFrame(() => { const field = container.querySelector<HTMLTextAreaElement>('.python-editor'); if (field && pythonExpanded.has(block.id)) field.focus({ preventScroll: true }); });
  });
  container.querySelector<HTMLButtonElement>('.run-cell')?.addEventListener('click', () => runPython(block.id));
  container.querySelector<HTMLTextAreaElement>('.python-editor')?.addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.shiftKey || event.metaKey || event.ctrlKey) && !event.isComposing) {
      event.preventDefault(); event.stopPropagation(); runPython(block.id);
    }
    if (event.key === 'Tab' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      const field = event.currentTarget as HTMLTextAreaElement;
      field.setRangeText('    ', field.selectionStart, field.selectionEnd, 'end');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
}
function renderBlocks(workspace: Workspace): void {
  const parent = element('blocks', HTMLDivElement);
  const ids = new Set(workspace.blocks.map(block => block.id));
  for (const container of parent.querySelectorAll<HTMLElement>('.block')) {
    if (!ids.has(container.dataset.id ?? '')) {
      const id = container.dataset.id ?? ''; notebookEditors.get(id)?.destroy(); notebookEditors.delete(id); conflictPreviews.get(id)?.destroy(); conflictPreviews.delete(id);
      observer.unobserve(container); visibleBlocks.delete(id); container.remove();
    }
  }
  for (const [index, block] of workspace.blocks.entries()) {
    let container = blockElement(block.id);
    if (!container || container.dataset.kind !== block.kind) {
      const kind = kinds[block.kind], draft = draftValues(block, drafts.get(block.id));
      const article = document.createElement('article');
      article.className = 'block'; article.dataset.id = block.id; article.dataset.kind = block.kind;
      article.setAttribute('aria-label', `${kind.name}: ${block.title || 'Untitled'}`);
      article.innerHTML = `<div class="block-top"><span class="block-type"><span class="symbol" aria-hidden="true">${kind.symbol}</span><span class="block-type-label">${kind.name}</span><span class="block-number">${String(index + 1).padStart(2, '0')}</span></span><button class="icon-button block-delete" aria-label="Remove ${escape(block.title || kind.name)}" title="Remove this thought">×</button></div>
        <div class="block-body"><input class="block-title" aria-label="${escape(block.id)} title" maxlength="160" placeholder="Untitled ${kind.name.toLowerCase()}" value="${escape(draft.title)}"><div class="block-mathematics"></div></div>
        <div id="python-editor-${escape(block.id)}" class="python-editor-wrap"><div class="python-cell-heading"><span class="python-cell-label">Python · shared Jupyter kernel</span><button class="button secondary run-cell" aria-label="Run ${escape(block.title || block.id)} Python cell">Run cell <span aria-hidden="true">↵</span></button></div><textarea class="python-editor" spellcheck="false" autocapitalize="off" autocomplete="off" maxlength="40000" rows="3" aria-label="${escape(block.id)} Python source" placeholder="# Explore a calculation, model, or plot…">${escape(draft.python)}</textarea><span class="python-shortcut">Shift+Enter to run · Tab to indent</span><div class="python-result" aria-live="polite"></div></div>
        <div id="lean-editor-${escape(block.id)}" class="lean-editor-wrap" ${expanded.has(block.id) ? '' : 'hidden'}><p class="lean-editor-label">Lean declarations · checked when you choose Check in Lean.</p><textarea class="lean-editor" spellcheck="false" maxlength="40000" rows="3" aria-label="${escape(block.id)} Lean source" placeholder="Lean declarations…">${escape(draft.lean)}</textarea></div>
        <div class="block-footer"><span class="conversion-status" data-conversion="${escape(block.id)}">Open to interpretation</span><div class="block-tools"><button class="block-python" aria-controls="python-editor-${escape(block.id)}">Python source</button><button class="block-lean" aria-expanded="${expanded.has(block.id)}" aria-controls="lean-editor-${escape(block.id)}">${expanded.has(block.id) ? 'Hide source' : 'Lean source'}</button></div></div>`;
      if (container) { notebookEditors.get(block.id)?.destroy(); notebookEditors.delete(block.id); conflictPreviews.get(block.id)?.destroy(); conflictPreviews.delete(block.id); observer.unobserve(container); container.replaceWith(article); }
      container = article; wireBlock(block, container);
    }
    const sibling = parent.children[index];
    if (sibling !== container) parent.insertBefore(container, sibling ?? null);
    const number = container.querySelector<HTMLElement>('.block-number'); if (number) number.textContent = String(index + 1).padStart(2, '0');
    container.setAttribute('aria-label', `${kinds[block.kind].name}: ${block.title || 'Untitled'}`);
    const view = draftValues(block, drafts.get(block.id));
    const run = current?.jupyter.results.find(result => result.id === block.id);
    container.dataset.active = String(activeBlock === block.id);
    container.dataset.dirty = String(drafts.has(block.id));
    container.dataset.execution = current?.jupyter.runningId === block.id ? 'running' : run?.status ?? 'idle';
    notebookEditors.get(block.id)?.setValue(view.content);
    for (const [selector, key] of [['.block-title', 'title'], ['.block-content', 'content'], ['.lean-editor', 'lean'], ['.python-editor', 'python']] as const) {
      const field = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
      if (field && field.value !== view[key]) field.value = view[key];
    }
    const pythonOpen = block.kind === 'python' || (!pythonCollapsed.has(block.id) && (pythonExpanded.has(block.id) || Boolean(view.python.trim())));
    const pythonWrap = container.querySelector<HTMLElement>('.python-editor-wrap'); if (pythonWrap) pythonWrap.hidden = !pythonOpen;
    const pythonToggle = container.querySelector<HTMLButtonElement>('.block-python');
    if (pythonToggle) { pythonToggle.hidden = block.kind === 'python'; pythonToggle.setAttribute('aria-expanded', String(pythonOpen)); pythonToggle.textContent = pythonOpen ? 'Hide Python' : 'Python source'; }
    const runButton = container.querySelector<HTMLButtonElement>('.run-cell');
    if (runButton) { runButton.disabled = pythonPending || current?.jupyter.status === 'busy' || !view.python.trim(); runButton.textContent = current?.jupyter.runningId === block.id ? 'Running…' : 'Run cell ↵'; }
    const output = container.querySelector<HTMLElement>('.python-result');
    if (output) renderPythonResult(output, block, run);
    renderBlockConflict(block, container);
  }
  const pendingFormal = pendingFormalBlocks(workspace);
  for (const conversion of current?.conversions ?? []) {
    const container = blockElement(conversion.id);
    const label = container?.querySelector<HTMLElement>('[data-conversion]');
    if (label) {
      label.className = `conversion-status ${conversion.status}`;
      label.textContent = pendingFormal.has(conversion.id) ? 'Unsaved formal changes · not checked' : conversion.correspondence === 'stale' ? 'Mathematics changed · formalization needs review' : conversion.correspondence === 'unreviewed' ? 'Lean attached · correspondence unreviewed' : conversion.status === 'generated' ? '↳ Converted to Lean' : conversion.status === 'attached' ? 'Lean attached · author-linked to this mathematics' : (workspace.blocks.find(block => block.id === conversion.id)?.python?.trim() || workspace.blocks.find(block => block.id === conversion.id)?.kind === 'python') ? 'Python · ready to explore' : 'Draft mathematics';
      label.title = `${conversion.reason} ${conversion.correspondenceReason}`;
      label.dataset.correspondence = pendingFormal.has(conversion.id) ? 'stale' : conversion.correspondence;
    }
    if (container) container.dataset.formal = String(conversion.status !== 'unformalized');
  }
  requestAnimationFrame(sizeEditors);
}
function renderProposals(workspace: Workspace): void {
  let tray = document.getElementById('proposal-tray');
  const proposals = workspace.proposals ?? [], pending = proposals.filter(proposal => proposal.status === 'pending');
  for (const [id, patch] of proposalPatches) {
    const proposal = proposals.find(proposal => proposal.id === id);
    if (proposal?.status === 'pending' || resolvingProposals.has(id)) continue;
    const target = workspace.blocks.find(block => block.id === proposal?.blockId);
    const matchesAccepted = proposal?.status === 'accepted' && target && (Object.keys(patch) as (keyof BlockPatch)[]).every(field => (target[field] ?? '') === patch[field]);
    if (!matchesAccepted) {
      const revision = { kind: 'text' as Block['kind'], title: `Recovered revision ${id}`, content: '', lean: '', python: '', ...proposal?.base, ...proposal?.patch, ...patch };
      let recoveryId = `${id.slice(0, 58)}-revision`, suffix = 2;
      while (recoveries.has(recoveryId)) recoveryId = `${id.slice(0, 54)}-revision-${suffix++}`;
      recoveries.set(recoveryId, { id: recoveryId, kind: revision.kind, title: revision.title, content: revision.content, lean: revision.lean, python: revision.python ?? '' });
      notify('Your edited proposal was resolved elsewhere. Its local revision is available in recovered drafts.');
    }
    proposalPatches.delete(id);
  }
  if (!tray && !proposals.length) return;
  if (!tray) {
    tray = document.createElement('section'); tray.id = 'proposal-tray'; tray.setAttribute('aria-label', 'Proposed revisions');
    tray.innerHTML = '<div class="proposal-heading"><div><div class="eyebrow">FROM YOUR CLI COLLABORATORS</div><h2>Proposed revisions</h2></div><span class="proposal-count"></span></div><div class="proposal-pending"></div><details class="proposal-history"><summary>Revision history</summary><div></div></details>';
    element('blocks', HTMLDivElement).before(tray);
  }
  tray.querySelector('.proposal-count')!.textContent = `${pending.length} to review`;
  const parent = tray.querySelector<HTMLElement>('.proposal-pending')!, ids = new Set(pending.map(proposal => proposal.id));
  for (const article of parent.querySelectorAll<HTMLElement>('.proposal')) {
    const id = article.dataset.proposalId ?? '';
    if (!ids.has(id)) { const editors = proposalEditors.get(id); editors?.editor.destroy(); editors?.baseEditor.destroy(); proposalEditors.delete(id); article.remove(); }
  }
  const contexts = formalizationContexts(workspace.blocks);
  for (const proposal of pending) {
    let article = [...parent.querySelectorAll<HTMLElement>('.proposal')].find(item => item.dataset.proposalId === proposal.id);
    if (!article) {
      article = document.createElement('article'); article.className = 'proposal'; article.dataset.proposalId = proposal.id;
      article.innerHTML = '<div class="proposal-title"></div><p class="proposal-explanation"></p><p class="proposal-state" role="status"></p><details class="proposal-original"><summary>Original mathematics</summary><div></div></details><div class="proposal-revision-label">Your editable revision</div><div class="proposal-mathematics"></div><div class="proposal-fields"></div><div class="proposal-actions"><button type="button" class="button primary proposal-accept">Accept revision</button><button type="button" class="button secondary proposal-reject">Reject</button></div>';
      article.querySelector('.proposal-title')!.textContent = proposal.base.title || kinds[proposal.base.kind].name;
      article.querySelector('.proposal-explanation')!.textContent = proposal.explanation;
      const patch: BlockPatch = { ...proposal.patch, ...proposalPatches.get(proposal.id) };
      const baseEditor = new NotebookEditor(article.querySelector<HTMLElement>('.proposal-original > div')!, { label: `${proposal.id} original`, value: proposal.base.content, onChange: () => {} });
      baseEditor.editor.setEditable(false); baseEditor.host.querySelector<HTMLElement>('.math-toolbar')!.hidden = true;
      const editor = new NotebookEditor(article.querySelector<HTMLElement>('.proposal-mathematics')!, { label: `${proposal.id} revision`, value: patch.content ?? proposal.base.content, onChange: value => { patch.content = value; proposalPatches.set(proposal.id, { ...patch }); updateSaveState(); } });
      proposalEditors.set(proposal.id, { editor, baseEditor, patch });
      const fields = article.querySelector<HTMLElement>('.proposal-fields')!;
      for (const field of ['title', 'kind', 'lean', 'python'] as const) {
        if (patch[field] === undefined) continue;
        const label = document.createElement('label'); label.className = 'field-label'; label.textContent = field === 'lean' ? 'Proposed Lean source' : field === 'python' ? 'Proposed Python source' : `Proposed ${field}`;
        let input: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
        if (field === 'kind') { input = document.createElement('select'); for (const kind of Object.keys(kinds)) { const option = document.createElement('option'); option.value = kind; option.textContent = kinds[kind as Block['kind']].name; input.append(option); } }
        else if (field === 'title') { input = document.createElement('input'); input.maxLength = 160; }
        else { input = document.createElement('textarea'); input.rows = 4; input.maxLength = 40_000; input.spellcheck = false; }
        input.value = patch[field]!; input.setAttribute('aria-label', `${proposal.id} proposed ${field}`);
        input.addEventListener('input', () => { if (field === 'kind') patch.kind = input.value as Block['kind']; else patch[field] = input.value; proposalPatches.set(proposal.id, { ...patch }); render(); updateSaveState(); });
        label.append(input); fields.append(label);
      }
      article.querySelector('.proposal-accept')!.addEventListener('click', () => resolveProposal(proposal, true));
      article.querySelector('.proposal-reject')!.addEventListener('click', () => resolveProposal(proposal, false));
      parent.append(article);
    }
    const index = workspace.blocks.findIndex(block => block.id === proposal.blockId), target = workspace.blocks[index];
    const editedPatch = proposalEditors.get(proposal.id)?.patch ?? proposal.patch;
    const stale = !target || !sameBlock(target, proposal.base) || (Boolean(editedPatch.lean?.trim()) && contexts[index] !== proposal.contextHash);
    article.dataset.stale = String(stale);
    article.querySelector('.proposal-state')!.textContent = stale ? 'The target or its context changed. Ask your CLI collaborator for a revision based on the latest mathematics.' : 'Edit this revision, then accept it to update the original block.';
    article.querySelector<HTMLButtonElement>('.proposal-accept')!.disabled = stale;
  }
  const history = tray.querySelector<HTMLElement>('.proposal-history > div')!; history.replaceChildren();
  for (const proposal of proposals.filter(proposal => proposal.status !== 'pending').reverse()) {
    const row = document.createElement('p'); row.textContent = `${proposal.status === 'accepted' ? 'Accepted' : 'Rejected'} · ${proposal.base.title || proposal.blockId} · ${proposal.explanation}`; history.append(row);
  }
  tray.querySelector<HTMLElement>('.proposal-history')!.hidden = !history.childElementCount;
  tray.hidden = !proposals.length;
}
function resolveProposal(proposal: Proposal, accept: boolean): void {
  const editors = proposalEditors.get(proposal.id);
  if (!editors) return;
  if (resolvingProposals.has(proposal.id)) return;
  resolvingProposals.add(proposal.id);
  void (async () => {
    try {
      if (accept) await flushEdits();
      await requestAction(accept ? { type: 'accept', id: proposal.id, patch: { ...editors.patch } } : { type: 'reject', id: proposal.id });
      proposalPatches.delete(proposal.id); updateSaveState(); notify(accept ? 'Revision accepted into the original block.' : 'Revision rejected.');
    } catch { /* The retained revision and conflict message remain available. */ }
    finally { resolvingProposals.delete(proposal.id); render(); updateSaveState(); }
  })();
}
function renderRecoveries(): void {
  let tray = document.getElementById('draft-recoveries');
  if (!tray && !recoveries.size) return;
  if (!tray) {
    tray = document.createElement('section'); tray.id = 'draft-recoveries'; tray.className = 'lean-panel';
    tray.setAttribute('aria-label', 'Unsaved drafts removed elsewhere');
    const heading = document.createElement('div'); heading.className = 'block-top';
    heading.textContent = 'Unsaved drafts · restore to run or check'; tray.append(heading);
    element('blocks', HTMLDivElement).after(tray);
  }
  tray.hidden = recoveries.size === 0;
  for (const article of tray.querySelectorAll<HTMLElement>('[data-recovery-id]')) if (!recoveries.has(article.dataset.recoveryId ?? '')) article.remove();
  for (const [id, draft] of recoveries) {
    let article = [...tray.querySelectorAll<HTMLElement>('[data-recovery-id]')].find(item => item.dataset.recoveryId === id);
    if (!article) {
      article = document.createElement('article'); article.className = 'block'; article.dataset.recoveryId = id;
      article.innerHTML = '<div class="block-top"><strong>Removed elsewhere · unsaved draft</strong></div><div class="block-body"><input class="block-title" readonly aria-label="Recovered draft title"><textarea class="block-content" readonly rows="2" aria-label="Recovered draft text"></textarea><textarea class="lean-editor" readonly rows="3" aria-label="Recovered draft Lean source"></textarea><textarea class="python-editor" readonly rows="3" aria-label="Recovered draft Python source"></textarea></div><div class="block-footer"><span>Retained in this browser. Restore or discard when ready.</span><button class="button secondary recovery-restore">Restore as new block</button><button class="button secondary recovery-discard">Discard draft</button></div>';
      const restore = article.querySelector<HTMLButtonElement>('.recovery-restore');
      const discard = article.querySelector<HTMLButtonElement>('.recovery-discard');
      restore?.addEventListener('click', () => {
        const recovery = recoveries.get(id); if (!recovery || !restore) return;
        restore.disabled = true; if (discard) discard.disabled = true;
        void requestAction({ type: 'add', kind: recovery.kind, title: recovery.title, content: recovery.content, lean: recovery.lean, python: recovery.python, linkLean: false }).then(() => {
          if (recoveries.get(id) === recovery) recoveries.delete(id);
          render(); updateSaveState(); notify('Draft restored as a new block.');
        }).catch(() => {}).finally(() => { restore.disabled = false; if (discard) discard.disabled = false; });
      });
      discard?.addEventListener('click', () => { recoveries.delete(id); render(); updateSaveState(); });
      tray.append(article);
    }
    article.setAttribute('aria-label', `Removed unsaved ${kinds[draft.kind].name.toLowerCase()}: ${draft.title || 'Untitled'}`);
    for (const [selector, key] of [['.block-title', 'title'], ['.block-content', 'content'], ['.lean-editor', 'lean'], ['.python-editor', 'python']] as const) {
      const field = article.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
      if (field && field.value !== draft[key]) field.value = draft[key];
      if (field && (key === 'lean' || key === 'python')) field.hidden = !draft[key];
    }
  }
  requestAnimationFrame(sizeEditors);
}
function renderOutline(workspace: Workspace): void {
  const outline = element('outline', HTMLElement);
  if (!workspace.blocks.length) { outline.innerHTML = '<span class="outline-empty">Room for a first thought.</span>'; activeBlock = undefined; return; }
  outline.querySelector('.outline-empty')?.remove();
  const ids = new Set(workspace.blocks.map(block => block.id));
  for (const item of outline.querySelectorAll<HTMLButtonElement>('.outline-block')) if (!ids.has(item.dataset.id ?? '')) item.remove();
  for (const [index, block] of workspace.blocks.entries()) {
    let item = [...outline.querySelectorAll<HTMLButtonElement>('.outline-block')].find(candidate => candidate.dataset.id === block.id);
    if (!item) {
      item = document.createElement('button'); item.className = 'outline-block'; item.dataset.id = block.id;
      item.addEventListener('click', () => {
        switchTab('notebook'); const container = blockElement(block.id); if (!container) return;
        setActiveBlock(block.id); container.scrollIntoView({ behavior: reducedMotion.matches ? 'instant' : 'smooth', block: 'center' }); spotlight(container, 'highlighted');
      });
    }
    const label = block.title || kinds[block.kind].name;
    item.innerHTML = `<span aria-hidden="true">${kinds[block.kind].symbol}</span><strong>${escape(label)}</strong><small class="outline-number">${String(index + 1).padStart(2, '0')}</small>`;
    item.title = label;
    if (outline.children[index] !== item) outline.insertBefore(item, outline.children[index] ?? null);
  }
  setActiveBlock(activeBlock && ids.has(activeBlock) ? activeBlock : workspace.blocks[0]!.id);
}
function highlight(source: string): string {
  return source.split('\n').map(line => line.trimStart().startsWith('--') ? `<span class="code-comment">${escape(line)}</span>` : escape(line).replace(/\b(namespace|structure|where|abbrev|theorem|inductive|deriving|def|fun|match|with|if|then|else|end|exact|by|decide|omega|simp|import)\b/g, '<span class="code-keyword">$1</span>')).join('\n');
}
function outputText(value: string): string { return value.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, ''); }
function appendOutput(parent: HTMLElement, output: JupyterOutput): void {
  if (output.output_type === 'stream' || output.output_type === 'error') {
    const pre = document.createElement('pre'); pre.className = `python-output${output.output_type === 'error' || output.name === 'stderr' ? ' python-error' : ''}`;
    pre.textContent = outputText(output.output_type === 'stream' ? output.text : output.traceback.length ? output.traceback.join('\n') : `${output.ename}: ${output.evalue}`);
    parent.append(pre); return;
  }
  const data = output.data;
  const imageType = data['image/png'] ? 'image/png' : data['image/jpeg'] ? 'image/jpeg' : undefined;
  if (imageType) {
    const image = document.createElement('img'); image.className = 'python-image'; image.alt = 'Python cell output'; image.src = `data:${imageType};base64,${data[imageType]}`;
    parent.append(image); return;
  }
  if (data['text/html']) {
    const frame = document.createElement('iframe'); frame.className = 'python-html'; frame.title = 'Python cell HTML output'; frame.setAttribute('sandbox', ''); frame.referrerPolicy = 'no-referrer';
    const richDocument = new DOMParser().parseFromString(data['text/html'], 'text/html');
    for (const node of richDocument.querySelectorAll('script,iframe,object,embed,meta,base,link,form')) node.remove();
    frame.srcdoc = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'"><style>body{margin:12px;color:#344238;background:#fffefa;font:13px/1.6 system-ui,sans-serif}table{border-collapse:collapse}td,th{padding:6px 10px;border:1px solid #dedfd5}img{max-width:100%}</style>${richDocument.head.innerHTML}</head><body>${richDocument.body.innerHTML}</body></html>`;
    parent.append(frame); return;
  }
  const pre = document.createElement('pre'); pre.className = 'python-output'; pre.textContent = outputText(data['text/plain'] ?? data['text/latex'] ?? '[This output format is available in the CLI JSON result.]'); parent.append(pre);
}
function renderPythonResult(target: HTMLElement, block: Block, run?: JupyterRun): void {
  const source = draftValues(block, drafts.get(block.id)).python;
  const stale = Boolean(run && current && (run.source !== source || run.revision !== current.workspace.revision || run.session !== current.jupyter.session));
  const version = JSON.stringify([run, stale]);
  if (outputVersions.get(target) === version) return;
  outputVersions.set(target, version); target.replaceChildren(); target.hidden = !run;
  if (!run) return;
  target.dataset.status = run.status; target.dataset.stale = String(stale);
  const heading = document.createElement('div'); heading.className = 'python-result-heading';
  const statuses: Record<JupyterRun['status'], string> = { running: 'Running…', ok: 'Completed', error: 'Python found an error', interrupted: 'Interrupted', unavailable: 'Python unavailable' };
  heading.textContent = `In [${run.executionCount ?? (run.status === 'running' ? '*' : ' ')}] · ${statuses[run.status]}${stale ? ' · stale output; run again to refresh' : ''}${run.durationMs ? ` · ${Math.round(run.durationMs)} ms` : ''}`;
  target.append(heading);
  for (const output of run.outputs) appendOutput(target, output);
  if (run.diagnostics) { const pre = document.createElement('pre'); pre.className = 'python-output python-error'; pre.textContent = outputText(run.diagnostics); target.append(pre); }
  if (!run.outputs.length && !run.diagnostics && run.status === 'ok') { const note = document.createElement('p'); note.className = 'python-no-output'; note.textContent = 'Executed with no output.'; target.append(note); }
}
function openPythonCell(id: string): void {
  switchTab('notebook'); pythonCollapsed.delete(id); pythonExpanded.add(id); render();
  const container = blockElement(id); if (!container) return;
  setActiveBlock(id); container.scrollIntoView({ behavior: reducedMotion.matches ? 'instant' : 'smooth', block: 'center' });
  container.querySelector<HTMLTextAreaElement>('.python-editor')?.focus({ preventScroll: true });
}
function renderJupyter(): void {
  if (!current) return;
  const { workspace, jupyter } = current;
  const busy = pythonPending || jupyter.status === 'busy';
  const cells = workspace.blocks.filter(block => block.kind === 'python' || draftValues(block, drafts.get(block.id)).python.trim());
  const stateLabels: Record<JupyterState['status'], string> = { stopped: 'Kernel starts when you run a cell.', idle: 'Shared Python kernel · ready', busy: `Running ${workspace.blocks.find(block => block.id === jupyter.runningId)?.title || jupyter.runningId || 'Python'}…`, unavailable: 'Python environment unavailable' };
  text('jupyter-status', `${stateLabels[jupyter.status]}${jupyter.diagnostics ? ` · ${jupyter.diagnostics}` : ''}`);
  element('jupyter-view', HTMLElement).setAttribute('aria-busy', String(busy));
  element('jupyter-status', HTMLElement).dataset.state = jupyter.status;
  element('jupyter-status', HTMLElement).closest<HTMLElement>('.jupyter-runtime')?.setAttribute('data-state', jupyter.status);
  button('run-python').disabled = busy || !cells.some(block => draftValues(block, drafts.get(block.id)).python.trim());
  button('run-python').textContent = busy ? 'Running…' : 'Run all Python';
  button('run-python').setAttribute('aria-busy', String(busy));
  button('interrupt-python').disabled = jupyter.status !== 'busy';
  button('restart-python').disabled = pythonPending && jupyter.status !== 'busy';
  const parent = element('jupyter-cells', HTMLDivElement);
  if (!cells.length) { parent.innerHTML = '<p class="jupyter-empty">Add a Python cell to explore a calculation, model, or plot.</p>'; return; }
  parent.querySelector('.jupyter-empty')?.remove();
  const ids = new Set(cells.map(block => block.id));
  for (const cell of parent.querySelectorAll<HTMLElement>('[data-python-cell]')) if (!ids.has(cell.dataset.pythonCell ?? '')) cell.remove();
  for (const [index, block] of cells.entries()) {
    let cell = [...parent.querySelectorAll<HTMLElement>('[data-python-cell]')].find(item => item.dataset.pythonCell === block.id);
    if (!cell) {
      cell = document.createElement('article'); cell.className = 'jupyter-cell'; cell.dataset.pythonCell = block.id;
      cell.innerHTML = '<div class="jupyter-cell-title"><strong></strong><button class="button secondary">Open cell</button></div><pre class="python-source-preview"></pre><div class="python-result"></div>';
      cell.querySelector('button')?.addEventListener('click', () => openPythonCell(block.id));
    }
    const title = cell.querySelector('strong'); if (title) title.textContent = block.title || `Python cell ${index + 1}`;
    const source = cell.querySelector('pre'); if (source) source.textContent = draftValues(block, drafts.get(block.id)).python || '# Open this cell to add Python source.';
    const output = cell.querySelector<HTMLElement>('.python-result'); if (output) renderPythonResult(output, block, jupyter.results.find(run => run.id === block.id));
    if (parent.children[index] !== cell) parent.insertBefore(cell, parent.children[index] ?? null);
  }
}
async function pythonRequest(path: string, payload: unknown): Promise<void> {
  const response = await fetch(projectPath(path), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(180_000) });
  const body: unknown = await response.json();
  if (!response.ok) throw new Error(typeof body === 'object' && body !== null && 'error' in body && typeof body.error === 'string' ? body.error : 'The Python request could not finish.');
  receive(body);
}
function runPython(id?: string): void {
  if (pythonPending || current?.jupyter.status === 'busy') return;
  pythonPending = true; render();
  void (async () => {
    try { await flushEdits(); if (!current) throw new Error('The workspace is not connected.'); await pythonRequest('/api/jupyter/run', { ...(id ? { id } : {}), revision: current.workspace.revision }); }
    catch (error) { notify(error instanceof Error ? error.message : 'Python execution failed.', true); }
    finally { pythonPending = false; render(); }
  })();
}
function controlPython(operation: 'interrupt' | 'restart'): void {
  void pythonRequest(`/api/jupyter/${operation}`, {}).catch(error => notify(error instanceof Error ? error.message : `Could not ${operation} Python.`, true));
}
async function inspectPython(): Promise<void> {
  if (environmentPending) return;
  environmentPending = true; button('refresh-python').disabled = true;
  try {
    const response = await fetch('/api/jupyter/environment', { signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error('Could not inspect the Python environment.');
    const environment = parseJupyterEnvironment(await response.json());
    text('jupyter-environment-detail', `${environment.status === 'ready' ? 'Ready' : 'Unavailable'} · ${environment.python}${environment.version ? `\n${environment.version}` : ''}${environment.diagnostics.length ? `\n${environment.diagnostics.join('\n')}` : ''}`);
    element('jupyter-environment', HTMLDetailsElement).open = environment.status !== 'ready';
  } catch (error) { text('jupyter-environment-detail', error instanceof Error ? error.message : 'Could not inspect the Python environment.'); }
  finally { environmentPending = false; button('refresh-python').disabled = false; }
}
function render(): void {
  if (!current) return;
  const { workspace, proof, conversions } = current;
  text('revision', `r${workspace.revision}`); text('sidebar-title', workspace.title); text('breadcrumb-title', workspace.title);
  document.querySelector<HTMLButtonElement>('.sidebar [data-tab="notebook"]')?.setAttribute('aria-label', `Notebook: ${workspace.title}`);
  if (!titleDirty) element('project-title', HTMLTextAreaElement).value = workspace.title;
  document.title = pdfTitle ?? `Lemma — ${workspace.title}`;
  button('export-pdf').disabled = pdfPending;
  element('empty-state', HTMLDivElement).hidden = workspace.blocks.length > 0;
  button('append-block').hidden = workspace.blocks.length === 0;
  renderBlocks(workspace);
  renderProposals(workspace);
  renderRecoveries();
  renderOutline(workspace);
  renderTitleConflict();
  renderJupyter();
  const count = conversions.filter(item => item.status !== 'unformalized').length;
  optionalText('thought-count', String(workspace.blocks.length)); optionalText('formal-count', String(count));
  optionalText('notebook-caption', workspace.blocks.length ? `${workspace.blocks.length} ${workspace.blocks.length === 1 ? 'thought' : 'thoughts'} in this notebook` : 'A blank page. An open possibility.');
  document.body.dataset.empty = String(workspace.blocks.length === 0);
  const pendingFormal = hasFormalEdits(drafts) || pendingFormalBlocks(workspace).size > 0;
  const needsReview = conversions.some(item => item.correspondence === 'stale' || item.correspondence === 'unreviewed');
  const displayStatus = pendingFormal || needsReview ? 'idle' : proof.status;
  const statuses: Record<Proof['status'], string> = { idle: count ? 'Ready for a Lean check' : 'Ready when you are', checking: 'Lean is checking…', verified: `✓ ${count} ${count === 1 ? 'block' : 'blocks'} checked in Lean`, failed: 'Lean found an issue', unavailable: 'Lean checker unavailable' };
  const summary = pendingFormal ? 'Unsaved formal edits · not checked' : needsReview ? `${proof.status === 'verified' ? 'Lean source checked' : statuses[proof.status]} · mathematical correspondence needs review` : `${statuses[proof.status]}${recoveries.size ? ' · recovered drafts excluded' : ''}`;
  text('proof-summary', summary); element('proof-summary', HTMLDivElement).className = `proof-summary ${displayStatus}`;
  element('proof-summary', HTMLDivElement).dataset.state = pendingFormal || needsReview ? 'stale' : proof.status;
  element('lean-status', HTMLElement).dataset.state = pendingFormal || needsReview ? 'stale' : proof.status;
  element('lean-view', HTMLElement).setAttribute('aria-busy', String(checkPending || proof.status === 'checking'));
  text('lean-status', pendingFormal ? `Unsaved edits are excluded from this saved source · revision ${proof.revision}` : count ? `${summary} · revision ${proof.revision}${proof.version ? ` · ${proof.version}` : ''}` : `There’s nothing formalized to check yet.${recoveries.size ? ' Recovered drafts are excluded.' : ''}`);
  const source = element('lean-source', HTMLElement);
  if (source.dataset.revision !== String(workspace.revision)) { source.innerHTML = highlight(current.leanSource); source.dataset.revision = String(workspace.revision); }
  element('conversion-list', HTMLDivElement).innerHTML = conversions.map(item => { const block = workspace.blocks.find(candidate => candidate.id === item.id); return `<div class="conversion-item"><strong>${escape(block?.title || (block ? kinds[block.kind].name : item.id))}</strong><span>${escape(item.reason)} ${escape(item.correspondenceReason)}</span></div>`; }).join('');
  const diagnostics = proof.diagnostics || (proof.status === 'verified' ? `Lean accepted the formalized declarations in ${Math.round(proof.durationMs)} ms.` : 'No compiler output yet.');
  text('lean-diagnostics', pendingFormal ? `Unsaved formal edits have not been checked.\nLast saved revision ${proof.revision}:\n${diagnostics}` : diagnostics);
  element('diagnostics', HTMLDetailsElement).open = proof.status === 'failed' || proof.status === 'unavailable';
  const checking = checkPending || proof.status === 'checking';
  button('check-lean').disabled = count === 0 || checking;
  button('check-lean').dataset.state = checking ? 'checking' : pendingFormal ? 'stale' : proof.status;
  button('check-lean').setAttribute('aria-busy', String(checking));
  const checkLabel = document.getElementById('lean-check-label');
  const label = checking ? 'Checking…' : pendingFormal ? 'Save and check' : proof.status === 'verified' ? 'Check again' : 'Check in Lean';
  if (checkLabel) checkLabel.textContent = label; else button('check-lean').textContent = label;
  element('proof-summary', HTMLDivElement).setAttribute('aria-live', 'polite');
}
function openAdd(kind?: Block['kind']): void {
  if (!current || navigating) return;
  if (document.querySelector('dialog[open]')) return;
  element('new-title', HTMLInputElement).value = '';
  if (kind) { const option = element('add-form', HTMLFormElement).querySelector<HTMLInputElement>(`input[name=kind][value=${kind}]`); if (option) option.checked = true; }
  element('add-dialog', HTMLDialogElement).showModal();
  requestAnimationFrame(() => element('new-title', HTMLInputElement).focus());
}
for (const item of document.querySelectorAll<HTMLButtonElement>('[data-tab]')) item.addEventListener('click', () => { const tab = item.dataset.tab; if (tab === 'notebook' || tab === 'jupyter' || tab === 'lean') switchTab(tab); });
for (const item of document.querySelectorAll<HTMLButtonElement>('[role=tab]')) item.addEventListener('keydown', event => {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const tabs = [...document.querySelectorAll<HTMLButtonElement>('[role=tab]')], index = tabs.indexOf(item);
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
  const target = tabs[next]; if (target) { target.click(); target.focus(); }
});
button('add-block').addEventListener('click', () => openAdd(activeTab === 'jupyter' ? 'python' : activeTab === 'lean' ? 'theorem' : undefined));
for (const id of ['first-thought', 'append-block']) button(id).addEventListener('click', () => openAdd());
for (const starter of document.querySelectorAll<HTMLButtonElement>('[data-create-kind]')) starter.addEventListener('click', () => {
  const kind = starter.dataset.createKind;
  if (kind === 'text' || kind === 'definition' || kind === 'theorem' || kind === 'example' || kind === 'python') openAdd(kind);
});
button('close-add').addEventListener('click', () => element('add-dialog', HTMLDialogElement).close());
element('add-form', HTMLFormElement).addEventListener('submit', event => {
  event.preventDefault();
  const chosen = element('add-form', HTMLFormElement).querySelector<HTMLInputElement>('input[name=kind]:checked')?.value;
  if (chosen !== 'text' && chosen !== 'definition' && chosen !== 'theorem' && chosen !== 'example' && chosen !== 'python') return;
  const submit = element('add-form', HTMLFormElement).querySelector<HTMLButtonElement>('[type=submit]');
  if (submit?.disabled) return;
  if (submit) submit.disabled = true;
  element('add-form', HTMLFormElement).setAttribute('aria-busy', 'true');
  void requestAction({ type: 'add', kind: chosen, title: element('new-title', HTMLInputElement).value }).then(() => {
    element('add-dialog', HTMLDialogElement).close(); switchTab('notebook');
    const last = current?.workspace.blocks.at(-1); if (last) { if (chosen === 'python') blockElement(last.id)?.querySelector<HTMLTextAreaElement>('.python-editor')?.focus(); else notebookEditors.get(last.id)?.focus(); }
  }).catch(() => {}).finally(() => { if (submit) submit.disabled = false; element('add-form', HTMLFormElement).setAttribute('aria-busy', 'false'); });
});
for (const id of ['cli-help', 'mobile-cli']) button(id).addEventListener('click', () => element('cli-dialog', HTMLDialogElement).showModal());
button('close-cli').addEventListener('click', () => element('cli-dialog', HTMLDialogElement).close());
element('project-title', HTMLTextAreaElement).addEventListener('input', event => {
  const field = event.currentTarget as HTMLTextAreaElement;
  if (/[\r\n]/.test(field.value)) {
    const selection = field.selectionStart;
    field.value = field.value.replace(/[\r\n]/g, ' '); field.setSelectionRange(selection, selection);
  }
  if (!titleDirty) titleBase = current?.workspace.title;
  titleDirty = true; titleFailed = false; updateSaveState(); autosize(field);
});
element('project-title', HTMLTextAreaElement).addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.isComposing) return;
  event.preventDefault(); element('project-title', HTMLTextAreaElement).blur(); void saveTitle();
});
element('project-title', HTMLTextAreaElement).addEventListener('change', () => { void saveTitle(); });
button('export-pdf').addEventListener('click', () => {
  if (!current || pdfPending) return;
  pdfPending = true; button('export-pdf').disabled = true;
  void (async () => {
    const preview = element('pdf-preview', HTMLDivElement);
    try {
      await flushEdits('exporting the project');
      if (!current) throw new Error('Open a project before exporting it.');
      // Build one immutable snapshot of every block, independently of the
      // selected tab, collapsed editors, and later collaborator updates.
      const { workspace, jupyter } = current;
      const article = createProjectDocument(workspace, jupyter);
      preview.replaceChildren(article);
      const dialog = element('pdf-dialog', HTMLDialogElement);
      element('pdf-error', HTMLElement).hidden = true;
      button('save-pdf').disabled = true;
      dialog.showModal();
      await prepareProjectDocument(article);
      if (!dialog.open || !article.isConnected) return;
      const printRoot = document.createElement('div'); printRoot.id = 'pdf-print';
      printRoot.setAttribute('aria-hidden', 'true'); printRoot.append(article.cloneNode(true));
      document.getElementById('pdf-print')?.remove(); document.body.append(printRoot);
      pdfTitle = workspace.title; document.title = pdfTitle;
      button('save-pdf').disabled = false;
    } catch (error) {
      element('pdf-dialog', HTMLDialogElement).close();
      notify(error instanceof Error ? error.message : 'Could not prepare the project PDF.', true);
    } finally { pdfPending = false; button('export-pdf').disabled = !current; }
  })();
});
button('save-pdf').addEventListener('click', () => {
  const printRoot = document.getElementById('pdf-print'); if (!printRoot) return;
  const failure = element('pdf-error', HTMLElement); failure.hidden = true;
  const printFailed = (error: unknown): void => {
    if (document.getElementById('pdf-print') !== printRoot) return;
    failure.textContent = error instanceof Error ? error.message : typeof error === 'string' ? error : 'Could not open the print dialog. Try again.';
    failure.hidden = false;
  };
  // Tauri's macOS window.print returns a promise and opens a native sheet.
  // Keep its document alive until the preview closes, including cancellation.
  try {
    void Promise.resolve(window.print()).catch(printFailed);
  } catch (error) { printFailed(error); }
});
button('close-pdf').addEventListener('click', () => element('pdf-dialog', HTMLDialogElement).close());
element('pdf-dialog', HTMLDialogElement).addEventListener('close', () => {
  document.getElementById('pdf-print')?.remove();
  element('pdf-preview', HTMLDivElement).replaceChildren();
  pdfTitle = undefined; document.title = current ? `Lemma — ${current.workspace.title}` : 'Lemma — Projects';
});
function checkLean(): void {
  if (checkPending) return;
  checkPending = true; render();
  void (async () => {
    try {
      await flushEdits();
      const response = await fetch(projectPath('/api/check'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(330_000) });
      if (!response.ok) {
        const failure: unknown = await response.json();
        throw new Error(typeof failure === 'object' && failure !== null && 'error' in failure && typeof failure.error === 'string' ? failure.error : 'The check could not finish.');
      }
      receive(await response.json());
    } catch (error) { notify(error instanceof Error ? error.message : 'Lean check failed.', true); }
    finally { checkPending = false; render(); }
  })();
}
button('check-lean').addEventListener('click', checkLean);
button('add-python').addEventListener('click', () => openAdd('python'));
button('run-python').addEventListener('click', () => runPython());
button('interrupt-python').addEventListener('click', () => controlPython('interrupt'));
button('restart-python').addEventListener('click', () => controlPython('restart'));
button('refresh-python').addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); void inspectPython(); });
window.addEventListener('keydown', event => {
  if (!event.metaKey && !event.ctrlKey) return;
  if (event.key.toLowerCase() === 'k') { event.preventDefault(); openAdd(); }
  if (event.key === 'Enter' && !document.querySelector('dialog[open]') && !button('check-lean').disabled) { event.preventDefault(); switchTab('lean'); checkLean(); }
});
for (const dialog of document.querySelectorAll<HTMLDialogElement>('dialog')) dialog.addEventListener('click', event => {
  if (event.target !== dialog) return;
  const bounds = dialog.getBoundingClientRect();
  if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) dialog.close();
});
window.addEventListener('resize', sizeEditors);
switchTab('notebook'); saveState('saved');
let events: EventSource | undefined;
async function connectWorkspace(): Promise<void> {
  if (!projectId) return;
  events?.close();
  try {
    const response = await fetch('/api/health', { signal: AbortSignal.timeout(10_000) });
    const health: unknown = await response.json();
    if (!response.ok || typeof health !== 'object' || health === null || !('dataDirectory' in health) || typeof health.dataDirectory !== 'string') throw new Error('Could not identify the workspace for draft recovery.');
    const key = `lemma:drafts:${health.dataDirectory}:project:${projectId}`;
    const previousKey = `lemma:drafts:${health.dataDirectory}`;
    const scoped = localStorage.getItem(key);
    const legacy = projectId === 'legacy' && scoped === null ? localStorage.getItem(previousKey) : null;
    const recovered = parseLocalDrafts(scoped ?? legacy);
    // Only the migrated notebook inherits unscoped drafts. Write their new home
    // before removing the old key, so an interrupted migration retains a copy.
    if (legacy !== null) { localStorage.setItem(key, legacy); localStorage.removeItem(previousKey); }
    for (const [id, draft] of recovered.drafts) drafts.set(id, draft);
    for (const [id, draft] of recovered.recoveries) recoveries.set(id, draft);
    for (const [id, patch] of recovered.proposalPatches) proposalPatches.set(id, patch);
    if (recovered.title) { element('project-title', HTMLTextAreaElement).value = recovered.title.value; titleBase = recovered.title.base; titleDirty = true; }
    storageKey = key;
  } catch (error) { notify(error instanceof Error ? `${error.message} Saved notebook content is still available.` : 'Draft recovery is unavailable in this browser.', true); }
  try {
    const response = await fetch(projectPath('/api/state'), { signal: AbortSignal.timeout(10_000) });
    const value: unknown = await response.json();
    if (!response.ok) throw new Error(typeof value === 'object' && value !== null && 'error' in value && typeof value.error === 'string' ? value.error : 'Could not open this project.');
    receive(value);
    element('export-lean', HTMLAnchorElement).href = projectPath('/api/lean');
    text('cli-project-command', `lemma project use ${projectId}`);
  } catch (error) {
    showProjectError(error instanceof Error ? error.message : 'Could not open this project.');
    await loadProjects();
    return;
  }
  let first = true;
  events = new EventSource(projectPath('/api/events'));
  events.onmessage = event => {
    try {
      receive(JSON.parse(event.data)); text('connection-text', 'Live · synced locally'); element('connection-dot', HTMLElement).classList.remove('offline');
      if (first) { first = false; for (const id of drafts.keys()) timers.set(id, setTimeout(() => { void saveBlock(id); }, 850)); if (titleDirty) void saveTitle(); }
    } catch (error) { notify(error instanceof Error ? error.message : 'Could not read the update.', true); }
  };
  events.onerror = () => { text('connection-text', 'Reconnecting…'); element('connection-dot', HTMLElement).classList.add('offline'); };
  void inspectPython();
}
function showProjectError(message: string): void {
  const error = element('project-list-error', HTMLParagraphElement);
  error.textContent = message; error.hidden = false;
}
async function loadProjects(): Promise<void> {
  if (projectsLoading) return;
  projectsLoading = true;
  button('refresh-projects').disabled = true;
  const list = element('project-list', HTMLDivElement);
  list.setAttribute('aria-busy', 'true');
  try {
    const response = await fetch('/api/projects', { signal: AbortSignal.timeout(10_000) });
    const value: unknown = await response.json();
    if (!response.ok || typeof value !== 'object' || value === null || !('projects' in value) || !Array.isArray(value.projects)) throw new Error('Could not load projects. Check that the local Lemma service is running, then refresh.');
    const projects = value.projects.map(readProject).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    list.replaceChildren();
    for (const project of projects) {
      const link = document.createElement('a');
      link.className = 'project-entry'; link.dataset.projectId = project.id;
      link.href = `/?project=${encodeURIComponent(project.id)}`;
      const date = new Date(project.updatedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
      link.innerHTML = `<span class="project-entry-icon" aria-hidden="true"><svg class="icon"><use href="#icon-notebook"/></svg></span><span class="project-entry-copy"><strong>${escape(project.title)}</strong><span>${escape(project.id)}</span></span><span class="project-entry-date">${escape(date)}</span><svg class="icon project-entry-arrow" aria-hidden="true"><use href="#icon-arrow"/></svg>`;
      list.append(link);
    }
    text('project-list-caption', projects.length ? `${projects.length} saved ${projects.length === 1 ? 'project' : 'projects'} · open one to continue` : 'A blank page begins with a project.');
    element('projects-empty', HTMLDivElement).hidden = projects.length > 0;
  } catch (error) {
    showProjectError(error instanceof Error ? error.message : 'Could not load projects.');
    text('project-list-caption', 'Your saved work is kept on this Mac.');
  } finally {
    projectsLoading = false; button('refresh-projects').disabled = false;
    list.setAttribute('aria-busy', 'false');
  }
}
async function goHome(): Promise<void> {
  if (navigating) return;
  navigating = true;
  for (const home of document.querySelectorAll<HTMLButtonElement>('[data-project-home]')) home.disabled = true;
  try {
    await Promise.all([...pendingActions]);
    await flushEdits('leaving this project');
    persistDrafts();
    if ((recoveries.size || proposalPatches.size) && (!storageKey || storageFailure)) throw new Error('Your drafts could not be retained in this browser. Keep this project open until they are saved or discarded.');
    leavingProject = true;
    window.location.assign('/');
  } catch (error) {
    notify(error instanceof Error ? error.message : 'Save your changes before leaving this project.', true);
    navigating = false;
    for (const home of document.querySelectorAll<HTMLButtonElement>('[data-project-home]')) home.disabled = false;
  }
}
for (const home of document.querySelectorAll<HTMLElement>('[data-project-home],.sidebar .brand')) home.addEventListener('click', event => { event.preventDefault(); void goHome(); });
function openCreateProject(): void {
  element('create-project-name', HTMLInputElement).value = '';
  element('create-project-error', HTMLParagraphElement).hidden = true;
  element('create-project-dialog', HTMLDialogElement).showModal();
  element('create-project-name', HTMLInputElement).focus();
}
for (const id of ['new-project-button', 'first-project-button']) button(id).addEventListener('click', openCreateProject);
button('close-create-project').addEventListener('click', () => element('create-project-dialog', HTMLDialogElement).close());
button('refresh-projects').addEventListener('click', () => { element('project-list-error', HTMLParagraphElement).hidden = true; void loadProjects(); });
element('create-project-form', HTMLFormElement).addEventListener('submit', event => {
  event.preventDefault();
  const title = element('create-project-name', HTMLInputElement).value.trim();
  if (!title || button('create-project-submit').disabled) return;
  button('create-project-submit').disabled = true;
  element('create-project-error', HTMLParagraphElement).hidden = true;
  const form = element('create-project-form', HTMLFormElement); form.setAttribute('aria-busy', 'true');
  void (async () => {
    let confirmedFailure = false;
    try {
      const response = await fetch('/api/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title }), signal: AbortSignal.timeout(10_000) });
      const value: unknown = await response.json();
      if (!response.ok) { confirmedFailure = true; throw new Error(typeof value === 'object' && value !== null && 'error' in value && typeof value.error === 'string' ? value.error : 'Could not create the project.'); }
      if (typeof value !== 'object' || value === null || !('project' in value)) throw new Error('Invalid project response. Refresh your projects before trying again.');
      const project = readProject(value.project);
      window.location.assign(`/?project=${encodeURIComponent(project.id)}`);
    } catch (error) {
      const target = element('create-project-error', HTMLParagraphElement);
      target.textContent = confirmedFailure && error instanceof Error ? error.message : 'Could not confirm whether the project was created. Close this dialog and check your refreshed project list before trying again.'; target.hidden = false;
      if (!confirmedFailure) await loadProjects();
    } finally { button('create-project-submit').disabled = false; form.setAttribute('aria-busy', 'false'); }
  })();
});
window.addEventListener('focus', () => { if (!current) void loadProjects(); });
if (projectId) { text('project-list-caption', 'Opening your project…'); void connectWorkspace(); }
else void loadProjects();
window.addEventListener('pagehide', event => {
  persistDrafts(); events?.close(); observer.disconnect(); for (const timer of timers.values()) clearTimeout(timer);
  if (event.persisted) return;
  for (const editor of notebookEditors.values()) editor.destroy(); for (const editor of conflictPreviews.values()) editor.destroy();
  for (const { editor, baseEditor } of proposalEditors.values()) { editor.destroy(); baseEditor.destroy(); }
});
window.addEventListener('pageshow', event => { if (event.persisted) { leavingProject = false; navigating = false; for (const home of document.querySelectorAll<HTMLButtonElement>('[data-project-home]')) home.disabled = false; for (const container of document.querySelectorAll('.block[data-id]')) observer.observe(container); if (projectId) void connectWorkspace(); else void loadProjects(); } });
window.addEventListener('beforeunload', event => { if (!leavingProject && (drafts.size || recoveries.size || titleDirty || pendingActions.size || storageFailure && proposalPatches.size)) event.preventDefault(); });
