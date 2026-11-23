// @ts-check
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { packageRoot, userDataRoot, dataDirectory, leanProjectDirectory } from '../src/runtime.ts';

export async function prepareNativeProject() {
  const sourceRoot = join(packageRoot, 'src-tauri');
  const installed = !existsSync(join(packageRoot, 'src', 'server.ts'));
  const nativeRoot = installed ? join(userDataRoot, 'desktop', 'src-tauri') : sourceRoot;
  await mkdir(nativeRoot, { recursive: true });
  if (installed) {
    for (const file of ['Cargo.toml', 'Cargo.lock', 'build.rs', 'src', 'icons']) {
      await cp(join(sourceRoot, file), join(nativeRoot, file), { recursive: true });
    }
    const config = JSON.parse(await readFile(join(sourceRoot, 'tauri.conf.json'), 'utf8'));
    config.build.frontendDist = join(packageRoot, 'web');
    await writeFile(join(nativeRoot, 'tauri.conf.json'), JSON.stringify(config, null, 2) + '\n');
  }
  const configPath = join(nativeRoot, 'runtime.json');
  await writeFile(`${configPath}.tmp`, JSON.stringify({ workspaceRoot: packageRoot, nodePath: process.execPath }, null, 2) + '\n');
  await rename(`${configPath}.tmp`, configPath);
  return { nativeRoot, configPath };
}

/** @param {string[]} args */
export async function runCargo(args) {
  const child = spawn('cargo', args, {
    cwd: packageRoot,
    env: { ...process.env, LEMMA_DATA_DIR: dataDirectory, LEMMA_LEAN_PROJECT: leanProjectDirectory() },
    stdio: 'inherit', detached: process.platform !== 'win32',
  });
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let escalation;
  /** @param {NodeJS.Signals} signal */
  const terminate = signal => {
    if (child.pid === undefined) return;
    try {
      if (process.platform === 'win32') child.kill(signal);
      else process.kill(-child.pid, signal);
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
    }
  };
  /** @param {NodeJS.Signals} signal */
  const forward = signal => {
    terminate(signal);
    if (escalation === undefined) {
      escalation = setTimeout(() => terminate('SIGKILL'), 3000);
      escalation.unref();
    }
  };
  const interrupt = () => forward('SIGINT');
  const stop = () => forward('SIGTERM');
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', stop);
  try {
    return await new Promise((resolve, reject) => {
      child.once('error', error => reject(new Error(`Cannot build Lemma desktop: ${error.message}`)));
      child.once('close', (code, signal) => resolve(code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1)));
    });
  } finally {
    if (escalation !== undefined) clearTimeout(escalation);
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', stop);
  }
}
