// @ts-check
import { constants } from 'node:fs';
import { access, copyFile, mkdir, readFile } from 'node:fs/promises';
import { spawn, execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { checkLean, inspectLeanEnvironment } from '../src/lean.ts';
import { packageRoot, leanProjectDirectory } from '../src/runtime.ts';

const project = leanProjectDirectory();

if (process.argv.includes('--help')) {
  console.log('Usage: lemma setup-lean\n\nResolve the pinned project dependencies, restore the official Mathlib cache,\nbuild CSLib with two workers, and check both root imports and sample theorems.\nUses an existing matching Lean/Lake installation; installs nothing globally.\nSet LEMMA_LEAN and LEMMA_LAKE to select existing executables.\nSet LEMMA_LEAN_PROJECT to select an independent library project.');
  process.exit(0);
}
if (process.argv.length > 2) throw new Error('Unknown argument. Use --help.');
// Seed a writable project outside the package, preserving existing project modules.
if (project !== join(packageRoot, 'lean')) {
  for (const file of ['lean-toolchain', 'lakefile.toml', 'lake-manifest.json', 'Lemma.lean', 'Checks/Environment.lean']) {
    const target = join(project, file);
    await mkdir(dirname(target), { recursive: true });
    try { await copyFile(join(packageRoot, 'lean', file), target, constants.COPYFILE_EXCL); }
    catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error; }
  }
}
const pinned = (await readFile(join(project, 'lean-toolchain'), 'utf8')).trim();
const version = /^leanprover\/lean4:v(4\.\d+\.\d+(?:-rc\d+)?)$/.exec(pinned)?.[1];
if (version === undefined) throw new Error('lean-toolchain must pin an exact Lean 4 release.');
const installed = join(homedir(), '.local/share/mise/installs/github-leanprover-lean4', version, 'bin');
const lean = process.env.LEMMA_LEAN ?? join(installed, 'lean');
const lake = process.env.LEMMA_LAKE ?? join(dirname(lean), 'lake');
try { await access(lean, constants.X_OK); await access(lake, constants.X_OK); }
catch { throw new Error(`Provide existing Lean ${version} and matching Lake via LEMMA_LEAN and LEMMA_LAKE. This setup does not install global tools.`); }
const actual = execFileSync(lean, ['--short-version'], { encoding: 'utf8', timeout: 2000, maxBuffer: 4096 }).trim();
if (actual !== version) throw new Error(`Lean ${actual} does not match ${pinned}.`);
const cache = join(project, '.cache', 'mathlib');
await mkdir(cache, { recursive: true });
const environment = { ...process.env, PATH: `${dirname(lean)}:${process.env.PATH ?? ''}`, LEAN_NUM_THREADS: '2', MATHLIB_CACHE_DIR: cache, MATHLIB_NO_CACHE_ON_UPDATE: '1' };
const controller = new AbortController();
process.once('SIGINT', () => controller.abort());
process.once('SIGTERM', () => controller.abort());

/** @param {string} title @param {string[]} args @param {number} timeoutMs */
async function step(title, args, timeoutMs) {
  if (controller.signal.aborted) throw new Error('Setup cancelled.');
  console.log(`\n${title}`);
  const child = spawn(lake, args, { cwd: project, env: environment, stdio: 'inherit', detached: true });
  /** @type {string | null} */
  let interrupted = null;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let escalation;
  /** @param {NodeJS.Signals} signal */
  const signalGroup = signal => {
    if (child.pid === undefined) return;
    try { process.kill(-child.pid, signal); }
    catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error; }
  };
  /** @param {string} reason */
  const stop = reason => {
    if (interrupted !== null) return;
    interrupted = reason;
    signalGroup('SIGTERM');
    escalation = setTimeout(() => signalGroup('SIGKILL'), 750);
  };
  const onAbort = () => stop('Setup cancelled.');
  controller.signal.addEventListener('abort', onAbort, { once: true });
  const timeout = setTimeout(() => stop(`${title} exceeded its ${timeoutMs / 60000}-minute deadline.`), timeoutMs);
  try {
    const code = await new Promise((resolve, reject) => { child.once('close', resolve); child.once('error', reject); });
    if (interrupted !== null) { await delay(800); signalGroup('SIGKILL'); throw new Error(interrupted); }
    if (code !== 0) throw new Error(`${title} failed with exit status ${code}.`);
  } finally {
    clearTimeout(timeout);
    if (escalation !== undefined) clearTimeout(escalation);
    controller.signal.removeEventListener('abort', onAbort);
  }
}

try {
  await step('Resolve pinned Lake dependencies', ['--keep-toolchain', 'update'], 10 * 60000);
  await step('Restore official Mathlib compiled cache', ['exe', 'cache', 'get'], 15 * 60000);
  await step('Build CSLib elaboration artifacts with two workers', ['--try-cache', 'build', 'Cslib:elabArts'], 30 * 60000);
  await step('Build the empty reusable project library entry', ['build', 'Lemma:elabArts'], 2 * 60000);
  const source = await readFile(join(project, 'Checks', 'Environment.lean'), 'utf8');
  const result = await checkLean(source, join(project, '.lake', 'checks'), controller.signal);
  if (result.status !== 'verified') throw new Error(result.diagnostics);
  console.log(`\nLean ${result.version}: Mathlib and CSLib import and theorem checks passed (${result.durationMs}ms).`);
  console.log(JSON.stringify(await inspectLeanEnvironment(controller.signal), null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Lean setup failed.');
  process.exitCode = 1;
}
