import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stripTypeScriptTypes } from 'node:module';
import { inspectLeanEnvironment, type LeanEnvironment } from './lean.ts';
import { ConflictError, RevisionConflict } from './model.ts';
import { packageRoot as root, runtimeRoot, dataDirectory as data } from './runtime.ts';
import { inspectJupyterEnvironment } from './jupyter.ts';
import type { JupyterEnvironment } from './jupyter-protocol.ts';
import { serveEditorAsset } from './assets.ts';
import { ProjectStore, ProjectError, sendJson, body } from './projects.ts';
import { PROTOCOL_VERSION } from './protocol.ts';

const port = Number(process.env.LEMMA_PORT ?? 4317);
const desktopOwned = process.env.LEMMA_DESKTOP === '1';
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('LEMMA_PORT must be an integer from 1024 to 65535.');
const projects = new ProjectStore(data);
let closing = false;
let ready = false;
let heartbeat: ReturnType<typeof setInterval> | undefined;
const lifetime = new AbortController();
let environmentRequest: Promise<LeanEnvironment> | undefined;
let jupyterEnvironmentRequest: Promise<JupyterEnvironment> | undefined;
interface Health {
  application: 'lemma';
  protocolVersion: typeof PROTOCOL_VERSION;
  workspaceRoot: string;
  dataDirectory: string;
  pid: number;
}
function jupyterEnvironment(): Promise<JupyterEnvironment> {
  if (jupyterEnvironmentRequest) return jupyterEnvironmentRequest;
  const request = inspectJupyterEnvironment(lifetime.signal);
  jupyterEnvironmentRequest = request;
  void request.finally(() => { if (jupyterEnvironmentRequest === request) jupyterEnvironmentRequest = undefined; }).catch(() => {});
  return request;
}

function environment(): Promise<LeanEnvironment> {
  if (environmentRequest) return environmentRequest;
  const request = inspectLeanEnvironment(lifetime.signal);
  environmentRequest = request;
  void request.finally(() => { if (environmentRequest === request) environmentRequest = undefined; }).catch(() => {});
  return request;
}

const server = createServer((request, response) => {
  void handle(request, response).catch((error: unknown) => {
    if (!response.headersSent) {
      if (error instanceof ProjectError) sendJson(response, error.status, { error: error.message, code: error.code });
      else if (error instanceof RevisionConflict) sendJson(response, 409, { error: error.message, code: 'revision_conflict', expectedRevision: error.expectedRevision, currentRevision: error.currentRevision });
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
  const url = new URL(request.url ?? '/', `http://127.0.0.1:${port}`);
  const path = url.pathname;
  if (request.method === 'GET' && path === '/api/health') {
    const health: Health = { application: 'lemma', protocolVersion: PROTOCOL_VERSION, workspaceRoot: root, dataDirectory: data, pid: process.pid };
    sendJson(response, 200, health); return;
  }
  if (request.method === 'GET' && path === '/api/projects') { sendJson(response, 200, { projects: projects.list() }); return; }
  if (request.method === 'POST' && path === '/api/projects') { sendJson(response, 200, (await projects.create(await body(request))).snapshot()); return; }
  if (request.method === 'GET' && path === '/api/lean/environment') { sendJson(response, 200, await environment()); return; }
  if (request.method === 'GET' && path === '/api/jupyter/environment') { sendJson(response, 200, await jupyterEnvironment()); return; }
  if (path.startsWith('/api/')) {
    const header = request.headers['x-lemma-project'];
    const query = url.searchParams.getAll('project');
    if (Array.isArray(header) || query.length > 1 || (header !== undefined && query.length && header !== query[0])) throw new ProjectError('Supply one matching project selection.', 'invalid_project');
    const project = projects.get(header ?? query[0]);
    await project.handle(path, request, response); return;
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
  void projects.close().catch(error => { console.error('Project shutdown:', error); });
  if (desktopOwned) process.stdin.destroy();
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
    await projects.initialize();
    if (!closing) {
      ready = true;
      heartbeat = setInterval(() => projects.heartbeat(), 15_000);
      console.log(`Lemma · http://127.0.0.1:${port}`);
      console.log('CLI: lemma --help');
    }
  }
} catch (error: unknown) {
  console.error(error instanceof Error ? error.message : 'Server startup failed.');
  shutdown();
  process.exitCode = 1;
}
