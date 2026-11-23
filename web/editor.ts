import { Editor, Extension, type JSONContent } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { BlockMath, InlineMath } from '@tiptap/extension-mathematics';
import { Markdown } from '@tiptap/markdown';
import { NodeSelection, Plugin, TextSelection } from '@tiptap/pm/state';
import { MathfieldElement } from 'mathlive';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import { MATH_SYMBOLS, searchSymbols } from './symbols.ts';

MathfieldElement.fontsDirectory = '/assets/mathlive/fonts';
MathfieldElement.soundsDirectory = null;

const macros = { '\\R': '\\mathbb{R}', '\\N': '\\mathbb{N}', '\\Z': '\\mathbb{Z}', '\\Q': '\\mathbb{Q}', '\\C': '\\mathbb{C}' };
type MathType = 'inlineMath' | 'blockMath';
interface EquationRequest { latex: string; type: MathType; apply: (latex: string, type: MathType) => void; finish: () => void }

function makeButton(label: string, action: () => void, className = 'editor-button'): HTMLButtonElement {
  const button = document.createElement('button'); button.type = 'button'; button.className = className; button.textContent = label;
  button.addEventListener('click', action);
  return button;
}

class EquationComposer {
  readonly dialog: HTMLDialogElement;
  private readonly field: MathfieldElement;
  private readonly source: HTMLTextAreaElement;
  private readonly search: HTMLInputElement;
  private readonly category: HTMLSelectElement;
  private readonly results: HTMLDivElement;
  private readonly status: HTMLOutputElement;
  private readonly save: HTMLButtonElement;
  private readonly display: HTMLInputElement;
  private request?: EquationRequest;

