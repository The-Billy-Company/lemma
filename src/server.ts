import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { stripTypeScriptTypes } from 'node:module';
import { generateLean, compileWorkspace, checkLean, inspectLeanEnvironment, type LeanEnvironment } from './lean.ts';
import { initialWorkspace, parseWorkspace, parseAction, parseCheckRequest, applyAction, ConflictError, RevisionConflict, type Workspace } from './model.ts';
import { packageRoot as root, runtimeRoot, dataDirectory as data } from './runtime.ts';
import { JupyterKernel, inspectJupyterEnvironment } from './jupyter.ts';
import { emptyJupyterState, parseJupyterState, type JupyterState, type JupyterRun, type JupyterEnvironment } from './jupyter-protocol.ts';
import { serveEditorAsset } from './assets.ts';

const port = Number(process.env.LEMMA_PORT ?? 4317);
const desktopOwned = process.env.LEMMA_DESKTOP === '1';
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('LEMMA_PORT must be an integer from 1024 to 65535.');
let workspace: Workspace;
try {
  workspace = parseWorkspace(JSON.parse(await readFile(join(data, 'workspace.json'), 'utf8')));
} catch (error) {
  if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  workspace = initialWorkspace();
}

interface Proof {
  status: 'idle' | 'checking' | 'verified' | 'failed' | 'unavailable';
  revision: number;
  diagnostics: string;
  durationMs: number;
  version: string | null;
}
interface Health {
  application: 'lemma';
  protocolVersion: 1;
  workspaceRoot: string;
  dataDirectory: string;
  pid: number;
}
let proof: Proof = { status: 'idle', revision: workspace.revision, diagnostics: '', durationMs: 0, version: null };
const clients = new Set<ServerResponse>();
let pendingCheck: ReturnType<typeof setTimeout> | undefined;
interface Verification {
  revision: number;
  controller: AbortController;
  promise: Promise<void>;
}
let runningCheck: Verification | undefined;
let queue: Promise<void> = Promise.resolve();
let closing = false;
let ready = false;
let heartbeat: ReturnType<typeof setInterval> | undefined;
const lifetime = new AbortController();
let environmentRequest: Promise<LeanEnvironment> | undefined;
let jupyterEnvironmentRequest: Promise<JupyterEnvironment> | undefined;
const jupyterKernel = new JupyterKernel(data);
let jupyter: JupyterState = emptyJupyterState();
try {
  jupyter = parseJupyterState(JSON.parse(await readFile(join(data, 'jupyter.json'), 'utf8')));
  jupyter.status = 'stopped'; jupyter.session = null; jupyter.runningId = null;
  jupyter.results = jupyter.results.filter(run => workspace.blocks.some(block => block.id === run.id));
  for (const run of jupyter.results) if (run.status === 'running') { run.status = 'interrupted'; run.diagnostics = 'The service stopped before this execution finished.'; }
} catch (error) {
  if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) jupyter.diagnostics = `Saved Jupyter results could not be loaded: ${error instanceof Error ? error.message : 'Invalid results.'}`;
}
let runningJupyter: Promise<void> | undefined;
let restartingJupyter: Promise<void> | undefined;
let jupyterCancelled = false;
let jupyterPersistence: Promise<void> = Promise.resolve();

function jupyterEnvironment(): Promise<JupyterEnvironment> {
  if (jupyterEnvironmentRequest) return jupyterEnvironmentRequest;
  const request = inspectJupyterEnvironment(lifetime.signal);
  jupyterEnvironmentRequest = request;
  void request.finally(() => { if (jupyterEnvironmentRequest === request) jupyterEnvironmentRequest = undefined; }).catch(() => {});
  return request;
}

