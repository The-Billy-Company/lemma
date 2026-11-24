// @ts-check
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { initialWorkspace } from '../src/model.ts';
import { editDraft } from '../web/drafts.ts';
import { serializeLocalDrafts } from '../web/local-drafts.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

test('project navigation preserves failed saves and migrates legacy drafts exactly once', { timeout: 40_000 }, async context => {
  const directory = await mkdtemp(join(tmpdir(), 'lemma-projects-e2e-'));
  const workspace = initialWorkspace(); workspace.title = 'Legacy notebook';
  /** @type {import('../src/model.ts').Block} */
  const block = { id: 'note', kind: 'text', title: 'Note', content: 'Original', lean: '', python: '', version: 0 };
  workspace.blocks = [block];
  await writeFile(join(directory, 'workspace.json'), JSON.stringify(workspace));
  const listener = createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', () => resolve(undefined)));
  const address = listener.address(); assert.ok(address && typeof address !== 'string');
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve(undefined)));
  const url = `http://127.0.0.1:${address.port}`;
  const service = spawn(process.execPath, [join(root, 'bin/lemma.mjs'), 'serve'], { cwd: root, env: { ...process.env, LEMMA_DATA_DIR: directory, LEMMA_PORT: String(address.port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  service.stdout.on('data', chunk => { output += String(chunk); });
  service.stderr.on('data', chunk => { output += String(chunk); });
  /** @type {import('playwright').Browser | undefined} */ let browser;
  try {
    const deadline = performance.now() + 10_000;
    while (true) {
      assert.equal(service.exitCode, null, output);
      try { if ((await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(300) })).ok) break; } catch { /* Await this service's listener. */ }
      assert.ok(performance.now() < deadline, output); await delay(25);
    }
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage(); page.setDefaultTimeout(5000);
    const oldKey = `lemma:drafts:${directory}`;
    const serialized = serializeLocalDrafts({ drafts: new Map([[block.id, editDraft(block, undefined, 'content', 'Recovered draft')]]), recoveries: new Map() });
    await page.goto(url);
    await page.evaluate(({ key, value }) => localStorage.setItem(key, value), { key: oldKey, value: serialized });
    const created = await fetch(`${url}/api/projects`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Separate project' }) });
    assert.ok(created.ok); const other = await created.json();
    await page.goto(`${url}/?project=${other.project.id}`);
    await page.locator('body[data-project-open="true"]').waitFor();
    assert.equal(await page.locator('#blocks > .block').count(), 0);
    assert.equal(await page.evaluate(key => localStorage.getItem(key), oldKey), serialized, 'Another project must not claim legacy drafts.');

    await page.goto(`${url}/?project=legacy`);
    await page.waitForFunction(() => document.querySelector('.math-visual .tiptap')?.textContent?.includes('Recovered draft'));
    await page.locator('#save-indicator[data-state="saved"]').waitFor();
    assert.equal(await page.evaluate(key => localStorage.getItem(key), oldKey), null, 'A successful migration must not leave a replayable old draft.');
    const saved = await (await fetch(`${url}/api/state?project=legacy`)).json();
    assert.equal(saved.workspace.blocks[0].content, 'Recovered draft');
    const updated = await fetch(`${url}/api/action?project=legacy`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'update', id: block.id, patch: { content: 'Newer saved content' } }) });
    assert.ok(updated.ok);
    await page.reload();
    await page.waitForFunction(() => document.querySelector('.math-visual .tiptap')?.textContent?.includes('Newer saved content'));
    assert.equal(await page.evaluate(key => localStorage.getItem(key), oldKey), null);

    await page.route('**/api/action?*', route => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Save unavailable' }) }));
    await page.locator('#project-title').fill('Unsaved title');
    await page.locator('#project-home').click();
    await page.locator('#save-indicator[data-state="error"]').waitFor();
    assert.equal(new URL(page.url()).searchParams.get('project'), 'legacy');
    assert.equal(await page.locator('#project-title').inputValue(), 'Unsaved title');
    await page.unroute('**/api/action?*');
    await page.locator('#project-home').click();
    await page.waitForURL(`${url}/`);
    await page.locator('.project-entry[data-project-id="legacy"]').waitFor();
    assert.match(await page.locator('.project-entry[data-project-id="legacy"]').innerText(), /Unsaved title/);
    await page.setViewportSize({ width: 375, height: 812 });
    await page.locator(`.project-entry[data-project-id="${other.project.id}"]`).click();
    await page.locator('body[data-project-open="true"]').waitFor();
    await page.getByRole('button', { name: 'All projects', exact: true }).click();
    await page.waitForURL(`${url}/`);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'The mobile project picker must fit the window.');
  } catch (error) { context.diagnostic(output); throw error; }
  finally {
    await browser?.close();
    if (service.exitCode === null && service.signalCode === null) {
      const closed = new Promise(resolve => service.once('close', resolve)); service.kill('SIGTERM');
      const timer = setTimeout(() => service.kill('SIGKILL'), 3000);
      try { await closed; } finally { clearTimeout(timer); }
    }
    await rm(directory, { recursive: true, force: true });
  }
});
