import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFile, writeFile, mkdir, rename, readdir, stat, rm, copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { generateLean, compileWorkspace, checkLean } from './lean.ts';
import { initialWorkspace, parseWorkspace, parseAction, parseCheckRequest, applyAction, RevisionConflict, type Workspace } from './model.ts';
import { JupyterKernel } from './jupyter.ts';
import { emptyJupyterState, parseJupyterState, type JupyterState, type JupyterRun } from './jupyter-protocol.ts';

export interface ProjectSummary { id: string; title: string; createdAt: string; updatedAt: string }
interface ProjectMetadata { id: string; createdAt: string }
export class ProjectError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(message: string, code: string, status = 400) { super(message); this.code = code; this.status = status; }
}

function missing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}
function validId(id: string): boolean { return /^[a-z][a-z0-9-]{0,79}$/.test(id); }
function parseMetadata(value: unknown, id: string): ProjectMetadata {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Invalid saved project metadata.');
  const input = value as Record<string, unknown>;
  if (input.id !== id || typeof input.createdAt !== 'string' || !Number.isFinite(Date.parse(input.createdAt)) || Object.keys(input).some(key => !['id', 'createdAt'].includes(key))) throw new Error(`Invalid metadata for project ${id}.`);
  return { id, createdAt: input.createdAt };
}

export class ProjectStore {
  private readonly projects = new Map<string, Awaited<ReturnType<typeof openProject>>>();
  private closing = false;
  private readonly data: string;
  constructor(data: string) { this.data = data; }

  async initialize(): Promise<void> {
    await mkdir(join(this.data, 'projects'), { recursive: true });
    // A deterministic destination makes migration restartable. The legacy files
    // remain untouched so upgrading never destroys the existing notebook.
    try {
      await stat(join(this.data, 'projects', 'legacy', 'workspace.json'));
    } catch (error) {
      if (!missing(error)) throw error;
      try {
        const legacy = parseWorkspace(JSON.parse(await readFile(join(this.data, 'workspace.json'), 'utf8')));
        await this.publish('legacy', legacy, (await stat(join(this.data, 'workspace.json'))).mtime.toISOString(), true);
      } catch (error) { if (!missing(error)) throw error; }
    }
    for (const entry of await readdir(join(this.data, 'projects'), { withFileTypes: true })) {
      if (!entry.isDirectory() || !validId(entry.name)) continue;
      const directory = join(this.data, 'projects', entry.name);
      const metadata = parseMetadata(JSON.parse(await readFile(join(directory, 'project.json'), 'utf8')), entry.name);
      const runtime = await openProject(directory, metadata);
      if (this.closing) await runtime.close(); else this.projects.set(entry.name, runtime);
    }
  }

  list(): ProjectSummary[] {
    return [...this.projects.values()].map(project => project.summary()).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.title.localeCompare(b.title));
  }

  get(id: string | undefined): Awaited<ReturnType<typeof openProject>> {
    if (id === undefined || id === '') throw new ProjectError('Select a project first. Use lemma project create <title> or lemma project use <id>.', 'project_required');
    const project = validId(id) ? this.projects.get(id) : undefined;
    if (!project) throw new ProjectError(`Unknown project: ${id}. Use lemma project list.`, 'project_not_found', 404);
    return project;
  }

  async create(input: unknown): Promise<Awaited<ReturnType<typeof openProject>>> {
    if (this.closing) throw new ProjectError('Lemma is shutting down.', 'service_closing', 503);
    if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new Error('Project request must be an object.');
    const value = input as Record<string, unknown>;
    if (Object.keys(value).some(key => key !== 'title') || typeof value.title !== 'string' || !value.title.trim() || value.title.trim().length > 160) throw new Error('A project needs a title of 1 to 160 characters.');
    const workspace = { ...initialWorkspace(), title: value.title.trim() };
    const id = `project-${randomUUID()}`;
    const metadata = await this.publish(id, workspace, new Date().toISOString());
    const runtime = await openProject(join(this.data, 'projects', id), metadata);
    if (this.closing) { await runtime.close(); throw new ProjectError('Lemma is shutting down.', 'service_closing', 503); }
    this.projects.set(id, runtime);
    return runtime;
  }

  private async publish(id: string, workspace: Workspace, createdAt: string, legacy = false): Promise<ProjectMetadata> {
    const directory = join(this.data, 'projects');
    const staging = join(directory, `.creating-${randomUUID()}`);
    const metadata = { id, createdAt };
    await mkdir(staging);
    try {
      await writeFile(join(staging, 'project.json'), JSON.stringify(metadata) + '\n');
      await writeFile(join(staging, 'workspace.json'), JSON.stringify(workspace, null, 2) + '\n');
      await writeFile(join(staging, 'Workspace.lean'), generateLean(workspace));
      if (legacy) {
        try { await copyFile(join(this.data, 'jupyter.json'), join(staging, 'jupyter.json')); }
        catch (error) { if (!missing(error)) throw error; }
      }
      await rename(staging, join(directory, id));
      return metadata;
    } finally { await rm(staging, { recursive: true, force: true }); }
  }

  heartbeat(): void { for (const project of this.projects.values()) project.heartbeat(); }
  async close(): Promise<void> {
    this.closing = true;
    await Promise.all([...this.projects.values()].map(project => project.close()));
  }
}

async function openProject(data: string, metadata: ProjectMetadata) {
  let updatedAt = (await stat(join(data, 'workspace.json'))).mtime.toISOString();
  let workspace: Workspace = parseWorkspace(JSON.parse(await readFile(join(data, 'workspace.json'), 'utf8')));

  interface Proof {
    status: 'idle' | 'checking' | 'verified' | 'failed' | 'unavailable';
    revision: number;
    diagnostics: string;
    durationMs: number;
    version: string | null;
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

  function snapshot() {
    const compiled = compileWorkspace(workspace);
    return { project: summary(), workspace, proof, leanSource: compiled.source, conversions: compiled.blocks, jupyter };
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
    updatedAt = new Date().toISOString();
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

  function summary(): ProjectSummary { return { ...metadata, title: workspace.title, updatedAt }; }
  let opened = false;
  async function handle(path: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (closing) { sendJson(response, 503, { error: 'Project is shutting down.' }); return; }
    // Resume generated-formula checks when a saved project is first opened.
    // Listing the landing page does not start a compiler for every saved project.
    if (!opened) { opened = true; scheduleCheck(); }
    if (request.method === 'GET' && path === '/api/state') { sendJson(response, 200, snapshot()); return; }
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

    sendJson(response, 404, { error: 'Not found.' });
  }
  return {
    summary, snapshot, handle,
    heartbeat(): void { for (const client of clients) client.write(': heartbeat\n\n'); },
    async close(): Promise<void> {
      if (closing) return;
      closing = true;
      if (pendingCheck) clearTimeout(pendingCheck);
      pendingCheck = undefined;
      runningCheck?.controller.abort();
      interruptJupyter();
      for (const client of clients) client.end();
      await jupyterKernel.close();
      await Promise.all([queue.catch(() => {}), runningJupyter?.catch(() => {}), restartingJupyter?.catch(() => {}), jupyterPersistence, runningCheck?.promise]);
    },
  };
}

export function sendJson(response: ServerResponse, status: number, value: unknown): void {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

export async function body(request: IncomingMessage): Promise<unknown> {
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
