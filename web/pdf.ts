import { Editor } from '@tiptap/core';
import katex from 'katex';
import type { Workspace, Block, BlockKind } from '../src/model.ts';
import type { JupyterOutput, JupyterRun, JupyterState } from '../src/jupyter-protocol.ts';
import { notebookExtensions, notebookMathMacros } from './markdown.ts';
import 'katex/dist/katex.min.css';

function node<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function renderEquation(target: HTMLElement, source: string, displayMode: boolean): void {
  try { katex.render(source, target, { displayMode, throwOnError: false, trust: false, macros: { ...notebookMathMacros } }); }
  catch { target.textContent = source; }
}

function renderMarkdown(editor: Editor, value: string): HTMLElement {
  editor.commands.setContent(value, { contentType: 'markdown', emitUpdate: false });
  const content = node('div', 'pdf-content');
  // The shared editor schema serializes only the notebook's supported nodes and marks.
  // Math's serialized form carries LaTeX; its editable node view is deliberately omitted.
  content.innerHTML = editor.getHTML();
  for (const equation of content.querySelectorAll<HTMLElement>('[data-type="inline-math"], [data-type="block-math"]')) {
    renderEquation(equation, equation.getAttribute('data-latex') ?? '', equation.dataset.type === 'block-math');
  }
  return content;
}

function sourceBlock(label: string, source: string): HTMLElement {
  const section = node('div', 'pdf-source-section');
  const pre = node('pre', 'pdf-source');
  pre.append(node('code', '', source));
  section.append(node('div', 'pdf-source-label', label), pre);
  return section;
}

function outputText(text: string): string { return text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, ''); }

const richTags = new Set(['P', 'DIV', 'SPAN', 'SECTION', 'ARTICLE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BR', 'HR', 'STRONG', 'B', 'EM', 'I', 'U', 'S', 'SUB', 'SUP', 'PRE', 'CODE', 'BLOCKQUOTE', 'UL', 'OL', 'LI', 'DL', 'DT', 'DD', 'TABLE', 'CAPTION', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'TH', 'TD', 'FIGURE', 'FIGCAPTION']);
const discardedTags = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'META', 'BASE', 'LINK', 'FORM', 'INPUT', 'BUTTON', 'TEXTAREA', 'SELECT', 'SVG', 'MATH', 'TEMPLATE']);

/** Rebuild rich results without scripts, events, styles, remote requests, or active embeds. */
function richOutput(source: string): HTMLElement {
  const parsed = new DOMParser().parseFromString(source, 'text/html');
  const result = node('div', 'pdf-output-html');
  function append(target: HTMLElement, child: Node): void {
    if (child.nodeType === Node.TEXT_NODE) { target.append(document.createTextNode(child.textContent ?? '')); return; }
    if (!(child instanceof Element) || discardedTags.has(child.tagName)) return;
    if (child.tagName === 'IMG') {
      const src = child.getAttribute('src') ?? '';
      if (/^data:image\/(?:png|jpeg);base64,[a-zA-Z0-9+/=\s]+$/.test(src)) {
        const image = node('img', 'pdf-output-image'); image.src = src; image.alt = child.getAttribute('alt') || 'Python cell output'; target.append(image);
      } else if (child.getAttribute('alt')) target.append(document.createTextNode(child.getAttribute('alt')!));
      return;
    }
    const next = richTags.has(child.tagName) ? document.createElement(child.tagName.toLowerCase()) : target;
    if (next !== target) {
      if (child.tagName === 'TD' || child.tagName === 'TH') for (const attribute of ['colspan', 'rowspan']) {
        const value = child.getAttribute(attribute);
        if (value && /^[1-9][0-9]{0,2}$/.test(value)) next.setAttribute(attribute, value);
      }
      target.append(next);
    }
    for (const descendant of child.childNodes) append(next, descendant);
  }
  for (const child of parsed.body.childNodes) append(result, child);
  return result;
}

function appendOutput(target: HTMLElement, output: JupyterOutput): void {
  if (output.output_type === 'stream' || output.output_type === 'error') {
    target.append(node('pre', 'pdf-output', outputText(output.output_type === 'stream' ? output.text : output.traceback.length ? output.traceback.join('\n') : `${output.ename}: ${output.evalue}`)));
    return;
  }
  const data = output.data;
  const imageType = data['image/png'] ? 'image/png' : data['image/jpeg'] ? 'image/jpeg' : undefined;
  if (imageType) {
    const image = node('img', 'pdf-output-image'); image.alt = 'Python cell output'; image.src = `data:${imageType};base64,${data[imageType]}`; target.append(image);
  } else if (data['text/html']) target.append(richOutput(data['text/html']));
  else if (data['text/latex']) {
    const math = node('div', 'pdf-output-math');
    const latex = data['text/latex'].trim().replace(/^(?:\$\$?|\\\[|\\\()/, '').replace(/(?:\$\$?|\\\]|\\\))$/, '');
    renderEquation(math, latex, true); target.append(math);
  } else target.append(node('pre', 'pdf-output', outputText(data['text/plain'] ?? data['application/json'] ?? '[This output format cannot be printed.]')));
}

