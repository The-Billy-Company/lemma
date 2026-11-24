// @ts-check
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, webkit } from 'playwright';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const fixtureId = 'pdf-project';
const source = 'print("Result: 42")';
const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';

async function unusedPort() {
  const listener = createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', () => resolve(undefined)));
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve(undefined)));
  return address.port;
}

/** @param {import('node:child_process').ChildProcess} child */
async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const done = new Promise(resolve => child.once('close', resolve));
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
  try { await done; } finally { clearTimeout(timer); }
}

/** @param {() => Promise<boolean>} condition @param {string} message */
async function eventually(condition, message) {
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) {
    if (await condition()) return;
    await delay(30);
  }
  assert.fail(message);
}

/** @param {string} directory */
async function seedProject(directory) {
  const project = join(directory, 'projects', fixtureId);
  await mkdir(project, { recursive: true });
  const block = (/** @type {string} */ id, /** @type {'text'|'definition'|'theorem'|'example'|'python'} */ kind, /** @type {string} */ title, /** @type {string} */ content, lean = '', python = '') => ({ id, kind, title, content, lean, python, version: 1 });
  await writeFile(join(project, 'project.json'), JSON.stringify({ id: fixtureId, createdAt: '2026-11-23T12:00:00.000Z' }));
  await writeFile(join(project, 'workspace.json'), JSON.stringify({
    revision: 1, title: 'Mathematical notebook', events: [], proposals: [], blocks: [
      block('opening-note', 'text', 'The question', 'A **careful** account with inline mathematics $x \\in \\R$.\n\n- A first observation\n- A second observation\n\n> A useful remark.'),
      block('definition', 'definition', 'A quadratic', 'Let $q(x)=x^2+1$.\n\n$$\n\\int_0^1 q(x)\\,dx=\\frac{4}{3}\n$$'),
      block('theorem', 'theorem', 'Positivity', 'For every real $x$, the value of $q(x)$ is positive.', 'theorem identity (n : Nat) : n = n := by rfl'),
      block('example', 'example', 'A calculation', 'At zero, $q(0)=1$.'),
      block('calculation', 'python', 'An experiment', 'An independently reproducible calculation.', '', source),
    ],
  }));
  await writeFile(join(project, 'jupyter.json'), JSON.stringify({
    status: 'idle', session: 'saved-session', diagnostics: '', runningId: null, results: [{
      id: 'calculation', source, revision: 1, session: 'saved-session', status: 'ok', executionCount: 1, diagnostics: '', durationMs: 12,
      outputs: [
        { output_type: 'stream', name: 'stdout', text: '\u001b[32mResult: 42\u001b[0m\n' },
        { output_type: 'display_data', data: { 'text/html': '<table><thead><tr><th>n</th><th>q(n)</th></tr></thead><tbody><tr><td>0</td><td>1</td></tr></tbody></table><script>window.pdfUnsafe=true</script><iframe src="https://example.invalid"></iframe><img src="https://example.invalid/image.png" onerror="window.pdfUnsafe=true"><a href="javascript:alert(1)" onclick="window.pdfUnsafe=true">Unsafe link</a>' } },
        { output_type: 'display_data', data: { 'image/png': pixel } },
      ],
    }],
  }));
}

