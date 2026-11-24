// @ts-check
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, webkit } from 'playwright';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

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

/** @param {string[]} args @param {NodeJS.ProcessEnv} env @returns {Promise<{code:number|null, stdout:string, stderr:string}>} */
function run(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(root, 'bin/lemma.mjs'), ...args], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', chunk => { stdout += String(chunk); });
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`CLI timed out: ${args.join(' ')}\n${stderr}`)); }, 10_000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

/** @param {string} url @param {import('node:child_process').ChildProcess} child @param {() => string} output */
async function ready(url, child, output) {
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) {
    assert.equal(child.exitCode, null, output());
    try { if ((await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(500) })).ok) return; } catch { /* Await the isolated service. */ }
    await delay(25);
  }
  throw new Error(`The isolated Lemma service did not start.\n${output()}`);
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

/** @param {import('playwright').Page} page @param {string} latex */
async function setEquation(page, latex) {
  await page.locator('#equation-dialog').waitFor({ state: 'visible' });
  await page.locator('#equation-field').evaluate((element, value) => {
    const field = /** @type {import('mathlive').MathfieldElement} */ (element);
    field.setValue(value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  }, latex);
  await page.locator('#equation-save').click();
  await page.locator('#equation-dialog').waitFor({ state: 'hidden' });
}

for (const [name, browserType] of /** @type {const} */ ([['chromium', chromium], ['webkit', webkit]])) {
  test(`${name}: human visual mathematics and external CLI agents share one durable notebook`, { timeout: 120_000 }, async () => {
    const directory = await mkdtemp(join(tmpdir(), `lemma-editor-${name}-`));
    const port = await unusedPort();
    const url = `http://127.0.0.1:${port}`;
    const env = { ...process.env, LEMMA_DATA_DIR: directory, LEMMA_PORT: String(port), LEMMA_URL: url };
    const service = spawn(process.execPath, [join(root, 'bin/lemma.mjs'), 'serve'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    service.stdout.on('data', chunk => { output += String(chunk); });
    service.stderr.on('data', chunk => { output += String(chunk); });
    /** @type {import('playwright').Browser | undefined} */ let browser;
    /** @type {import('playwright').BrowserContext | undefined} */ let context;
    /** @type {import('playwright').Page | undefined} */ let page;
    let success = false;
    /** @param {string[]} args */
    const cli = async args => {
      const result = await run(args, env);
      assert.equal(result.code, 0, `${args.join(' ')}\n${result.stderr}\n${result.stdout}`);
      return result.stdout;
    };
    const state = async () => JSON.parse(await cli(['status', '--json']));
    try {
      await ready(url, service, () => output);
      const project = JSON.parse(await cli(['project', 'create', 'Shared mathematics', '--json'])).project;
      await cli(['add', 'theorem', 'Agent statement', '--content', 'Let $x \\in \\mathbb{R}$. Consider $x^2 \\geq 0$.']);
      browser = await browserType.launch({ headless: true });
      context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
      await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
      page = await context.newPage();
      const currentPage = page;
      /** @type {string[]} */ const errors = [];
      /** @type {string[]} */ const external = [];
      /** @type {string[]} */ const assetFailures = [];
      page.on('pageerror', error => errors.push(error.message));
      page.on('request', request => { if (!request.url().startsWith(`${url}/`) && !request.url().startsWith('data:') && !request.url().startsWith('blob:')) external.push(request.url()); });
      page.on('response', response => {
        if (response.url().startsWith(url) && /^\/(?:app\.(?:js|css)|style\.css|assets\/)/.test(new URL(response.url()).pathname) && response.status() >= 400) assetFailures.push(`${response.status()} ${response.url()}`);
      });
      await page.goto(url);
      await page.locator('#project-landing').waitFor({ state: 'visible' });
      assert.equal(await page.locator('.block').count(), 0, 'The app must launch into the project picker.');
      await page.locator(`.project-entry[data-project-id="${project.id}"]`).click();
      const agent = page.locator('.block[data-id="agent-statement"]');
      await agent.locator('.tiptap').waitFor();
      await eventually(async () => (await agent.locator('.katex').count()) === 2, 'CLI mathematics must render as two editable equations.');

      await page.locator('#add-block').click();
      await page.locator('#new-title').fill('Human mathematics');
      await page.locator('#add-form button[type="submit"]').click();
      const human = page.locator('.block[data-id="human-mathematics"]');
      const editor = human.locator('.tiptap[contenteditable="true"]');
      await editor.fill('A ratio and a matrix: ');
      await editor.press('End');
      await human.getByRole('button', { name: 'Equation', exact: true }).click();
      await page.locator('#symbol-search').fill('fraction');
      await page.getByRole('button', { name: 'Insert fraction', exact: true }).click();
      assert.match(await page.locator('#equation-field').evaluate(element => /** @type {import('mathlive').MathfieldElement} */ (element).value), /\\frac/);
      await setEquation(page, '\\frac{a}{b}');
      await eventually(async () => (await state()).workspace.blocks.find(/** @param {{id:string}} block */ block => block.id === 'human-mathematics')?.content.includes('$\\frac{a}{b}$'), 'Visual equation edits must be readable through the CLI.');

      await human.getByRole('button', { name: 'Display equation', exact: true }).click();
      await setEquation(page, '\\begin{pmatrix}a&b\\\\c&d\\end{pmatrix}');
      await eventually(async () => (await state()).workspace.blocks.find(/** @param {{id:string}} block */ block => block.id === 'human-mathematics')?.content.includes('\\begin{pmatrix}'), 'Display matrices must persist as portable LaTeX.');
      await human.getByRole('button', { name: 'Display equation', exact: true }).click();
      await setEquation(page, 'f(x)=\\begin{cases}x^2&x\\geq 0\\\\-x&x<0\\end{cases}');
      await eventually(async () => (await state()).workspace.blocks.find(/** @param {{id:string}} block */ block => block.id === 'human-mathematics')?.content.includes('\\begin{cases}'), 'Piecewise notation must survive the normal saving path.');

      await human.locator('[data-type="inline-math"]').first().click();
      await setEquation(page, '\\frac{a+1}{b}');
      await eventually(async () => (await state()).workspace.blocks.find(/** @param {{id:string}} block */ block => block.id === 'human-mathematics')?.content.includes('$\\frac{a+1}{b}$'), 'A rendered equation must reopen for visual editing.');
      await human.getByRole('button', { name: 'Source', exact: true }).click();
      const source = human.locator('.math-source');
      const notation = await source.inputValue();
      assert.match(notation, /\\begin\{pmatrix\}/);
      assert.match(notation, /\\begin\{cases\}/);
      await source.fill(`${notation}\n\nAn executable specification can use these definitions.`);
      await human.getByRole('button', { name: 'Visual editor', exact: true }).click();
      await eventually(async () => (await state()).workspace.blocks.find(/** @param {{id:string}} block */ block => block.id === 'human-mathematics')?.content.includes('executable specification'), 'Optional source editing must share the visual editor saving path.');

      const liveContent = 'Revised from the CLI: $\\forall x \\in \\mathbb{R},\\; x^2 \\geq 0$.';
      await cli(['set', 'agent-statement', '--content', liveContent]);
      await eventually(async () => (await agent.locator('[data-type="inline-math"]').getAttribute('data-latex'))?.includes('\\forall') ?? false, 'External CLI edits must arrive live in the existing block.');

      await cli(['propose', 'agent-statement', '--content', 'Proposed revision: $x^2 + 1 > 0$.', '--explanation', 'Make the bound strict.']);
      const pending = (await state()).workspace.proposals.find(/** @param {{status:string}} proposal */ proposal => proposal.status === 'pending');
      assert.ok(pending, 'The CLI must publish a durable pending proposal.');
      const proposal = page.locator(`.proposal[data-proposal-id="${pending.id}"]`);
      await proposal.waitFor();
      await proposal.locator('.tiptap[contenteditable="true"]').fill('Human-reviewed proposal: ');
      await proposal.getByRole('button', { name: 'Equation', exact: true }).click();
      await setEquation(page, 'x^2+2>0');
      await page.reload();
      await proposal.locator('.tiptap[contenteditable="true"]').waitFor();
      assert.match(await proposal.locator('.tiptap[contenteditable="true"]').textContent() ?? '', /Human-reviewed proposal/);
      assert.match(await proposal.locator('[data-type="inline-math"]').last().getAttribute('data-latex') ?? '', /x\^2\+2>0/);
      await proposal.getByRole('button', { name: 'Accept revision', exact: true }).click();
      await eventually(async () => (await state()).workspace.blocks.find(/** @param {{id:string}} block */ block => block.id === 'agent-statement')?.content.includes('x^2+2>0'), 'An edited agent proposal must update its original block.');
      await cli(['propose', 'agent-statement', '--content', 'Reject this proposal.', '--explanation', 'Exercise rejection.']);
      const rejected = (await state()).workspace.proposals.find(/** @param {{status:string}} proposal */ proposal => proposal.status === 'pending');
      assert.ok(rejected);
      await page.locator(`.proposal[data-proposal-id="${rejected.id}"]`).getByRole('button', { name: 'Reject', exact: true }).click();
      await eventually(async () => (await state()).workspace.proposals.find(/** @param {{id:string}} proposal */ proposal => proposal.id === rejected.id)?.status === 'rejected', 'Rejecting a proposal must persist its resolution.');

      await cli(['propose', 'agent-statement', '--content', 'A proposal with authored formal source.', '--lean', 'theorem recovered_identity (n : Nat) : n = n := by rfl', '--explanation', 'Exercise remote resolution while a local revision is being written.']);
      const remotelyResolved = (await state()).workspace.proposals.find(/** @param {{status:string}} proposal */ proposal => proposal.status === 'pending');
      assert.ok(remotelyResolved);
      const remoteProposal = page.locator(`.proposal[data-proposal-id="${remotelyResolved.id}"]`);
      await remoteProposal.locator('.tiptap[contenteditable="true"]').fill('Preserve my local mathematical revision after remote rejection.');
      await cli(['reject', remotelyResolved.id]);
      const recoveredRevision = page.locator(`[data-recovery-id="${remotelyResolved.id}-revision"]`);
      await recoveredRevision.waitFor();
      assert.match(await recoveredRevision.getByRole('textbox', { name: 'Recovered draft text', exact: true }).inputValue(), /Preserve my local/);
      page.once('dialog', dialog => { void dialog.accept(); });
      await page.reload();
      await recoveredRevision.waitFor();
      await recoveredRevision.getByRole('button', { name: 'Restore as new block', exact: true }).click();
      await eventually(async () => (await state()).workspace.blocks.some(/** @param {{id:string,content:string}} block */ block => block.id !== 'agent-statement' && block.content.includes('Preserve my local')), 'A remotely resolved local proposal must survive reload and restore.');
      const restoredState = await state();
      const restored = restoredState.workspace.blocks.find(/** @param {{content:string}} block */ block => block.content.includes('Preserve my local'));
      assert.equal(restoredState.conversions.find(/** @param {{id:string}} conversion */ conversion => conversion.id === restored.id)?.correspondence, 'unreviewed', 'Restoring edited mathematics must not silently renew authored proof correspondence.');
      await cli(['remove', restored.id]);

      const before = await state();
      await cli(['set', 'agent-statement', '--content', 'Latest external version: $x^2+3>0$.']);
      const stale = await run(['set', 'agent-statement', '--content', 'Stale external edit.', '--if-revision', String(before.workspace.revision)], env);
      assert.notEqual(stale.code, 0, 'A stale CLI writer must not overwrite a later revision.');
      assert.match(stale.stderr + stale.stdout, /conflict|changed|revision/i);
      assert.equal((await state()).workspace.blocks.find(/** @param {{id:string}} block */ block => block.id === 'agent-statement')?.content, 'Latest external version: $x^2+3>0$.');

      /** @type {(() => void) | undefined} */ let releaseSave;
      const heldSave = new Promise(resolve => { releaseSave = () => resolve(undefined); });
      let intercepted = false;
      await page.route('**/api/action?*', async route => {
        const action = route.request().postDataJSON();
        if (!intercepted && action.type === 'update' && action.id === 'agent-statement' && action.patch?.content?.includes('My in-progress')) {
          intercepted = true;
          await heldSave;
        }
        await route.continue();
      });
      try {
        await agent.locator('.tiptap[contenteditable="true"]').fill('My in-progress mathematical edit.');
        await eventually(async () => intercepted, 'The browser must submit the local draft through its normal autosave path.');
        await cli(['set', 'agent-statement', '--content', 'Competing CLI revision: $x^2+4>0$.']);
        releaseSave?.();
        const conflict = agent.locator('.edit-conflict');
        await conflict.waitFor();
        assert.match(await agent.locator('.tiptap[contenteditable="true"]').first().textContent() ?? '', /My in-progress/);
        await conflict.getByRole('button', { name: 'Use latest version', exact: true }).click();
        await eventually(async () => (await agent.locator('.tiptap').first().textContent())?.includes('Competing CLI revision') ?? false, 'Conflict recovery must explicitly adopt the chosen version.');
        assert.equal((await state()).workspace.blocks.find(/** @param {{id:string}} block */ block => block.id === 'agent-statement')?.content, 'Competing CLI revision: $x^2+4>0$.');
      } finally {
        releaseSave?.();
        await page.unroute('**/api/action?*');
      }

      /** @type {(() => void) | undefined} */ let releaseOverwrite;
      const heldOverwrite = new Promise(resolve => { releaseOverwrite = () => resolve(undefined); });
      let overwriteIntercepted = false;
      await page.route('**/api/action?*', async route => {
        const action = route.request().postDataJSON();
        if (!overwriteIntercepted && action.type === 'update' && action.id === 'agent-statement' && action.patch?.content?.includes('Keep this explicitly chosen local revision')) {
          overwriteIntercepted = true; await heldOverwrite;
        }
        await route.continue();
      });
      try {
        await agent.locator('.tiptap[contenteditable="true"]').fill('Keep this explicitly chosen local revision.');
        await eventually(async () => overwriteIntercepted, 'The overwrite test must hold the normal guarded autosave.');
        await cli(['set', 'agent-statement', '--content', 'Another competing CLI revision.']);
        releaseOverwrite?.();
        const conflict = agent.locator('.edit-conflict');
        await conflict.waitFor();
        await conflict.getByRole('button', { name: 'Keep my version', exact: true }).click();
        await eventually(async () => (await state()).workspace.blocks.find(/** @param {{id:string}} block */ block => block.id === 'agent-statement')?.content.includes('Keep this explicitly chosen local revision'), 'Keeping the local revision must explicitly save against the current remote value.');
      } finally {
        releaseOverwrite?.(); await page.unroute('**/api/action?*');
      }

      let failedSave = false;
      await page.route('**/api/action?*', async route => {
        const action = route.request().postDataJSON();
        if (action.type === 'update' && action.id === 'agent-statement' && action.patch?.content?.includes('Recover this local mathematics')) {
          failedSave = true;
          await route.abort('failed');
        } else await route.continue();
      });
      await agent.locator('.tiptap[contenteditable="true"]').fill('Recover this local mathematics after an interrupted save.');
      await eventually(async () => failedSave, 'The test must exercise a real failed autosave.');
      await eventually(async () => (await currentPage.locator('#saved-state').textContent())?.includes('Could not save') ?? false, 'A failed save must remain visible.');
      page.once('dialog', dialog => { void dialog.accept(); });
      await page.reload();
      await agent.locator('.tiptap[contenteditable="true"]').waitFor();
      assert.match(await agent.locator('.tiptap[contenteditable="true"]').textContent() ?? '', /Recover this local mathematics/);
      await page.unroute('**/api/action?*');
      await agent.locator('.tiptap[contenteditable="true"]').press('End');
      await page.keyboard.insertText(' Confirmed.');
      await eventually(async () => (await state()).workspace.blocks.find(/** @param {{id:string}} block */ block => block.id === 'agent-statement')?.content.includes('Confirmed.'), 'A recovered local draft must save normally when the connection is restored.');

      await cli(['set', 'agent-statement', '--lean', 'theorem before_flush (n : Nat) : n = n := by rfl']);
      await eventually(async () => !(await currentPage.locator('#check-lean').isDisabled()), 'Saved formal source must enable the Lean check action.');
      let checkedSavedEdits = false;
      await page.route('**/api/check?*', async route => {
        const snapshot = await state();
        assert.equal(snapshot.workspace.title, 'All pending edits');
        assert.equal(snapshot.workspace.blocks.find(/** @param {{id:string}} block */ block => block.id === 'agent-statement')?.lean, 'theorem first_flush (n : Nat) : n = n := by rfl');
        assert.equal(snapshot.workspace.blocks.find(/** @param {{id:string}} block */ block => block.id === 'human-mathematics')?.lean, 'theorem second_flush (n : Nat) : n = n := by rfl');
        checkedSavedEdits = true;
        await route.fulfill({ json: snapshot });
      });
      try {
        await page.evaluate(() => {
          for (const [selector, value] of /** @type {[string, string][]} */ ([
            ['#project-title', 'All pending edits'],
            ['.block[data-id="agent-statement"] .lean-editor', 'theorem first_flush (n : Nat) : n = n := by rfl'],
            ['.block[data-id="human-mathematics"] .lean-editor', 'theorem second_flush (n : Nat) : n = n := by rfl'],
          ])) {
            const field = /** @type {HTMLTextAreaElement} */ (document.querySelector(selector));
            field.value = value; field.dispatchEvent(new Event('input', { bubbles: true }));
          }
          /** @type {HTMLButtonElement} */ (document.querySelector('#check-lean')).click();
        });
        await eventually(async () => checkedSavedEdits, 'Save and check must flush multiple formal drafts and the title without conflicting with its own writes.');
      } finally { await page.unroute('**/api/check?*'); }

      /** @type {(() => void) | undefined} */ let releaseTitleSave;
      const heldTitleSave = new Promise(resolve => { releaseTitleSave = () => resolve(undefined); });
      let titleSaveIntercepted = false, checkedPendingEdits = false;
      await page.route('**/api/action?*', async route => {
        if (route.request().postDataJSON().type === 'title') { titleSaveIntercepted = true; await heldTitleSave; }
        await route.continue();
      });
      await page.route('**/api/check?*', async route => {
        const snapshot = await state();
        assert.equal(snapshot.workspace.title, 'An already-saving title');
        assert.equal(snapshot.workspace.blocks.find(/** @param {{id:string}} block */ block => block.id === 'human-mathematics')?.lean, 'theorem pending_flush (n : Nat) : n = n := by rfl');
        checkedPendingEdits = true;
        await route.fulfill({ json: snapshot });
      });
      try {
        await page.evaluate(() => {
          const title = /** @type {HTMLTextAreaElement} */ (document.querySelector('#project-title'));
          title.value = 'An already-saving title';
          title.dispatchEvent(new Event('input', { bubbles: true }));
          title.dispatchEvent(new Event('change', { bubbles: true }));
        });
        await eventually(async () => titleSaveIntercepted, 'The test must hold a title save that has already started.');
        await page.evaluate(() => {
          const source = /** @type {HTMLTextAreaElement} */ (document.querySelector('.block[data-id="human-mathematics"] .lean-editor'));
          source.value = 'theorem pending_flush (n : Nat) : n = n := by rfl';
          source.dispatchEvent(new Event('input', { bubbles: true }));
          /** @type {HTMLButtonElement} */ (document.querySelector('#check-lean')).click();
        });
        releaseTitleSave?.();
        await eventually(async () => checkedPendingEdits, 'Save and check must await an active title save before starting another revision-guarded write.');
      } finally {
        releaseTitleSave?.(); await page.unroute('**/api/action?*'); await page.unroute('**/api/check?*');
      }

      await cli(['add', 'text', 'Limit guard', '--content', 'A valid saved thought.']);
      const limitBlock = page.locator('.block[data-id="limit-guard"]');
      const limitEditor = limitBlock.locator('.tiptap[contenteditable="true"]');
      await limitEditor.waitFor();
      await limitEditor.evaluate(element => {
        const data = new DataTransfer(); data.setData('text/plain', `${'x'.repeat(40_001)}\n`);
        element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
      });
      await limitBlock.locator('.editor-status').waitFor();
      assert.equal(await limitEditor.textContent(), 'A valid saved thought.');
      assert.equal((await state()).workspace.blocks.find(/** @param {{id:string}} block */ block => block.id === 'limit-guard')?.content, 'A valid saved thought.', 'Oversized paste must not replace a valid persisted thought.');
      const nearLimit = 'n'.repeat(39_990);
      await cli(['set', 'limit-guard', '--content', nearLimit]);
      await eventually(async () => (await limitEditor.textContent()) === nearLimit, 'The limit test must use the actual CLI-saved near-limit document.');
      await limitBlock.getByRole('button', { name: 'Equation', exact: true }).click();
      await page.locator('#equation-field').evaluate(element => {
        const field = /** @type {import('mathlive').MathfieldElement} */ (element);
        field.setValue('y^{123456789012345678901234567890}');
        field.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await page.locator('#equation-save').click();
      assert.equal(await page.locator('#equation-dialog').isVisible(), true, 'An equation that exceeds the document limit must keep the composer open.');
      assert.match(await page.locator('#equation-status').textContent() ?? '', /40,000-character limit/);
      await page.locator('#equation-cancel').click();
      assert.equal(await limitEditor.textContent(), nearLimit);
      await limitBlock.getByRole('button', { name: 'Source', exact: true }).click();
      await limitBlock.locator('.math-source').evaluate(element => {
        const field = /** @type {HTMLTextAreaElement} */ (element);
        field.value = 'z'.repeat(40_001); field.dispatchEvent(new Event('input', { bubbles: true }));
      });
      assert.equal(await limitBlock.locator('.math-source').inputValue(), nearLimit, 'Synthetic oversized source input must restore the last valid document.');
      await page.reload();
      await limitEditor.waitFor();
      assert.equal(await limitEditor.textContent(), nearLimit, 'A rejected oversized change must leave a recoverable valid document on reload.');
      await cli(['remove', 'limit-guard']);

      await page.reload();
      await currentPage.locator('.block[data-id="human-mathematics"] .tiptap').waitFor();
      await eventually(async () => (await currentPage.locator('.block[data-id="human-mathematics"] .katex').count()) === 3, 'Reload must retain the fraction, matrix, and piecewise expression.');
      const persisted = JSON.parse(await readFile(join(directory, 'projects', project.id, 'workspace.json'), 'utf8'));
      assert.equal(persisted.blocks.find(/** @param {{id:string}} block */ block => block.id === 'human-mathematics')?.content, (await state()).workspace.blocks.find(/** @param {{id:string}} block */ block => block.id === 'human-mathematics')?.content);
      await page.evaluate(() => document.fonts.ready);
      assert.deepEqual(errors, [], 'The real app must not emit browser exceptions.');
      assert.deepEqual(external, [], 'All editor scripts, styles, and fonts must load locally.');
      assert.deepEqual(assetFailures, [], 'Bundled editor assets must all be available.');
      const screenshots = process.env.LEMMA_E2E_SCREENSHOTS;
      if (screenshots) {
        await mkdir(screenshots, { recursive: true });
        await cli(['propose', 'human-mathematics', '--content', 'Let $a,b,c,d \\in \\mathbb{R}$ and assume $b \\ne 0$.\n\nThe ratio $\\frac{a+1}{b}$ and matrix\n\n$$\n\\begin{pmatrix}a&b\\\\c&d\\end{pmatrix}\n$$\n\nnow have explicit domains.', '--explanation', 'State the domain and the nonzero denominator before turning this mathematics into a program.']);
        await page.locator('.proposal .tiptap[contenteditable="true"]').waitFor();
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.screenshot({ path: join(screenshots, `${name}-desktop.png`), fullPage: true, animations: 'disabled' });
        await human.getByRole('button', { name: 'Equation', exact: true }).click();
        await page.locator('#symbol-search').fill('fraction');
        await page.screenshot({ path: join(screenshots, `${name}-equation-desktop.png`), animations: 'disabled' });
        await page.locator('#equation-cancel').click();
        await page.setViewportSize({ width: 375, height: 844 });
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.screenshot({ path: join(screenshots, `${name}-narrow.png`), fullPage: true, animations: 'disabled' });
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'The notebook must fit a narrow viewport.');
        await human.getByRole('button', { name: 'Equation', exact: true }).click();
        await page.locator('#symbol-search').fill('integral');
        await page.screenshot({ path: join(screenshots, `${name}-equation-narrow.png`), animations: 'disabled' });
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'The equation composer must fit a narrow viewport.');
        await page.locator('#equation-cancel').click();
      }
      await page.locator('[data-project-home]:visible').first().click();
      await page.locator('#project-landing').waitFor({ state: 'visible' });
      if (screenshots) await page.screenshot({ path: join(screenshots, `${name}-projects.png`), fullPage: true, animations: 'disabled' });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'The project picker must fit the viewport.');
      await page.locator('#new-project-button').click();
      await page.locator('#create-project-name').fill('A second project');
      await page.locator('#create-project-form button[type="submit"]').click();
      await page.locator('[data-project-home]:visible').first().waitFor({ state: 'visible' });
      const secondId = new URL(page.url()).searchParams.get('project');
      assert.ok(secondId && secondId !== project.id);
      assert.equal(await page.locator('.block').count(), 0, 'New app projects must start empty.');
      assert.equal((await state()).project.id, project.id, 'Opening an app project must preserve the remembered CLI selection.');
      await page.locator('#add-block').click();
      await page.locator('#new-title').fill('Human mathematics');
      await page.locator('#add-form button[type="submit"]').click();
      const secondEditor = page.locator('.block[data-id="human-mathematics"] .tiptap[contenteditable="true"]');
      await secondEditor.fill('This belongs only to the second project.');
      await page.locator('[data-project-home]:visible').first().click();
      await page.locator('#project-landing').waitFor({ state: 'visible' });
      const secondState = JSON.parse(await cli(['status', '--project', secondId, '--json']));
      assert.equal(secondState.workspace.blocks[0]?.content.trim(), 'This belongs only to the second project.', 'Leaving a project must flush pending editor saves.');
      await page.locator(`.project-entry[data-project-id="${project.id}"]`).click();
      await page.locator('.block[data-id="human-mathematics"] .tiptap').waitFor();
      assert.ok(!(await state()).workspace.blocks.some(/** @param {{content:string}} block */ block => block.content.includes('This belongs only')), 'Identical block IDs across projects must retain independent content.');
      assert.ok(!(await page.locator('.block[data-id="human-mathematics"]').textContent())?.includes('This belongs only'), 'Project drafts must stay scoped when switching.');
      assert.deepEqual(errors, [], 'Project navigation must not emit browser exceptions.');
      success = true;
    } catch (error) {
      await writeFile(join(directory, 'service.log'), output);
      if (page) await page.screenshot({ path: join(directory, 'failure.png'), fullPage: true }).catch(() => {});
      if (context) await context.tracing.stop({ path: join(directory, 'trace.zip') }).catch(() => {});
      throw new Error(`Browser workflow failed; retained evidence: ${directory}`, { cause: error });
    } finally {
      await browser?.close();
      await stop(service);
      if (success) await rm(directory, { recursive: true, force: true });
    }
  });
}