function resultBlock(workspace: Workspace, jupyter: JupyterState, block: Block, run: JupyterRun): HTMLElement {
  const result = node('div', 'pdf-result');
  const statuses: Record<JupyterRun['status'], string> = { running: 'Running', ok: 'Completed', error: 'Python found an error', interrupted: 'Interrupted', unavailable: 'Python unavailable' };
  const stale = run.source !== (block.python ?? '') || run.revision !== workspace.revision || run.session !== jupyter.session;
  result.append(node('p', 'pdf-result-note', `Python output${run.executionCount === null ? '' : ` [${run.executionCount}]`} · ${statuses[run.status]}${stale ? ' · Out of date; run this cell again to refresh.' : ''}`));
  for (const output of run.outputs) appendOutput(result, output);
  if (run.diagnostics) result.append(node('pre', 'pdf-output', outputText(run.diagnostics)));
  if (!run.outputs.length && !run.diagnostics && run.status === 'ok') result.append(node('p', 'pdf-result-note', 'Executed with no output.'));
  return result;
}

/** A saved project snapshot, independent of the selected tab and editor expansion state. */
export function createProjectDocument(workspace: Workspace, jupyter: JupyterState): HTMLElement {
  const article = node('article', 'project-document');
  const frontmatter = node('header', 'pdf-frontmatter');
  frontmatter.append(node('h1', 'pdf-title', workspace.title));
  article.append(frontmatter);
  const editor = new Editor({ element: document.createElement('div'), editable: false, extensions: notebookExtensions(), content: '' });
  const counts: Record<BlockKind, number> = { text: 0, definition: 0, theorem: 0, example: 0, python: 0 };
  const labels: Partial<Record<BlockKind, string>> = { definition: 'Definition', theorem: 'Statement', example: 'Example' };
  const sectionLabels: string[] = [];
  let titledSections = 0;
  try {
    for (const block of workspace.blocks) {
      const section = node('section', 'pdf-block');
      section.dataset.kind = block.kind; section.dataset.id = block.id;
      const label = labels[block.kind];
      const heading = label ? `${label} ${++counts[block.kind]}${block.title ? `. ${block.title}` : ''}` : block.title;
      if (heading) section.append(node('h2', 'pdf-block-heading', heading));
      if (block.content.trim()) section.append(renderMarkdown(editor, block.content));
      if (block.python?.trim()) section.append(sourceBlock('Python', block.python));
      const run = jupyter.results.find(candidate => candidate.id === block.id);
      if (run) section.append(resultBlock(workspace, jupyter, block, run));
      if (block.lean.trim()) section.append(sourceBlock('Lean', block.lean));
      const hasContent = Boolean(block.content.trim() || block.python?.trim() || block.lean.trim() || run);
      if (heading && hasContent) {
        sectionLabels.push(heading);
        if (block.title.trim()) titledSections++;
      }
      article.append(section);
    }
  } finally { editor.destroy(); }
  if (titledSections >= 8) {
    const contents = node('section', 'pdf-contents');
    const list = node('ol', '');
    for (const label of sectionLabels) list.append(node('li', '', label));
    contents.append(node('h2', 'pdf-contents-heading', 'Contents'), list);
    frontmatter.after(contents);
  }
  if (!workspace.blocks.length) article.append(node('p', 'pdf-empty', 'This project has no notes yet.'));
  return article;
}

/** Fonts and figures must finish loading before the browser or native printer captures them. */
export async function prepareProjectDocument(article: HTMLElement): Promise<void> {
  // Start font loading from the actual laid-out document, including its math fonts.
  article.getBoundingClientRect();
  await document.fonts.ready;
  await Promise.all([...article.querySelectorAll('img')].map(async image => {
    try { await image.decode(); }
    catch { throw new Error('A project figure could not be loaded. Try exporting again after refreshing its Python output.'); }
  }));
  fitDisplayEquations(article);
  await document.fonts.ready;
  fitDisplayEquations(article);
}

function fitDisplayEquations(article: HTMLElement): void {
  for (const equation of article.querySelectorAll<HTMLElement>('[data-type="block-math"], .pdf-output-math')) {
    // Changing font size preserves selectable text and MathML, and lets pagination
    // use the equation's real height. Reset first so another preparation can refit it.
    equation.style.removeProperty('font-size');
    equation.classList.remove('pdf-math-wrap');
    const rendered = equation.querySelector<HTMLElement>('.katex-html');
    if (!rendered) continue;
    const style = getComputedStyle(equation);
    const available = equation.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
    // KaTeX's display wrapper is a full-width block even when its contents overflow.
    // Measure intrinsic content width, then restore its normal centered layout.
    const previousWidth = rendered.style.width;
    rendered.style.width = 'max-content';
    // Both measurements must use layout pixels: the on-screen page preview can
    // be scaled, so its transformed bounding rectangle is not a font-size ratio.
    let width = Math.max(rendered.offsetWidth, rendered.scrollWidth);
    rendered.style.width = previousWidth;
    const chunks = [...rendered.children].filter((child): child is HTMLElement => child instanceof HTMLElement && child.classList.contains('katex-base'));
    if (available > 0 && width > available && chunks.length > 1 && !rendered.querySelector('.katex-tag')) {
      // KaTeX has already separated the expression at valid top-level operators.
      // Keep those chunks intact and let the display wrap before reducing type.
      equation.classList.add('pdf-math-wrap');
      width = Math.max(...chunks.map(chunk => Math.max(chunk.offsetWidth, chunk.scrollWidth)));
    }
    if (available > 0 && width > available) equation.style.fontSize = `${parseFloat(style.fontSize) * available / width * .995}px`;
  }
}