function persistJupyter(): Promise<void> {
  // Retain bounded recent results independently of source revisions and Lean checks.
  for (const run of jupyter.results) {
    if (JSON.stringify(jupyter.results).length <= 8_000_000) break;
    if (!run.outputs.length) continue;
    run.outputs = [];
    run.diagnostics = 'Earlier outputs were cleared to keep saved results bounded. Run this cell again to reproduce them.';
  }
  const source = JSON.stringify(jupyter) + '\n';
  const job = jupyterPersistence.then(async () => {
    await writeFile(join(data, 'jupyter.json.tmp'), source);
    await rename(join(data, 'jupyter.json.tmp'), join(data, 'jupyter.json'));
  });
  jupyterPersistence = job.catch(() => {});
  return job;
}

async function executeJupyter(blocks: { id: string; source: string }[], revision: number): Promise<void> {
  jupyterCancelled = false;
  if (!jupyterKernel.alive) jupyter.session = null;
  jupyter.status = 'busy'; jupyter.diagnostics = ''; jupyter.session ??= randomUUID();
  const session = jupyter.session;
  const ids = new Set(blocks.map(block => block.id));
  jupyter.results = jupyter.results.filter(run => !ids.has(run.id));
  broadcast();
  try {
    for (const block of blocks) {
      if (closing || jupyterCancelled || workspace.revision !== revision) break;
      const run: JupyterRun = { ...block, revision, session, status: 'running', outputs: [], executionCount: null, diagnostics: '', durationMs: 0 };
      jupyter.runningId = block.id; jupyter.results.push(run); broadcast();
      const result = await jupyterKernel.execute(block.source, (outputs, executionCount) => {
        run.outputs = outputs; run.executionCount = executionCount;
        if (!closing) broadcast();
      }).catch((error: unknown) => ({ status: 'unavailable' as const, outputs: run.outputs, executionCount: run.executionCount, durationMs: 0, diagnostics: error instanceof Error ? error.message : 'Jupyter execution failed.' }));
      Object.assign(run, result);
      run.diagnostics = run.diagnostics.slice(0, 16_000);
      if (!jupyterKernel.alive) { jupyter.session = null; jupyter.status = 'stopped'; }
      if (result.status === 'unavailable') { jupyter.status = 'unavailable'; jupyter.session = null; jupyter.diagnostics = result.diagnostics; }
      if (!closing) broadcast();
      if (result.status !== 'ok') break;
    }
  } finally {
    jupyter.runningId = null;
    if (jupyter.status === 'busy') jupyter.status = 'idle';
    try { await persistJupyter(); }
    catch (error) { jupyter.diagnostics = `Could not save Jupyter outputs: ${error instanceof Error ? error.message : 'Persistence failed.'}`; throw error; }
    finally { if (!closing) broadcast(); }
  }
}

function interruptJupyter(): void { jupyterCancelled = true; jupyterKernel.interrupt(); }
function restartJupyter(): Promise<void> {
  if (restartingJupyter) return restartingJupyter;
  interruptJupyter();
  const operation = (async () => {
    try { await jupyterKernel.restart(); }
    finally {
      await runningJupyter?.catch(() => {});
      jupyter.status = 'stopped'; jupyter.session = null; jupyter.runningId = null; jupyter.diagnostics = '';
      try { await persistJupyter(); }
      finally { if (!closing) broadcast(); }
    }
  })();
  restartingJupyter = operation;
  void operation.finally(() => { if (restartingJupyter === operation) restartingJupyter = undefined; }).catch(() => {});
  return operation;
}

function environment(): Promise<LeanEnvironment> {
  if (environmentRequest) return environmentRequest;
  const request = inspectLeanEnvironment(lifetime.signal);
  environmentRequest = request;
  void request.finally(() => { if (environmentRequest === request) environmentRequest = undefined; }).catch(() => {});
  return request;
}

function snapshot() {
  const compiled = compileWorkspace(workspace);
  return { workspace, proof, leanSource: compiled.source, conversions: compiled.blocks, jupyter };
}

