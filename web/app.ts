import { parseWorkspace, type Workspace, type Block, type Action } from '../src/model.ts';

interface Proof { status: 'idle' | 'checking' | 'verified' | 'failed' | 'unavailable'; revision: number; diagnostics: string; durationMs: number; version: string | null }
interface Conversion { id: string; status: 'generated' | 'attached' | 'unformalized'; reason: string }
interface Snapshot { workspace: Workspace; proof: Proof; leanSource: string; conversions: Conversion[] }
type Draft = Pick<Block, 'title' | 'content' | 'lean'>;
let current: Snapshot | undefined;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
const drafts = new Map<string, Draft>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const saving = new Map<string, Promise<boolean>>();
const expanded = new Set<string>();
let titleDirty = false;
let titleSaving: Promise<boolean> | undefined;
let activeBlock: string | undefined;
let activeTab: 'notebook' | 'lean' = 'notebook';
let checkPending = false;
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
function updateSaveState(): void { saveState(saving.size || titleSaving ? 'saving' : drafts.size || titleDirty ? 'dirty' : 'saved'); }
function setActiveBlock(id: string): void {
  activeBlock = id;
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
function sizeEditors(): void { for (const field of document.querySelectorAll<HTMLTextAreaElement>('.project-title,.block-content,.lean-editor')) autosize(field); }
const escape = (value: string): string => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
const kinds: Record<Block['kind'], { name: string; symbol: string; placeholder: string }> = {
  text: { name: 'Note', symbol: '¶', placeholder: 'Write something worth thinking about…' },
  definition: { name: 'Definition', symbol: '≔', placeholder: 'What do we mean, precisely?' },
  theorem: { name: 'Statement', symbol: '⊢', placeholder: 'State the claim you want to investigate…' },
  example: { name: 'Example', symbol: '∈', placeholder: 'Make it concrete…' },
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
function receive(value: unknown): void {
  if (typeof value !== 'object' || value === null || !('workspace' in value) || !('proof' in value) || !('leanSource' in value) || !('conversions' in value) || typeof value.leanSource !== 'string' || !Array.isArray(value.conversions)) throw new Error('Invalid workspace response.');
  const workspace = parseWorkspace(value.workspace), proof = readProof(value.proof);
  const conversions = value.conversions.map((item: unknown): Conversion => {
    if (typeof item !== 'object' || item === null || !('id' in item) || !('status' in item) || !('reason' in item) || typeof item.id !== 'string' || typeof item.reason !== 'string' || (item.status !== 'generated' && item.status !== 'attached' && item.status !== 'unformalized')) throw new Error('Invalid conversion response.');
    return { id: item.id, status: item.status, reason: item.reason };
  });
  if (proof.revision !== workspace.revision) throw new Error('Proof revision mismatch.');
  if (current && workspace.revision < current.workspace.revision) return;
  const previous = current;
  current = { workspace, proof, leanSource: value.leanSource, conversions }; render();
  if (previous && workspace.revision > previous.workspace.revision) {
    for (const block of workspace.blocks) {
      const old = previous.workspace.blocks.find(candidate => candidate.id === block.id);
      const container = blockElement(block.id); if (!container) continue;
      if (!old) spotlight(container, 'arriving');
      else if (!drafts.has(block.id) && !saving.has(block.id) && !container.contains(document.activeElement) && (old.title !== block.title || old.content !== block.content || old.lean !== block.lean)) spotlight(container, 'updated');
    }
  }
}
async function requestAction(action: Action): Promise<void> {
  try {
    const response = await fetch('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(action), signal: AbortSignal.timeout(10_000) });
    if (!response.ok) {
      const failure: unknown = await response.json();
      throw new Error(typeof failure === 'object' && failure !== null && 'error' in failure && typeof failure.error === 'string' ? failure.error : 'Could not save this change.');
    }
    receive(await response.json());
  } catch (error) { notify(error instanceof Error ? error.message : 'Could not reach Lemma.', true); throw error; }
}
function switchTab(tab: 'notebook' | 'lean'): void {
  activeTab = tab; document.body.dataset.view = tab;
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
function readDraft(id: string): Draft | undefined {
  const container = blockElement(id);
  const title = container?.querySelector<HTMLInputElement>('.block-title');
  const content = container?.querySelector<HTMLTextAreaElement>('.block-content');
  const lean = container?.querySelector<HTMLTextAreaElement>('.lean-editor');
  return title && content && lean ? { title: title.value, content: content.value, lean: lean.value } : undefined;
}
async function saveBlock(id: string): Promise<boolean> {
  const timer = timers.get(id); if (timer) clearTimeout(timer); timers.delete(id);
  const pending = saving.get(id);
  if (pending) { const success = await pending; return success && drafts.has(id) ? saveBlock(id) : success; }
  const draft = drafts.get(id); if (!draft) return true;
  const operation = (async (): Promise<boolean> => {
    saveState('saving');
    try {
      await requestAction({ type: 'update', id, patch: draft });
      const latest = drafts.get(id);
      if (latest && latest.title === draft.title && latest.content === draft.content && latest.lean === draft.lean) drafts.delete(id);
      return true;
    } catch { saveState('error'); return false; }
    finally { saving.delete(id); }
  })();
  saving.set(id, operation);
  const success = await operation;
  if (success) updateSaveState();
  return success;
}
async function saveTitle(): Promise<boolean> {
  if (titleSaving) { const success = await titleSaving; return success && titleDirty ? saveTitle() : success; }
  if (!titleDirty) return true;
  const field = element('project-title', HTMLTextAreaElement), original = field.value;
  titleSaving = (async (): Promise<boolean> => {
    saveState('saving');
    try {
      await requestAction({ type: 'title', text: original.trim() || 'Untitled' });
      if (field.value === original) { titleDirty = false; field.value = current?.workspace.title ?? original; }
      return true;
    } catch { saveState('error'); return false; }
  })();
  const success = await titleSaving; titleSaving = undefined;
  if (success) updateSaveState();
  return success;
}
async function flushEdits(): Promise<void> {
  while (drafts.size || saving.size || titleDirty || titleSaving) {
    const results = await Promise.all([...new Set([...drafts.keys(), ...saving.keys()])].map(saveBlock).concat(saveTitle()));
    if (results.some(success => !success)) throw new Error('Save your changes before checking in Lean.');
  }
}
function wireBlock(block: Block, container: HTMLElement): void {
  container.addEventListener('focusin', () => setActiveBlock(block.id));
  observer.observe(container);
  for (const field of container.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input,textarea')) {
    field.addEventListener('input', () => {
      const draft = readDraft(block.id); if (!draft) return;
      drafts.set(block.id, draft); saveState('dirty');
      if (field instanceof HTMLTextAreaElement) autosize(field);
      const timer = timers.get(block.id); if (timer) clearTimeout(timer);
      timers.set(block.id, setTimeout(() => { void saveBlock(block.id); }, 850));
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
        await requestAction({ type: 'remove', id: block.id });
        drafts.delete(block.id); expanded.delete(block.id); updateSaveState();
      } catch { remove.disabled = false; }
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
}
function renderBlocks(workspace: Workspace): void {
  const parent = element('blocks', HTMLDivElement);
  const ids = new Set(workspace.blocks.map(block => block.id));
  for (const container of parent.querySelectorAll<HTMLElement>('.block')) {
    if (!ids.has(container.dataset.id ?? '')) { observer.unobserve(container); visibleBlocks.delete(container.dataset.id ?? ''); container.remove(); }
  }
  for (const [index, block] of workspace.blocks.entries()) {
    let container = blockElement(block.id);
    if (!container || container.dataset.kind !== block.kind) {
      const kind = kinds[block.kind], draft = drafts.get(block.id) ?? block;
      const article = document.createElement('article');
      article.className = 'block'; article.dataset.id = block.id; article.dataset.kind = block.kind;
      article.setAttribute('aria-label', `${kind.name}: ${block.title || 'Untitled'}`);
      article.innerHTML = `<div class="block-top"><span class="block-type"><span class="symbol" aria-hidden="true">${kind.symbol}</span><span class="block-type-label">${kind.name}</span><span class="block-number">${String(index + 1).padStart(2, '0')}</span></span><button class="icon-button block-delete" aria-label="Remove ${escape(block.title || kind.name)}" title="Remove this thought">×</button></div><div class="block-body"><input class="block-title" aria-label="${escape(block.id)} title" maxlength="160" placeholder="Untitled ${kind.name.toLowerCase()}" value="${escape(draft.title)}"><textarea class="block-content" aria-label="${escape(block.id)} content" spellcheck="false" maxlength="40000" rows="2" placeholder="${kind.placeholder}">${escape(draft.content)}</textarea></div><div id="lean-editor-${escape(block.id)}" class="lean-editor-wrap" ${expanded.has(block.id) ? '' : 'hidden'}><p class="lean-editor-label">Optional Lean declarations · checked when you choose Check in Lean.</p><textarea class="lean-editor" spellcheck="false" maxlength="40000" rows="3" aria-label="${escape(block.id)} Lean source" placeholder="Lean declarations…">${escape(draft.lean)}</textarea></div><div class="block-footer"><span class="conversion-status" data-conversion="${escape(block.id)}">Open to interpretation</span><button class="block-lean" aria-expanded="${expanded.has(block.id)}" aria-controls="lean-editor-${escape(block.id)}">${expanded.has(block.id) ? 'Hide source' : 'Lean source'}</button></div>`;
      if (container) { observer.unobserve(container); container.replaceWith(article); }
      container = article; wireBlock(block, container);
    }
    const sibling = parent.children[index];
    if (sibling !== container) parent.insertBefore(container, sibling ?? null);
    const number = container.querySelector<HTMLElement>('.block-number'); if (number) number.textContent = String(index + 1).padStart(2, '0');
    container.setAttribute('aria-label', `${kinds[block.kind].name}: ${block.title || 'Untitled'}`);
    if (!drafts.has(block.id)) {
      for (const [selector, key] of [['.block-title', 'title'], ['.block-content', 'content'], ['.lean-editor', 'lean']] as const) {
        const field = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector);
        if (field && field.value !== block[key]) field.value = block[key];
      }
    }
  }
  for (const conversion of current?.conversions ?? []) {
    const container = blockElement(conversion.id);
    const label = container?.querySelector<HTMLElement>('[data-conversion]');
    if (label) {
      label.className = `conversion-status ${conversion.status}`;
      label.textContent = conversion.status === 'generated' ? '↳ Converted to Lean' : conversion.status === 'attached' ? 'Lean attached · ready to check' : 'Open to interpretation';
      label.title = conversion.reason;
    }
    if (container) container.dataset.formal = String(conversion.status !== 'unformalized');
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
function render(): void {
  if (!current) return;
  const { workspace, proof, conversions } = current;
  text('revision', `r${workspace.revision}`); text('sidebar-title', workspace.title); text('breadcrumb-title', workspace.title);
  document.querySelector<HTMLButtonElement>('.sidebar [data-tab="notebook"]')?.setAttribute('aria-label', `Notebook: ${workspace.title}`);
  if (!titleDirty) element('project-title', HTMLTextAreaElement).value = workspace.title;
  document.title = `Lemma — ${workspace.title}`;
  element('empty-state', HTMLDivElement).hidden = workspace.blocks.length > 0;
  button('append-block').hidden = workspace.blocks.length === 0;
  renderBlocks(workspace);
  renderOutline(workspace);
  const count = conversions.filter(item => item.status !== 'unformalized').length;
  optionalText('thought-count', String(workspace.blocks.length)); optionalText('formal-count', String(count));
  optionalText('notebook-caption', workspace.blocks.length ? `${workspace.blocks.length} ${workspace.blocks.length === 1 ? 'thought' : 'thoughts'} in progress · every idea has room to grow.` : 'An open page. A little room for possibility.');
  document.body.dataset.empty = String(workspace.blocks.length === 0);
  const statuses: Record<Proof['status'], string> = { idle: count ? 'Ready for a Lean check' : 'Ready when you are', checking: 'Lean is checking…', verified: `✓ ${count} ${count === 1 ? 'block' : 'blocks'} checked in Lean`, failed: 'Lean found an issue', unavailable: 'Lean checker unavailable' };
  text('proof-summary', statuses[proof.status]); element('proof-summary', HTMLDivElement).className = `proof-summary ${proof.status}`;
  element('proof-summary', HTMLDivElement).dataset.state = proof.status;
  element('lean-status', HTMLElement).dataset.state = proof.status;
  element('lean-view', HTMLElement).setAttribute('aria-busy', String(checkPending || proof.status === 'checking'));
  text('lean-status', count ? `${statuses[proof.status]} · revision ${proof.revision}${proof.version ? ` · ${proof.version}` : ''}` : 'There’s nothing formalized to check yet.');
  const source = element('lean-source', HTMLElement);
  if (source.dataset.revision !== String(workspace.revision)) { source.innerHTML = highlight(current.leanSource); source.dataset.revision = String(workspace.revision); }
  element('conversion-list', HTMLDivElement).innerHTML = conversions.map(item => { const block = workspace.blocks.find(candidate => candidate.id === item.id); return `<div class="conversion-item"><strong>${escape(block?.title || (block ? kinds[block.kind].name : item.id))}</strong><span>${escape(item.reason)}</span></div>`; }).join('');
  text('lean-diagnostics', proof.diagnostics || (proof.status === 'verified' ? `Lean accepted the formalized declarations in ${Math.round(proof.durationMs)} ms.` : 'No compiler output yet.'));
  element('diagnostics', HTMLDetailsElement).open = proof.status === 'failed' || proof.status === 'unavailable';
  const checking = checkPending || proof.status === 'checking';
  button('check-lean').disabled = count === 0 || checking;
  button('check-lean').dataset.state = checking ? 'checking' : proof.status;
  button('check-lean').setAttribute('aria-busy', String(checking));
  const checkLabel = document.getElementById('lean-check-label');
  const label = checking ? 'Checking…' : proof.status === 'verified' ? 'Check again' : 'Check in Lean';
  if (checkLabel) checkLabel.textContent = label; else button('check-lean').textContent = label;
  element('proof-summary', HTMLDivElement).setAttribute('aria-live', 'polite');
}
function openAdd(kind?: Block['kind']): void {
  if (document.querySelector('dialog[open]')) return;
  element('new-title', HTMLInputElement).value = '';
  if (kind) { const option = element('add-form', HTMLFormElement).querySelector<HTMLInputElement>(`input[name=kind][value=${kind}]`); if (option) option.checked = true; }
  element('add-dialog', HTMLDialogElement).showModal();
  requestAnimationFrame(() => element('new-title', HTMLInputElement).focus());
}
for (const item of document.querySelectorAll<HTMLButtonElement>('[data-tab]')) item.addEventListener('click', () => { const tab = item.dataset.tab; if (tab === 'notebook' || tab === 'lean') switchTab(tab); });
for (const item of document.querySelectorAll<HTMLButtonElement>('[role=tab]')) item.addEventListener('keydown', event => {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const tabs = [...document.querySelectorAll<HTMLButtonElement>('[role=tab]')], index = tabs.indexOf(item);
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
  const target = tabs[next]; if (target) { target.click(); target.focus(); }
});
for (const id of ['add-block', 'first-thought', 'append-block']) button(id).addEventListener('click', () => openAdd());
for (const starter of document.querySelectorAll<HTMLButtonElement>('[data-create-kind]')) starter.addEventListener('click', () => {
  const kind = starter.dataset.createKind;
  if (kind === 'text' || kind === 'definition' || kind === 'theorem' || kind === 'example') openAdd(kind);
});
button('close-add').addEventListener('click', () => element('add-dialog', HTMLDialogElement).close());
element('add-form', HTMLFormElement).addEventListener('submit', event => {
  event.preventDefault();
  const chosen = element('add-form', HTMLFormElement).querySelector<HTMLInputElement>('input[name=kind]:checked')?.value;
  if (chosen !== 'text' && chosen !== 'definition' && chosen !== 'theorem' && chosen !== 'example') return;
  const submit = element('add-form', HTMLFormElement).querySelector<HTMLButtonElement>('[type=submit]');
  if (submit?.disabled) return;
  if (submit) submit.disabled = true;
  element('add-form', HTMLFormElement).setAttribute('aria-busy', 'true');
  void requestAction({ type: 'add', kind: chosen, title: element('new-title', HTMLInputElement).value }).then(() => {
    element('add-dialog', HTMLDialogElement).close(); switchTab('notebook');
    const last = current?.workspace.blocks.at(-1); if (last) blockElement(last.id)?.querySelector<HTMLTextAreaElement>('.block-content')?.focus();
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
  titleDirty = true; saveState('dirty'); autosize(field);
});
element('project-title', HTMLTextAreaElement).addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.isComposing) return;
  event.preventDefault(); element('project-title', HTMLTextAreaElement).blur(); void saveTitle();
});
element('project-title', HTMLTextAreaElement).addEventListener('change', () => { void saveTitle(); });
function checkLean(): void {
  if (checkPending) return;
  checkPending = true; render();
  void (async () => {
    try {
      await flushEdits();
      const response = await fetch('/api/check', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(45_000) });
      if (!response.ok) throw new Error('The check could not finish.');
      receive(await response.json());
    } catch (error) { notify(error instanceof Error ? error.message : 'Lean check failed.', true); }
    finally { checkPending = false; render(); }
  })();
}
button('check-lean').addEventListener('click', checkLean);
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
const events = new EventSource('/api/events');
events.onmessage = event => {
  try { receive(JSON.parse(event.data)); text('connection-text', 'Live · synced locally'); element('connection-dot', HTMLElement).classList.remove('offline'); }
  catch (error) { notify(error instanceof Error ? error.message : 'Could not read the update.', true); }
};
events.onerror = () => { text('connection-text', 'Reconnecting…'); element('connection-dot', HTMLElement).classList.add('offline'); };
window.addEventListener('pagehide', () => { events.close(); observer.disconnect(); for (const timer of timers.values()) clearTimeout(timer); });
window.addEventListener('beforeunload', event => { if (drafts.size || titleDirty) event.preventDefault(); });