for (const [name, browserType] of /** @type {const} */ ([['chromium', chromium], ['webkit', webkit]])) {
  test(`${name}: projects export saved mathematics and results through PDF preview`, { timeout: 90_000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), `lemma-pdf-${name}-`));
    await seedProject(directory);
    const port = await unusedPort();
    const url = `http://127.0.0.1:${port}`;
    const env = { ...process.env, LEMMA_DATA_DIR: directory, LEMMA_PORT: String(port), LEMMA_URL: url };
    const service = spawn(process.execPath, [join(root, 'bin/lemma.mjs'), 'serve'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    service.stdout.on('data', chunk => { output += String(chunk); });
    service.stderr.on('data', chunk => { output += String(chunk); });
    /** @type {import('playwright').Browser | undefined} */ let browser;
    /** @type {import('playwright').Page | undefined} */ let page;
    let success = false;
    const state = async () => (await fetch(`${url}/api/state?project=${fixtureId}`)).json();
    const action = async (/** @type {unknown} */ value) => {
      const response = await fetch(`${url}/api/action?project=${fixtureId}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
      assert.equal(response.status, 200, await response.clone().text());
      return response.json();
    };
    try {
      await eventually(async () => {
        assert.equal(service.exitCode, null, output);
        try { return (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(500) })).ok; } catch { return false; }
      }, 'The isolated PDF service must start.');
      browser = await browserType.launch({ headless: true });
      page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
      const currentPage = page;
      /** @type {string[]} */ const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      await page.addInitScript(() => {
        window.print = () => {
          if (document.documentElement.dataset.pdfRejectPrint === 'true') return Promise.reject(new Error('Print unavailable'));
          const printable = document.querySelector('#pdf-print');
          document.documentElement.dataset.pdfPrintCount = String(Number(document.documentElement.dataset.pdfPrintCount ?? 0) + 1);
          document.documentElement.dataset.pdfPrintedTitle = document.title;
          document.documentElement.dataset.pdfPrintedText = printable?.textContent ?? '';
        };
      });
      await page.goto(`${url}/?project=${fixtureId}`);
      await page.locator('.block[data-id="opening-note"] .tiptap').waitFor();
      await page.locator('.block[data-id="opening-note"]').getByRole('button', { name: 'Source', exact: true }).click();
      await page.evaluate(() => {
        const title = /** @type {HTMLTextAreaElement} */ (document.querySelector('#project-title'));
        title.value = 'Pending title included'; title.dispatchEvent(new Event('input', { bubbles: true }));
        const note = /** @type {HTMLTextAreaElement} */ (document.querySelector('.block[data-id="opening-note"] .math-source'));
        note.value = 'The latest **unsaved** note includes $\\frac{a+1}{b}$.\n\n- First item\n- Second item';
        note.dispatchEvent(new Event('input', { bubbles: true }));
        /** @type {HTMLButtonElement} */ (document.querySelector('#export-pdf')).click();
      });
      await page.locator('#pdf-dialog').waitFor({ state: 'visible' });
      await eventually(async () => !(await currentPage.locator('#save-pdf').isDisabled()), 'Images and fonts must finish before printing is enabled.');
      const preview = page.locator('#pdf-preview .project-document');
      assert.equal(await preview.locator('.pdf-title').textContent(), 'Pending title included');
      assert.match(await preview.locator('.pdf-content').first().textContent() ?? '', /latest unsaved note/);
      assert.equal((await state()).workspace.title, 'Pending title included');
      assert.match((await state()).workspace.blocks[0].content, /latest \*\*unsaved\*\* note/);
      assert.deepEqual(await preview.locator('.pdf-block').evaluateAll(blocks => blocks.map(block => /** @type {HTMLElement} */ (block).dataset.id)), ['opening-note', 'definition', 'theorem', 'example', 'calculation']);
      assert.equal(await preview.locator('.katex').count(), 6, 'Inline and display equations must all be typeset.');
      assert.equal(await preview.locator('.katex-error').count(), 0);
      assert.equal(await preview.locator('.pdf-content li').count(), 2);
      assert.match(await preview.locator('.pdf-source').allTextContents().then(parts => parts.join('\n')), /theorem identity/);
      assert.match(await preview.locator('.pdf-source').allTextContents().then(parts => parts.join('\n')), /print\("Result: 42"\)/);
      assert.match(await preview.locator('.pdf-result').textContent() ?? '', /Result: 42/);
      assert.match(await preview.locator('.pdf-result-note').textContent() ?? '', /stale|out of date|earlier/i, 'Saved output from an old kernel must retain its provenance warning.');
      assert.equal(await preview.locator('.pdf-output-html table').count(), 1, 'Rich tabular results must survive export.');
      assert.equal(await preview.locator('script,iframe,object,embed,[onclick],[onerror],[href^="javascript:"]').count(), 0, 'Rich results must remain inert in the main export document.');
      assert.equal(await preview.locator('img[src^="http"]').count(), 0, 'Output export must not fetch arbitrary remote images.');
      assert.equal(await preview.locator('.pdf-output-image').evaluate(image => /** @type {HTMLImageElement} */ (image).complete && /** @type {HTMLImageElement} */ (image).naturalWidth > 0), true);
      assert.equal(await preview.locator('[contenteditable="true"],textarea,button').count(), 0, 'Export must contain document content without editing controls.');
      await page.locator('#save-pdf').click();
      await eventually(async () => (await currentPage.locator('html').getAttribute('data-pdf-print-count')) === '1', 'Save PDF must invoke the platform print action.');
      assert.equal(await page.locator('html').getAttribute('data-pdf-printed-title'), 'Pending title included');
      assert.match(await page.locator('html').getAttribute('data-pdf-printed-text') ?? '', /latest unsaved note/);
      await page.emulateMedia({ media: 'print' });
      assert.equal(await page.locator('#pdf-print').isVisible(), true);
      assert.equal(await page.locator('.app').isVisible(), false, 'Print must omit workspace chrome.');
      const artifacts = process.env.LEMMA_PDF_ARTIFACTS;
      if (artifacts) {
        await mkdir(artifacts, { recursive: true });
        await page.screenshot({ path: join(artifacts, `${name}-print.png`), fullPage: true });
        if (name === 'chromium') await page.pdf({ path: join(artifacts, 'project-export.pdf'), preferCSSPageSize: true, printBackground: true });
      }
      await page.emulateMedia({ media: 'screen' });
      await page.evaluate(() => { document.documentElement.dataset.pdfRejectPrint = 'true'; });
      await page.locator('#save-pdf').click();
      await eventually(async () => (await currentPage.locator('#pdf-error').textContent()) === 'Print unavailable', 'A rejected native print request must report its failure.');
      assert.equal(await page.locator('#pdf-error').isVisible(), true, 'Print errors must remain visible inside the modal preview.');
      assert.equal(await page.locator('#pdf-dialog').isVisible(), true, 'A native print failure must preserve the prepared preview for retry.');
      assert.equal(await page.locator('#pdf-print').count(), 1, 'A native print failure must preserve the printable document.');
      assert.equal(await page.locator('#save-pdf').isDisabled(), false);
      await page.evaluate(() => { delete document.documentElement.dataset.pdfRejectPrint; });
      await page.locator('#close-pdf').click();
      await page.locator('#pdf-dialog').waitFor({ state: 'hidden' });
      await eventually(async () => (await currentPage.locator('#pdf-print').count()) === 0, 'Closing preview must release its print surface.');

      // A failed autosave must block export until the user resolves the conflict.
      /** @type {(() => void) | undefined} */ let releaseSave;
      const heldSave = new Promise(resolve => { releaseSave = () => resolve(undefined); });
      let intercepted = false;
      await page.route('**/api/action?*', async route => {
        const value = route.request().postDataJSON();
        if (!intercepted && value.type === 'update' && value.id === 'opening-note' && value.patch?.content?.includes('Conflicting local draft')) { intercepted = true; await heldSave; }
        await route.continue();
      });
      try {
        await page.locator('.block[data-id="opening-note"] .math-source').fill('Conflicting local draft.');
        await eventually(async () => intercepted, 'The conflict scenario must hold an actual autosave.');
        await action({ type: 'update', id: 'opening-note', patch: { content: 'A collaborator revised this note.' } });
        releaseSave?.();
        const conflict = page.locator('.block[data-id="opening-note"] .edit-conflict');
        await conflict.waitFor();
        await page.locator('#export-pdf').click();
        await eventually(async () => !(await currentPage.locator('#export-pdf').isDisabled()), 'Export must recover after a save conflict.');
        assert.equal(await page.locator('#pdf-dialog').isVisible(), false, 'Export cannot silently publish stale or conflicted saved content.');
        assert.equal(await page.locator('html').getAttribute('data-pdf-print-count'), '1');
        await conflict.getByRole('button', { name: 'Use latest version', exact: true }).click();
      } finally { releaseSave?.(); await page.unroute('**/api/action?*'); }
      await page.locator('#export-pdf').click();
      await page.locator('#pdf-dialog').waitFor({ state: 'visible' });
      assert.match(await page.locator('#pdf-preview .pdf-content').first().textContent() ?? '', /collaborator revised/);
      await page.locator('#close-pdf').click();

      const paragraphs = [
        'A mathematical notebook becomes useful when each observation remains connected to the question that produced it. We record the assumptions before the calculation, identify the quantities that can change, and explain what the answer would mean. This makes the argument readable after the original conversation has ended. A reader should be able to follow the sequence without opening an editor, running a program, or reconstructing an earlier session. The exported pages therefore preserve the order of the investigation and give the prose enough room to explain why each formula belongs in the discussion.',
        'The same care applies when an experiment suggests a stronger statement. A numerical pattern can motivate a conjecture, while a formal argument can establish the precise claim under its stated assumptions. These are complementary parts of the project. Keeping their source and their explanations together lets another reader distinguish an observed result from a proved fact. It also makes later revisions easier to assess: the next collaborator can see which hypothesis changed, which calculation needs to be repeated, and which conclusion still follows from the available evidence. This section develops that connection in the original notebook order.',
      ];
      await action({ type: 'batch', actions: Array.from({ length: 10 }, (_, index) => ({
        type: 'add', kind: 'text', title: `Further observation ${index + 1}`,
        content: `${paragraphs.join('\n\n')}${index === 0 ? `\n\n$$\nS=${Array.from({ length: 45 }, (__, term) => `a_{${term + 1}}`).join('+')}\n$$` : ''}${index === 9 ? '\n\nLAST EXPORTED PARAGRAPH: the complete project reaches this final observation.' : ''}`,
      })) });
      await eventually(async () => (await currentPage.locator('#blocks > .block').count()) === 15, 'All added notes must arrive before opening the long project export.');
      await page.locator('#jupyter-tab').click();
      await page.locator('#export-pdf').click();
      await page.locator('#pdf-dialog').waitFor({ state: 'visible' });
      await eventually(async () => !(await currentPage.locator('#save-pdf').isDisabled()), 'Long project layout and wide equations must finish preparing.');
      const longPreview = page.locator('#pdf-preview .project-document');
      assert.equal(await longPreview.locator('.pdf-frontmatter .pdf-title').textContent(), 'Pending title included');
      assert.deepEqual(await longPreview.locator('.pdf-contents li').allTextContents(), await longPreview.locator('.pdf-block-heading').allTextContents(), 'Long projects must list their sections in notebook order.');
      assert.equal(await longPreview.locator('.pdf-block').count(), 15, 'Export from Jupyter must include every notebook section.');
      assert.match(await longPreview.textContent() ?? '', /LAST EXPORTED PARAGRAPH/);
      const equationBounds = await longPreview.locator('.katex-display .katex-html').evaluateAll(equations => equations.map(equation => {
        const container = equation.closest('[data-type="block-math"], .pdf-output-math');
        const bounds = equation.getBoundingClientRect();
        const available = container?.getBoundingClientRect();
        return { width: bounds.width, available: available?.width ?? 0, scrollWidth: container?.scrollWidth ?? 0, clientWidth: container?.clientWidth ?? 0, fontSize: container ? parseFloat(getComputedStyle(container).fontSize) : 0 };
      }));
      assert.ok(equationBounds.length >= 2, 'The long project must exercise ordinary and overwide display mathematics.');
      for (const equation of equationBounds) {
        assert.ok(equation.width <= equation.available + 1, `Display mathematics must fit the page (${equation.width} > ${equation.available}).`);
        assert.ok(equation.scrollWidth <= equation.clientWidth + 1, `Display mathematics must not overflow the page (${equation.scrollWidth} > ${equation.clientWidth}).`);
        assert.ok(equation.fontSize >= 10, `Long sums must remain legible when formatted across the page (${equation.fontSize}px).`);
      }
      if (artifacts) await page.screenshot({ path: join(artifacts, `${name}-preview.png`), animations: 'disabled' });

      const snapshotText = await longPreview.textContent();
      await action({ type: 'update', id: 'opening-note', patch: { content: 'A NEW COLLABORATOR UPDATE arrived after the PDF preview was prepared.' } });
      await eventually(async () => (await currentPage.locator('.block[data-id="opening-note"] .math-source').inputValue()).includes('NEW COLLABORATOR UPDATE'), 'The app must receive the later edit while the PDF preview is open.');
      assert.equal(await longPreview.textContent(), snapshotText, 'A prepared PDF must remain a consistent snapshot while collaborators edit the project.');
      await page.locator('#save-pdf').click();
      await eventually(async () => (await currentPage.locator('html').getAttribute('data-pdf-print-count')) === '2', 'The complete long project must reach the platform printer.');
      assert.match(await page.locator('html').getAttribute('data-pdf-printed-text') ?? '', /LAST EXPORTED PARAGRAPH/);
      assert.doesNotMatch(await page.locator('html').getAttribute('data-pdf-printed-text') ?? '', /NEW COLLABORATOR UPDATE/);
      if (artifacts) {
        await page.emulateMedia({ media: 'print' });
        await page.screenshot({ path: join(artifacts, `${name}-long-print.png`), fullPage: true });
        if (name === 'chromium') await page.pdf({ path: join(artifacts, 'long-project-export.pdf'), preferCSSPageSize: true, printBackground: true });
        await page.emulateMedia({ media: 'screen' });
      }
      await page.locator('#close-pdf').click();
      await page.locator('#lean-tab').click();
      await page.locator('#export-pdf').click();
      await page.locator('#pdf-dialog').waitFor({ state: 'visible' });
      assert.equal(await page.locator('#pdf-preview .pdf-block').count(), 15, 'Export from Lean must also include the entire project.');
      assert.match(await page.locator('#pdf-preview .pdf-content').first().textContent() ?? '', /NEW COLLABORATOR UPDATE/, 'Reopening export must use the latest saved snapshot.');
      await page.locator('#close-pdf').click();

      const created = await fetch(`${url}/api/projects`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'An empty project' }) });
      assert.equal(created.status, 200);
      const empty = await created.json();
      await page.goto(`${url}/?project=${empty.project.id}`);
      await eventually(async () => (await currentPage.locator('#project-title').inputValue()) === 'An empty project', 'The empty project must load.');
      await page.locator('#export-pdf').click();
      await page.locator('#pdf-dialog').waitFor({ state: 'visible' });
      assert.equal(await page.locator('#pdf-preview .pdf-title').textContent(), 'An empty project');
      assert.equal(await page.locator('#pdf-preview .pdf-block').count(), 0);
      await page.locator('#close-pdf').click();
      assert.deepEqual(errors, [], 'PDF preparation and conflict recovery must not emit browser exceptions.');
      success = true;
    } catch (error) {
      await writeFile(join(directory, 'service.log'), output);
      if (page) await page.screenshot({ path: join(directory, 'failure.png'), fullPage: true }).catch(() => {});
      throw new Error(`PDF workflow failed; retained evidence: ${directory}`, { cause: error });
    } finally {
      await browser?.close();
      await stop(service);
      if (success) await rm(directory, { recursive: true, force: true });
    }
  });
}