function broadcast(): void {
  const payload = `data: ${JSON.stringify(snapshot())}\n\n`;
  const backlogLimit = Math.max(1_048_576, Buffer.byteLength(payload) * 2);
  for (const client of clients) {
    if (client.writableLength > backlogLimit || client.destroyed) { client.destroy(); clients.delete(client); }
    else client.write(payload);
  }
}

async function persist(candidate: Workspace): Promise<void> {
  await writeFile(join(data, 'Workspace.lean.tmp'), generateLean(candidate));
  await rename(join(data, 'Workspace.lean.tmp'), join(data, 'Workspace.lean'));
  await writeFile(join(data, 'workspace.json.tmp'), JSON.stringify(candidate, null, 2) + '\n');
  await rename(join(data, 'workspace.json.tmp'), join(data, 'workspace.json'));
}

function verify(): Promise<void> {
  if (closing) return Promise.resolve();
  if (pendingCheck) clearTimeout(pendingCheck);
  pendingCheck = undefined;
  const revision = workspace.revision;
  if (runningCheck?.revision === revision && !runningCheck.controller.signal.aborted) return runningCheck.promise;
  runningCheck?.controller.abort();
  const controller = new AbortController();
  const source = generateLean(workspace);
  proof = { status: 'checking', revision, diagnostics: '', durationMs: 0, version: null };
  broadcast();
  const promise = (async (): Promise<void> => {
    try {
      const result = await checkLean(source, data, controller.signal);
      if (closing || controller.signal.aborted || workspace.revision !== revision) return;
      proof = { ...result, revision };
      broadcast();
    } catch (error) {
      if (closing || controller.signal.aborted || workspace.revision !== revision) return;
      proof = { status: 'failed', revision, diagnostics: error instanceof Error ? error.message : 'Lean check failed.', durationMs: 0, version: null };
      broadcast();
    } finally {
      if (runningCheck?.controller === controller) runningCheck = undefined;
    }
  })();
  runningCheck = { revision, controller, promise };
  return promise;
}

