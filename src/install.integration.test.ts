import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseWorkspace } from './model.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

interface Result { code: number | null; stdout: string; stderr: string }

function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`${command} timed out: ${stderr}`)); }, 20_000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

async function unusedPort(): Promise<number> {
  const listener = createServer();
  await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
  const address = listener.address();
  assert.ok(address && typeof address !== 'string');
  await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  return address.port;
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const done = new Promise<void>(resolve => child.once('close', () => resolve()));
  child.kill('SIGTERM');
  const timer = setTimeout(() => { child.kill('SIGKILL'); }, 3000);
  try { await done; } finally { clearTimeout(timer); }
}

async function ready(server: ChildProcess, url: string, output: () => string): Promise<void> {
  const deadline = performance.now() + 5000;
  while (true) {
    try { if ((await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(500) })).ok) return; } catch { /* Await this server's listener. */ }
    assert.equal(server.exitCode, null, output());
    assert.ok(performance.now() < deadline, `Installed service did not start: ${output()}`);
    await delay(20);
  }
}

test('packed CLI installs globally and works outside the checkout without development dependencies', { timeout: 60_000, skip: process.platform === 'win32' }, async context => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'lemma-install-test-')));
  const prefix = join(directory, 'prefix');
  const caller = join(directory, 'another directory');
  const home = join(directory, 'home');
  const xdgData = join(directory, 'user data');
  const userData = process.platform === 'darwin' ? join(home, 'Library', 'Application Support', 'Lemma') : join(xdgData, 'lemma');
  await mkdir(caller);
  await mkdir(home);
  let service: ChildProcess | undefined;
  context.after(async () => {
    if (service) await stop(service);
    if (process.platform === 'darwin') {
      await run('/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister', ['-u', join(home, 'Applications', 'Lemma.app')], caller, process.env);
    }
    await rm(directory, { recursive: true, force: true });
  });
  const environment: NodeJS.ProcessEnv = {
    ...process.env, HOME: home, XDG_DATA_HOME: xdgData,
    PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}`,
    LEMMA_APPLICATIONS_DIR: join(home, 'Applications'), LEMMA_SKIP_DESKTOP_INSTALL: '0',
  };
  delete environment.LEMMA_DATA_DIR;
  delete environment.LEMMA_LEAN_PROJECT;
  // A tiny real Mach-O executable exercises bundling/signing without rebuilding Rust.
  if (process.platform === 'darwin') environment.LEMMA_DESKTOP_BINARY = '/usr/bin/true';
  const npm = (args: string[], cwd = root): Promise<Result> => process.env.npm_execpath === undefined
    ? run('npm', args, cwd, environment)
    : run(process.execPath, [process.env.npm_execpath, ...args], cwd, environment);
  const packed = await npm(['pack', '--json', '--ignore-scripts', '--pack-destination', directory]);
  assert.equal(packed.code, 0, packed.stderr);
  const packages: unknown = JSON.parse(packed.stdout);
  assert.ok(Array.isArray(packages) && packages.length === 1);
  const metadata: unknown = packages[0];
  assert.ok(typeof metadata === 'object' && metadata !== null && 'filename' in metadata && typeof metadata.filename === 'string');
  assert.ok('files' in metadata && Array.isArray(metadata.files));
  for (const file of metadata.files as unknown[]) {
    assert.ok(typeof file === 'object' && file !== null && 'path' in file && typeof file.path === 'string');
    assert.doesNotMatch(file.path, /(?:^|\/)(?:node_modules|data|target|\.lake|\.cache|\.native)(?:\/|$)|\.test\.[cm]?[jt]s$|(?:^|\/)runtime\.json$|\.ts$/);
  }
  const installed = await npm(['install', '--global', '--prefix', prefix, '--no-audit', '--no-fund', join(directory, metadata.filename)], caller);
  assert.equal(installed.code, 0, installed.stderr);
  const installedPackage = join(prefix, 'lib', 'node_modules', 'lemma');
  assert.equal((await lstat(installedPackage)).isSymbolicLink(), false, 'Exercise a real install under node_modules, where native TypeScript stripping is unsupported.');
  const packageRoot = await realpath(installedPackage);
  await assert.rejects(lstat(join(packageRoot, 'node_modules', 'typescript')), { code: 'ENOENT' });
  for (const dependency of ['mathlive', 'esbuild', '@tiptap/core']) {
    await assert.rejects(lstat(join(packageRoot, 'node_modules', dependency)), { code: 'ENOENT' });
  }
  const manifest: unknown = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
  assert.ok(typeof manifest === 'object' && manifest !== null && 'version' in manifest && typeof manifest.version === 'string');
  const applicationPath = join(home, 'Applications', 'Lemma.app');
  if (process.platform === 'darwin') {
    const contents = join(applicationPath, 'Contents');
    const resources = join(contents, 'Resources');
    const app = join(resources, 'app');
    assert.ok((await lstat(join(contents, 'MacOS', 'Lemma'))).isFile(), 'The global npm install must install the desktop app in the same operation.');
    const version = await run('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', join(contents, 'Info.plist')], caller, environment);
    assert.equal(version.code, 0, version.stderr);
    assert.equal(version.stdout.trim(), manifest.version);
    assert.deepEqual(JSON.parse(await readFile(join(resources, 'runtime.json'), 'utf8')), {
      workspaceRoot: 'app', nodePath: process.execPath, dataDirectory: userData, leanProjectRoot: join(userData, 'lean'),
    });
    for (const file of ['package.json', 'dist/src/server.js', 'dist/src/model.js', 'dist/src/jupyter.js', 'dist/src/jupyter-protocol.js', 'dist/src/jupyter-kernel.py', 'dist/tools/jupyter-setup.mjs', 'dist/jupyter/requirements.txt', 'dist/web/index.html', 'dist/web/style.css', 'dist/web/app.js', 'lean/lean-toolchain', 'lean/lakefile.toml', 'lean/lake-manifest.json']) {
      assert.ok((await lstat(join(app, file))).isFile(), `The installed app needs its own runtime asset ${file}.`);
    }
    for (const omitted of ['src', 'node_modules', 'lean/.lake', 'lean/.cache']) {
      await assert.rejects(lstat(join(app, omitted)), { code: 'ENOENT' });
    }
  }

  const port = await unusedPort();
  const url = `http://127.0.0.1:${port}`;
  const env = {
    ...environment,
    PATH: `${join(prefix, 'bin')}${delimiter}${environment.PATH}`,
    LEMMA_DATA_DIR: join(directory, 'data'), LEMMA_PORT: String(port), LEMMA_URL: url,
  };
  const cli = (args: string[]): Promise<Result> => run('lemma', args, caller, env);
  if (process.platform === 'darwin') {
    const helpers = join(directory, 'helpers');
    const opened = join(directory, 'open.json');
    await mkdir(helpers);
    const open = join(helpers, 'open');
    await writeFile(open, '#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nwriteFileSync(process.env.LEMMA_TEST_OPEN_LOG, JSON.stringify(process.argv.slice(2)));\n');
    await chmod(open, 0o755);
    const preflight = join(directory, 'desktop-health.mjs');
    const inspected = join(directory, 'health.json');
    // Native launches always inspect port 4317. Isolate only that network
    // boundary so this installed-package test never inspects a user's live app.
    await writeFile(preflight, `import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
globalThis.fetch = async input => {
  const url = String(input);
  const mode = process.env.LEMMA_TEST_HEALTH_MODE;
  writeFileSync(process.env.LEMMA_TEST_HEALTH_LOG, JSON.stringify({ url, mode }));
  if (url !== 'http://127.0.0.1:4317/api/health') throw new Error('Unexpected desktop preflight URL: ' + url);
  if (mode === 'missing') throw new TypeError('No test service is running.');
  if (mode === 'incompatible') return Response.json({ application: 'another-service', protocolVersion: 2 });
  if (mode === 'wrong-protocol') return Response.json({ application: 'lemma', protocolVersion: 1 });
  if (mode === 'invalid-json') return new Response('unreadable health');
  if (mode === 'unhealthy') return Response.json({ application: 'lemma', protocolVersion: 2 }, { status: 503 });
  return Response.json({ application: 'lemma', protocolVersion: 2, dataDirectory: mode === 'mismatch' ? '/another/workspace' : resolve(process.env.LEMMA_DATA_DIR) });
};
`);
    const launchEnvironment = {
      ...env, PATH: `${helpers}${delimiter}${env.PATH}`, LEMMA_TEST_OPEN_LOG: opened,
      LEMMA_DATA_DIR: 'relative data', LEMMA_LEAN_PROJECT: 'relative lean',
      NODE_OPTIONS: [environment.NODE_OPTIONS, `--import=${pathToFileURL(preflight).href}`].filter(Boolean).join(' '),
      LEMMA_TEST_HEALTH_LOG: inspected,
    };
    for (const mode of ['mismatch', 'incompatible', 'wrong-protocol', 'invalid-json', 'unhealthy']) {
      const rejected = await run('lemma', ['desktop'], caller, { ...launchEnvironment, LEMMA_TEST_HEALTH_MODE: mode });
      assert.equal(rejected.code, 1, `Desktop preflight must reject ${mode}: ${rejected.stderr}`);
      assert.match(rejected.stderr, mode === 'mismatch' ? /already running with workspace \/another\/workspace/ : /incompatible service/);
      await assert.rejects(readFile(opened), { code: 'ENOENT' }, 'A rejected service must not launch the native app.');
      assert.deepEqual(JSON.parse(await readFile(inspected, 'utf8')), { url: 'http://127.0.0.1:4317/api/health', mode });
    }
    const launched = await run('lemma', ['desktop'], caller, { ...launchEnvironment, LEMMA_TEST_HEALTH_MODE: 'missing' });
    assert.equal(launched.code, 0, launched.stderr);
    const launchArguments = [
      '--env', `LEMMA_DATA_DIR=${join(caller, 'relative data')}`,
      '--env', `LEMMA_LEAN_PROJECT=${join(caller, 'relative lean')}`, applicationPath,
    ];
    assert.deepEqual(JSON.parse(await readFile(opened, 'utf8')), launchArguments);
    assert.deepEqual(JSON.parse(await readFile(inspected, 'utf8')), { url: 'http://127.0.0.1:4317/api/health', mode: 'missing' });
    await rm(opened);
    const reused = await run('lemma', ['desktop'], caller, { ...launchEnvironment, LEMMA_TEST_HEALTH_MODE: 'matching' });
    assert.equal(reused.code, 0, reused.stderr);
    assert.deepEqual(JSON.parse(await readFile(opened, 'utf8')), launchArguments);
    assert.deepEqual(JSON.parse(await readFile(inspected, 'utf8')), { url: 'http://127.0.0.1:4317/api/health', mode: 'matching' });
  }
  for (const option of ['--version', '-v', 'version']) {
    const result = await cli([option]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout.trim(), manifest.version);
  }
  const help = await cli(['--help']);
  assert.equal(help.code, 0, help.stderr);
  assert.match(help.stdout, /Usage: lemma /);
  assert.doesNotMatch(help.stdout, /\.\/lemma/);
  const setupHelp = await cli(['setup-lean', '--help']);
  assert.equal(setupHelp.code, 0, setupHelp.stderr);
  assert.match(setupHelp.stdout, /Usage: lemma setup-lean/);
  const jupyterHelp = await cli(['setup-jupyter', '--help']);
  assert.equal(jupyterHelp.code, 0, jupyterHelp.stderr);
  assert.match(jupyterHelp.stdout, /Usage: lemma setup-jupyter/);
  await assert.rejects(lstat(join(userData, 'jupyter', '.venv')), { code: 'ENOENT' });
  const prepared = await cli(['desktop', '--prepare']);
  assert.equal(prepared.code, 0, prepared.stderr);
  const nativeRoot = join(userData, 'desktop', 'src-tauri');
  const runtimePath = join(nativeRoot, 'runtime.json');
  assert.equal(prepared.stdout.trim(), `Prepared ${runtimePath}`);
  assert.deepEqual(JSON.parse(await readFile(runtimePath, 'utf8')), { workspaceRoot: packageRoot, nodePath: process.execPath });
  const nativeConfig = JSON.parse(await readFile(join(nativeRoot, 'tauri.conf.json'), 'utf8'));
  assert.equal(nativeConfig.build.frontendDist, join(packageRoot, 'web'));
  assert.ok((await lstat(join(nativeRoot, 'src', 'main.rs'))).isFile());
  await assert.rejects(readFile(join(packageRoot, 'src-tauri', 'runtime.json')), { code: 'ENOENT' });

  const server = spawn('lemma', ['serve'], { cwd: caller, env, stdio: ['ignore', 'pipe', 'pipe'] });
  service = server;
  let output = '';
  server.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  server.stderr?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  await ready(server, url, () => output);
  for (const asset of ['/', '/style.css', '/app.js', '/app.css', '/src/model.js']) {
    const response = await fetch(`${url}${asset}`);
    const body = await response.text();
    assert.equal(response.status, 200, `Missing installed asset ${asset}: ${body}`);
    assert.ok(body.length > 0);
  }
  const editorStyles = await (await fetch(`${url}/app.css`)).text();
  const emittedFont = /url\(["']?(\.\/assets\/katex\/[^"')]+\.woff2)["']?\)/.exec(editorStyles)?.[1];
  assert.ok(emittedFont, 'The packed editor stylesheet must reference bundled KaTeX fonts.');
  for (const font of [new URL(emittedFont, `${url}/app.css`).href, `${url}/assets/mathlive/fonts/KaTeX_Main-Regular.woff2`]) {
    const response = await fetch(font);
    assert.equal(response.status, 200, `The installed app must serve local mathematical fonts: ${font}`);
    assert.equal(response.headers.get('content-type'), 'font/woff2');
    assert.ok((await response.arrayBuffer()).byteLength > 1000);
  }
  const created = await cli(['project', 'create', 'Installed project', '--json']);
  assert.equal(created.code, 0, created.stderr);
  const status = await cli(['status', '--json']);
  assert.equal(status.code, 0, status.stderr);
  assert.equal(parseWorkspace(JSON.parse(status.stdout).workspace).blocks.length, 0);
  const title = await cli(['title', 'Installed workspace']);
  assert.equal(title.code, 0, title.stderr);
  const source = 'theorem installed_identity (n : Nat) : n = n := rfl\n';
  await writeFile(join(caller, 'notes.txt'), 'Read from the caller directory.');
  await writeFile(join(caller, 'claim.lean'), source);
  const added = await cli(['add', 'theorem', 'A claim', '--content-file', 'notes.txt', '--lean-file', 'claim.lean']);
  assert.equal(added.code, 0, added.stderr);
  const updated = await cli(['status', '--json']);
  assert.equal(updated.code, 0, updated.stderr);
  const workspace = parseWorkspace(JSON.parse(updated.stdout).workspace);
  assert.equal(workspace.title, 'Installed workspace');
  assert.equal(workspace.blocks[0]?.content, 'Read from the caller directory.');
  assert.equal(workspace.blocks[0]?.lean, source);
  const exported = await cli(['lean', '--out', 'exported.lean']);
  assert.equal(exported.code, 0, exported.stderr);
  assert.match(await readFile(join(caller, 'exported.lean'), 'utf8'), /theorem installed_identity/);

  await stop(server);
  const defaultEnvironment: NodeJS.ProcessEnv = { ...env };
  delete defaultEnvironment.LEMMA_DATA_DIR;
  const defaultServer = spawn('lemma', ['serve'], { cwd: caller, env: defaultEnvironment, stdio: ['ignore', 'pipe', 'pipe'] });
  service = defaultServer;
  output = '';
  defaultServer.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  defaultServer.stderr?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  await ready(defaultServer, url, () => output);
  const defaultProject = await run('lemma', ['project', 'create', 'User project', '--json'], caller, defaultEnvironment);
  assert.equal(defaultProject.code, 0, defaultProject.stderr);
  const projectId = (JSON.parse(defaultProject.stdout) as { project: { id: string } }).project.id;
  const renamed = await run('lemma', ['title', 'Persistent user workspace'], caller, defaultEnvironment);
  assert.equal(renamed.code, 0, renamed.stderr);
  const persisted = parseWorkspace(JSON.parse(await readFile(join(userData, 'projects', projectId, 'workspace.json'), 'utf8')));
  assert.equal(persisted.title, 'Persistent user workspace');
  await assert.rejects(readFile(join(packageRoot, 'data', 'workspace.json')), { code: 'ENOENT' });
});