  constructor() {
    this.dialog = document.createElement('dialog'); this.dialog.id = 'equation-dialog'; this.dialog.setAttribute('aria-labelledby', 'equation-heading');
    this.dialog.innerHTML = `<div class="dialog-heading"><div><div class="eyebrow">WRITE IN MATHEMATICS</div><h2 id="equation-heading">An equation.</h2><p>Type, use a template, or find a symbol by name.</p></div><button type="button" id="equation-cancel" class="icon-button" aria-label="Cancel equation">×</button></div><label class="field-label" for="equation-field">Your equation</label><div id="equation-field-host"></div><div class="equation-options"><label><input type="checkbox" id="equation-display"> Display on its own line</label><button type="button" id="equation-keyboard-toggle" class="editor-button">Math keyboard</button></div><details class="equation-source"><summary>LaTeX source</summary><textarea id="equation-latex" aria-label="Equation LaTeX source" spellcheck="false" rows="3" maxlength="40000"></textarea></details><div class="symbol-filters"><label class="sr-only" for="symbol-search">Search symbols or structures</label><input id="symbol-search" type="search" placeholder="Search symbols or structures…" autocomplete="off"><label class="sr-only" for="symbol-category">Symbol category</label><select id="symbol-category"><option>All</option></select></div><div id="symbol-results" aria-label="Symbols and structures"></div><output id="equation-status" role="status" aria-live="polite"></output><div class="equation-keyboard"></div><div class="equation-actions"><button type="button" id="equation-back" class="button secondary">Cancel</button><button type="button" id="equation-save" class="button primary">Insert equation</button></div>`;
    document.body.append(this.dialog);
    this.field = new MathfieldElement(); this.field.id = 'equation-field'; this.field.setAttribute('aria-label', 'Visual equation editor'); this.field.mathVirtualKeyboardPolicy = 'manual';
    this.dialog.querySelector('#equation-field-host')!.append(this.field);
    this.field.macros = { ...this.field.macros, R: '\\mathbb{R}', N: '\\mathbb{N}', Z: '\\mathbb{Z}', Q: '\\mathbb{Q}', C: '\\mathbb{C}' };
    this.source = this.dialog.querySelector<HTMLTextAreaElement>('#equation-latex')!;
    this.search = this.dialog.querySelector<HTMLInputElement>('#symbol-search')!;
    this.category = this.dialog.querySelector<HTMLSelectElement>('#symbol-category')!;
    this.results = this.dialog.querySelector<HTMLDivElement>('#symbol-results')!;
    this.status = this.dialog.querySelector<HTMLOutputElement>('#equation-status')!;
    this.save = this.dialog.querySelector<HTMLButtonElement>('#equation-save')!;
    this.display = this.dialog.querySelector<HTMLInputElement>('#equation-display')!;
    for (const category of new Set(MATH_SYMBOLS.map(item => item.category))) { const option = document.createElement('option'); option.textContent = category; this.category.append(option); }
    for (const id of ['equation-cancel', 'equation-back']) this.dialog.querySelector(`#${id}`)!.addEventListener('click', () => this.dialog.close());
    this.dialog.addEventListener('close', () => { window.mathVirtualKeyboard.hide(); const request = this.request; this.request = undefined; request?.finish(); });
    this.field.addEventListener('input', () => { this.source.value = this.field.value; this.validate(); });
    this.source.addEventListener('input', () => { this.field.setValue(this.source.value, { silenceNotifications: true }); this.validate(); });
    this.field.addEventListener('keydown', event => { if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') { event.preventDefault(); this.commit(); } });
    this.search.addEventListener('input', () => this.renderSymbols());
    this.category.addEventListener('change', () => this.renderSymbols());
    this.dialog.querySelector('#equation-keyboard-toggle')!.addEventListener('click', () => {
      window.mathVirtualKeyboard.container = this.dialog.querySelector<HTMLElement>('.equation-keyboard')!;
      if (window.mathVirtualKeyboard.visible) window.mathVirtualKeyboard.hide(); else { this.field.focus(); window.mathVirtualKeyboard.show(); }
    });
    this.save.addEventListener('click', () => this.commit());
    this.renderSymbols();
  }

  open(request: EquationRequest, editing: boolean): void {
    if (this.dialog.open) return;
    this.request = request; this.field.setValue(request.latex, { silenceNotifications: true }); this.source.value = request.latex;
    this.display.checked = request.type === 'blockMath'; this.search.value = ''; this.category.value = 'All';
    this.save.textContent = editing ? 'Save equation' : 'Insert equation'; this.validate(); this.renderSymbols();
    this.dialog.showModal(); requestAnimationFrame(() => this.field.focus());
  }

  private validate(): void {
    this.save.disabled = !this.source.value.trim() || this.source.value.length > 40_000;
    try { katex.renderToString(this.source.value, { throwOnError: true, trust: false, macros }); this.status.textContent = ''; }
    catch { this.status.textContent = 'This notation will be preserved. If it cannot be typeset, its source will remain visible.'; }
  }

  private commit(): void {
    if (!this.request || this.save.disabled) return;
    try { this.request.apply(this.source.value.trim(), this.display.checked ? 'blockMath' : 'inlineMath'); this.dialog.close(); }
    catch (error) { this.status.textContent = error instanceof Error ? error.message : 'Could not update this equation.'; }
  }

  private renderSymbols(): void {
    this.results.replaceChildren();
    const symbols = searchSymbols(this.search.value, this.category.value);
    for (const symbol of symbols) {
      const button = makeButton('', () => { this.field.insert(symbol.latex, { selectionMode: 'placeholder' }); this.source.value = this.field.value; this.field.focus(); this.validate(); }, 'symbol-button');
      button.setAttribute('aria-label', `Insert ${symbol.name}`);
      button.addEventListener('mousedown', event => event.preventDefault());
      const preview = document.createElement('span'); preview.className = 'symbol-preview'; preview.setAttribute('aria-hidden', 'true');
      try { preview.innerHTML = katex.renderToString(symbol.preview ?? symbol.latex.replaceAll('#0', 'x').replaceAll('#?', 'n'), { throwOnError: false, trust: false, macros }); }
      catch { preview.textContent = symbol.name; }
      const label = document.createElement('span'); label.textContent = symbol.name;
      button.append(preview, label); this.results.append(button);
    }
    if (!symbols.length) { const empty = document.createElement('p'); empty.textContent = 'No matching symbol. Try another name, the math keyboard, or LaTeX source.'; this.results.append(empty); }
  }
}

let composer: EquationComposer | undefined;
export interface NotebookEditorOptions {
  label: string;
  value: string;
  onChange: (value: string) => void;
  onBeginEquation?: () => (() => void);
}

/** The visual document and the CLI exchange the same Markdown + LaTeX string. */
export class NotebookEditor {
  readonly editor: Editor;
  readonly host: HTMLElement;
  private readonly options: NotebookEditorOptions;
  private readonly source: HTMLTextAreaElement;
  private readonly visual: HTMLDivElement;
  private readonly sourceButton: HTMLButtonElement;
  private readonly limitStatus: HTMLOutputElement;
  private value: string;
  private sourceVisible = false;
  private generation = 0;
  private destroyed = false;
  private contentRejected = false;
  private settingContent = false;
  private readonly buttons: HTMLButtonElement[] = [];

  constructor(host: HTMLElement, options: NotebookEditorOptions) {
    this.host = host; this.options = options;
    this.value = options.value;
    host.classList.add('math-notebook');
    const toolbar = document.createElement('div'); toolbar.className = 'math-toolbar'; toolbar.setAttribute('role', 'toolbar'); toolbar.setAttribute('aria-label', `${options.label} writing tools`);
    this.visual = document.createElement('div'); this.visual.className = 'math-visual';
    this.source = document.createElement('textarea'); this.source.className = 'math-source'; this.source.setAttribute('aria-label', `${options.label} Markdown source`); this.source.spellcheck = false; this.source.maxLength = 40_000; this.source.hidden = true; this.source.value = options.value;
    this.limitStatus = document.createElement('output'); this.limitStatus.className = 'editor-status'; this.limitStatus.setAttribute('role', 'status'); this.limitStatus.setAttribute('aria-live', 'polite'); this.limitStatus.hidden = true;
    const contentLimit = Extension.create({ name: 'notebookContentLimit', addProseMirrorPlugins: () => [new Plugin({
      filterTransaction: transaction => {
        if (!transaction.docChanged || this.settingContent || !this.editor?.markdown) return true;
        const value = this.editor.markdown.serialize(transaction.doc.toJSON());
        if (value.length > 40_000) { this.contentRejected = true; this.showLimit(); return false; }
        this.limitStatus.hidden = true; this.limitStatus.textContent = ''; return true;
      },
    })] });
    const keyboardMath = Extension.create({ name: 'equationKeyboard', addKeyboardShortcuts: () => ({
      'Mod-Shift-e': () => { this.openEquation('inlineMath'); return true; },
      Enter: () => { const selected = this.editor.state.doc.nodeAt(this.editor.state.selection.from); if (selected?.type.name === 'inlineMath' || selected?.type.name === 'blockMath') { this.openEquation(selected.type.name, this.editor.state.selection.from); return true; } return false; },
    }) });
    host.append(toolbar, this.visual, this.source, this.limitStatus);
    this.editor = new Editor({
      element: this.visual, content: options.value, contentType: 'markdown',
      extensions: [StarterKit.configure({ link: { openOnClick: false, autolink: false }, trailingNode: false }),
        InlineMath.configure({ onClick: (_node, pos) => this.openEquation('inlineMath', pos), katexOptions: { displayMode: false, throwOnError: false, trust: false, macros } }),
        BlockMath.configure({ onClick: (_node, pos) => this.openEquation('blockMath', pos), katexOptions: { displayMode: true, throwOnError: false, trust: false, macros } }),
        Markdown, keyboardMath, contentLimit],
      editorProps: {
        attributes: { 'aria-label': `${options.label} mathematics`, role: 'textbox', 'aria-multiline': 'true', spellcheck: 'true', 'data-placeholder': 'Write your mathematics. Add an equation whenever you need one…' },
        handlePaste: (_view, event) => {
          const plain = event.clipboardData?.getData('text/plain');
          if (!plain || !/[\n$]|^```/.test(plain)) return false;
          this.editor.commands.insertContent(plain, { contentType: 'markdown' }); return true;
        },
      },
      onUpdate: () => { this.value = this.editor.getMarkdown(); this.source.value = this.value; options.onChange(this.value); this.updateToolbar(); },
      onSelectionUpdate: () => this.updateToolbar(),
    });
    const actions: [string, () => void][] = [
      ['Equation', () => this.openEquation('inlineMath')], ['Display equation', () => this.openEquation('blockMath')],
      ['Bold', () => { this.editor.chain().focus().toggleBold().run(); }], ['Italic', () => { this.editor.chain().focus().toggleItalic().run(); }],
      ['List', () => { this.editor.chain().focus().toggleBulletList().run(); }], ['Code', () => { this.editor.chain().focus().toggleCodeBlock().run(); }],
      ['Undo', () => { this.editor.chain().focus().undo().run(); }], ['Redo', () => { this.editor.chain().focus().redo().run(); }],
    ];
    for (const [label, action] of actions) {
      const button = makeButton(label, action); button.setAttribute('aria-label', label); button.addEventListener('mousedown', event => event.preventDefault()); this.buttons.push(button); toolbar.append(button);
    }
    this.sourceButton = makeButton('Source', () => this.toggleSource()); this.sourceButton.setAttribute('aria-pressed', 'false'); toolbar.append(this.sourceButton);
    this.source.addEventListener('input', () => {
      if (this.source.value.length > 40_000) { this.source.value = this.value; this.showLimit(); return; }
      this.limitStatus.hidden = true; this.limitStatus.textContent = ''; this.value = this.source.value; options.onChange(this.value);
    });
    this.updateToolbar();
  }

  setValue(value: string): void {
    if (value === this.value) return;
    this.value = value; this.generation++; this.source.value = value;
    this.setVisualValue(value);
  }

  focus(): void { if (this.sourceVisible) this.source.focus(); else this.editor.commands.focus('end'); }
  destroy(): void { this.destroyed = true; this.generation++; this.editor.destroy(); }

  private toggleSource(): void {
    if (this.sourceVisible) this.setVisualValue(this.value);
    this.sourceVisible = !this.sourceVisible; this.source.hidden = !this.sourceVisible; this.visual.hidden = this.sourceVisible;
    this.sourceButton.textContent = this.sourceVisible ? 'Visual editor' : 'Source'; this.sourceButton.setAttribute('aria-pressed', String(this.sourceVisible));
    this.updateToolbar(); this.focus();
  }

  private updateToolbar(): void {
    if (!this.editor) return;
    for (const button of this.buttons) {
      const label = button.textContent;
      button.disabled = this.sourceVisible || (label === 'Undo' ? !this.editor.can().undo() : label === 'Redo' ? !this.editor.can().redo() : false);
      const mark = label === 'Bold' ? 'bold' : label === 'Italic' ? 'italic' : label === 'Code' ? 'codeBlock' : label === 'List' ? 'bulletList' : undefined;
      if (mark) button.setAttribute('aria-pressed', String(this.editor.isActive(mark)));
    }
  }

  private showLimit(): void {
    this.limitStatus.textContent = 'A thought can contain up to 40,000 characters. Start another thought to keep writing. This change was not inserted.';
    this.limitStatus.hidden = false;
  }

  private setVisualValue(value: string): void {
    this.settingContent = true;
    try { this.editor.commands.setContent(value, { contentType: 'markdown', emitUpdate: false }); }
    finally { this.settingContent = false; }
  }

  private openEquation(type: MathType, pos?: number): void {
    if (!this.editor.isEditable || document.querySelector('dialog[open]')) return;
    const node = pos === undefined ? undefined : this.editor.state.doc.nodeAt(pos);
    const latex: string = node?.attrs.latex ?? '';
    const generation = this.generation;
    const bookmark = this.editor.state.selection.getBookmark();
    const finish = this.options.onBeginEquation?.() ?? (() => {});
    composer ??= new EquationComposer();
    composer.open({ latex, type, finish, apply: (value, nextType) => {
      if (this.destroyed || this.generation !== generation) throw new Error('This block changed while the equation was open. Cancel and reopen it to edit the latest version.');
      this.contentRejected = false;
      let content: JSONContent = { type: nextType, attrs: { latex: value } };
      if (pos !== undefined && node) {
        this.editor.chain().focus().insertContentAt({ from: pos, to: pos + node.nodeSize }, content).run();
        if (this.contentRejected) throw new Error('This equation would exceed the 40,000-character limit for this thought. Cancel and add it to a new thought.');
      }
      else {
        const selection = bookmark.resolve(this.editor.state.doc);
        this.editor.commands.setTextSelection({ from: selection.from, to: selection.to });
        this.editor.chain().focus().insertContent(content).run();
        if (this.contentRejected) throw new Error('This equation would exceed the 40,000-character limit for this thought. Cancel and add it to a new thought.');
        if (nextType === 'blockMath') {
          const state = this.editor.state;
          if (state.selection instanceof NodeSelection && state.selection.node.type.name === 'blockMath') {
            const after = state.selection.to;
            const following = state.doc.nodeAt(after);
            if (following?.isTextblock) this.editor.commands.setTextSelection(after + 1);
            else {
              const paragraph = state.schema.nodes.paragraph;
              if (paragraph) {
                const transaction = state.tr.insert(after, paragraph.create());
                transaction.setSelection(TextSelection.create(transaction.doc, after + 1));
                this.editor.view.dispatch(transaction);
              }
            }
          }
        }
      }
    } }, pos !== undefined);
  }
}