function scheduleCheck(): void {
  if (closing) return;
  if (pendingCheck) clearTimeout(pendingCheck);
  runningCheck?.controller.abort();
  proof = { status: 'idle', revision: workspace.revision, diagnostics: '', durationMs: 0, version: proof.version };
  if (!compileWorkspace(workspace).autoCheck) return;
  pendingCheck = setTimeout(() => { void verify(); }, 550);
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

async function body(request: IncomingMessage): Promise<unknown> {
  if (!request.headers['content-type']?.startsWith('application/json')) throw new Error('Use application/json.');
  let length = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    length += buffer.length;
    if (length > 524_288) throw new Error('Request exceeds 512 KiB.');
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const server = createServer((request, response) => {
  void handle(request, response).catch((error: unknown) => {
    if (!response.headersSent) {
      if (error instanceof RevisionConflict) sendJson(response, 409, { error: error.message, code: 'revision_conflict', expectedRevision: error.expectedRevision, currentRevision: error.currentRevision });
      else if (error instanceof ConflictError) sendJson(response, 409, { error: error.message, code: 'conflict' });
      else sendJson(response, 400, { error: error instanceof Error ? error.message : 'Invalid request.' });
    }
    else response.end();
  });
});

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (!ready || closing) { sendJson(response, 503, { error: 'Workspace is starting or shutting down.' }); return; }
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  if (!request.headers.host || !allowedHosts.has(request.headers.host)) { sendJson(response, 403, { error: 'Local connections only.' }); return; }
  const origin = request.headers.origin;
  if (origin && !new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]).has(origin)) { sendJson(response, 403, { error: 'This workspace accepts its own origin only.' }); return; }
  const path = new URL(request.url ?? '/', `http://127.0.0.1:${port}`).pathname;
  if (request.method === 'GET' && path === '/api/health') {
    const health: Health = { application: 'lemma', protocolVersion: 1, workspaceRoot: root, dataDirectory: data, pid: process.pid };
    sendJson(response, 200, health); return;
  }
  if (request.method === 'GET' && path === '/api/state') { sendJson(response, 200, snapshot()); return; }
  if (request.method === 'GET' && path === '/api/lean/environment') { sendJson(response, 200, await environment()); return; }
  if (request.method === 'GET' && path === '/api/jupyter/environment') { sendJson(response, 200, await jupyterEnvironment()); return; }
  if (request.method === 'GET' && path === '/api/jupyter') { sendJson(response, 200, jupyter); return; }
  if (request.method === 'GET' && path === '/api/lean') {
    response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Disposition': 'attachment; filename="Workspace.lean"' });
    response.end(generateLean(workspace)); return;
  }
  if (request.method === 'GET' && path === '/api/events') {
    if (clients.size >= 24) { sendJson(response, 429, { error: 'Too many live viewers.' }); return; }
    response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
    response.write(`data: ${JSON.stringify(snapshot())}\n\n`);
    clients.add(response);
    response.once('close', () => clients.delete(response));
    return;
  }
  if (request.method === 'POST' && path === '/api/action') {
    const action = parseAction(await body(request));
    const job = queue.then(async () => {
      if (closing) { sendJson(response, 503, { error: 'Workspace is shutting down.' }); return; }
      const candidate = applyAction(workspace, action);
      const resets = action.type === 'reset' || (action.type === 'batch' && action.actions.some(item => item.type === 'reset'));
      await persist(candidate);
      workspace = candidate;
      const count = jupyter.results.length;
      jupyter.results = resets ? [] : jupyter.results.filter(run => workspace.blocks.some(block => block.id === run.id));
      scheduleCheck();
      // Kernel cleanup follows the durable source commit. A rejected transaction
      // must preserve the current session, and a saved edit stays successful if
      // cleanup cannot persist its independent execution state.
      if (resets) {
        try { await restartJupyter(); }
        catch (error) { jupyter.diagnostics = `Workspace saved, but Jupyter could not restart: ${error instanceof Error ? error.message : 'Restart failed.'}`; }
      }
      if (count !== jupyter.results.length) {
        try { await persistJupyter(); }
        catch (error) { jupyter.diagnostics = `Could not save Jupyter outputs: ${error instanceof Error ? error.message : 'Persistence failed.'}`; }
      }
      if (closing) return;
      broadcast();
      sendJson(response, 200, snapshot());
    });
    queue = job.catch(() => {});
    await job; return;
  }
  if (request.method === 'POST' && path.startsWith('/api/jupyter/')) {
    const value = await body(request);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Jupyter request must be an object.');
    const input = value as Record<string, unknown>;
    if (path === '/api/jupyter/interrupt' || path === '/api/jupyter/restart') {
      if (Object.keys(input).length) throw new Error('This Jupyter command takes an empty object.');
      if (path.endsWith('/restart')) await restartJupyter(); else interruptJupyter();
      sendJson(response, 200, snapshot()); return;
    }
    if (path === '/api/jupyter/run') {
      if (Object.keys(input).some(key => !['id', 'revision'].includes(key))) throw new Error('Unknown Jupyter run field.');
      if (typeof input.revision !== 'number' || !Number.isSafeInteger(input.revision) || input.revision < 0) throw new Error('Jupyter run requires the saved workspace revision.');
      if (input.id !== undefined && (typeof input.id !== 'string' || !/^[a-z][a-z0-9-]*$/.test(input.id))) throw new Error('Invalid Python block id.');
      await queue;
      if (closing) { sendJson(response, 503, { error: 'Workspace is shutting down.' }); return; }
      if (runningJupyter || restartingJupyter) { sendJson(response, 409, { error: 'Jupyter is busy. Interrupt the current run or wait for it to finish.' }); return; }
      if (input.revision !== workspace.revision) { sendJson(response, 409, { error: 'Workspace changed before execution. Read the current revision and run again.' }); return; }
      const selected = input.id === undefined ? workspace.blocks.filter(block => block.python?.trim()) : workspace.blocks.filter(block => block.id === input.id);
      if (!selected.length || selected.some(block => !block.python?.trim())) throw new Error('Select an existing block with Python source.');
      const operation = executeJupyter(selected.map(block => ({ id: block.id, source: block.python ?? '' })), workspace.revision);
      runningJupyter = operation;
      try { await operation; }
      finally { if (runningJupyter === operation) runningJupyter = undefined; }
      if (!closing) sendJson(response, 200, snapshot());
      return;
    }
  }
  if (request.method === 'POST' && path === '/api/check') {
    const check = parseCheckRequest(await body(request));
    await queue;
    if (closing) { sendJson(response, 503, { error: 'Workspace is shutting down.' }); return; }
    if (check.ifRevision !== undefined && check.ifRevision !== workspace.revision) throw new RevisionConflict(check.ifRevision, workspace.revision);
    const revision = workspace.revision;
    await verify();
    if (closing) return;
    if (workspace.revision !== revision) throw new RevisionConflict(revision, workspace.revision);
    sendJson(response, 200, snapshot()); return;
  }
  if (request.method === 'GET') {
    if (await serveEditorAsset(path, response)) return;
    const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
    const assets: Record<string, [string, string]> = { '/': ['web/index.html', 'text/html'], '/style.css': ['web/style.css', 'text/css'], '/app.js': [`web/app.${extension}`, 'text/javascript'], '/drafts.ts': [`web/drafts.${extension}`, 'text/javascript'], '/drafts.js': [`web/drafts.${extension}`, 'text/javascript'], '/src/model.ts': [`src/model.${extension}`, 'text/javascript'], '/src/model.js': [`src/model.${extension}`, 'text/javascript'], '/src/jupyter-protocol.ts': [`src/jupyter-protocol.${extension}`, 'text/javascript'], '/src/jupyter-protocol.js': [`src/jupyter-protocol.${extension}`, 'text/javascript'] };
    assets['/src/formalization.ts'] = [`src/formalization.${extension}`, 'text/javascript'];
    assets['/src/formalization.js'] = [`src/formalization.${extension}`, 'text/javascript'];
    const asset = assets[path];
    if (asset) {
      const source = await readFile(join(runtimeRoot, asset[0]), 'utf8');
      response.writeHead(200, { 'Content-Type': `${asset[1]}; charset=utf-8`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'self'" });
      response.end(asset[0].endsWith('.ts') ? stripTypeScriptTypes(source) : source); return;
    }
  }
  sendJson(response, 404, { error: 'Not found.' });
}

server.requestTimeout = 15_000;
server.headersTimeout = 10_000;
function shutdown(): void {
  if (closing) return;
  closing = true;
  lifetime.abort();
  ready = false;
  if (heartbeat) clearInterval(heartbeat);
  if (pendingCheck) clearTimeout(pendingCheck);
  pendingCheck = undefined;
  runningCheck?.controller.abort();
  interruptJupyter();
  void jupyterKernel.close().catch(error => { console.error('Jupyter shutdown:', error); });
  if (desktopOwned) process.stdin.destroy();
  for (const client of clients) client.end();
  server.close();
  server.closeAllConnections();
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
if (desktopOwned) {
  process.stdin.once('end', shutdown);
  process.stdin.once('error', shutdown);
  process.stdin.resume();
}

try {
  await new Promise<void>((resolveListening, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once('error', onError);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', onError);
      resolveListening();
    });
  });
  if (!closing) {
    await mkdir(data, { recursive: true });
    await persist(workspace);
    if (!closing) {
      ready = true;
      heartbeat = setInterval(() => { for (const client of clients) client.write(': heartbeat\n\n'); }, 15_000);
      console.log(`Lemma · http://127.0.0.1:${port}`);
      console.log('CLI: lemma --help');
      scheduleCheck();
    }
  }
} catch (error: unknown) {
  console.error(error instanceof Error ? error.message : 'Server startup failed.');
  shutdown();
  process.exitCode = 1;
}
