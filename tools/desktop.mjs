// @ts-check
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { packageRoot as workspaceRoot, userDataRoot, dataDirectory, leanProjectDirectory } from '../src/runtime.ts';

const sourceRoot = join(workspaceRoot, 'src-tauri');
// Installed packages may be read-only. Keep native build products in user storage.
const installed = !existsSync(join(workspaceRoot, 'src', 'server.ts'));
const nativeRoot = installed ? join(userDataRoot, 'desktop', 'src-tauri') : sourceRoot;
const argumentsList = process.argv.slice(2);
if (argumentsList.length > 1 || (argumentsList.length === 1 && argumentsList[0] !== '--prepare')) {
  console.error('Usage: lemma desktop [--prepare]');
  process.exitCode = 1;
} else {
  await mkdir(nativeRoot, { recursive: true });
  if (installed) {
    for (const file of ['Cargo.toml', 'Cargo.lock', 'build.rs', 'src', 'icons']) {
      await cp(join(sourceRoot, file), join(nativeRoot, file), { recursive: true });
    }
    const config = JSON.parse(await readFile(join(sourceRoot, 'tauri.conf.json'), 'utf8'));
    config.build.frontendDist = join(workspaceRoot, 'web');
    await writeFile(join(nativeRoot, 'tauri.conf.json'), JSON.stringify(config, null, 2) + '\n');
  }
  const configPath = join(nativeRoot, 'runtime.json');
  await writeFile(`${configPath}.tmp`, JSON.stringify({ workspaceRoot, nodePath: process.execPath }, null, 2) + '\n');
  await rename(`${configPath}.tmp`, configPath);
  if (argumentsList[0] === '--prepare') {
    console.log(`Prepared ${configPath}`);
  } else {
    const child = spawn('cargo', ['run', '--jobs', '2', '--manifest-path', join(nativeRoot, 'Cargo.toml')], {
      cwd: workspaceRoot,
      env: { ...process.env, LEMMA_DATA_DIR: dataDirectory, LEMMA_LEAN_PROJECT: leanProjectDirectory() },
      stdio: 'inherit',
      detached: process.platform !== 'win32',
    });
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let escalation;
    /** @param {NodeJS.Signals} signal */
    const terminate = (signal) => {
      const pid = child.pid;
      if (pid === undefined) return;
      try {
        if (process.platform === 'win32') child.kill(signal);
        else process.kill(-pid, signal);
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
      }
    };
    /** @param {NodeJS.Signals} signal */
    const forward = (signal) => {
      terminate(signal);
      if (escalation === undefined) {
        escalation = setTimeout(() => terminate('SIGKILL'), 3000);
        escalation.unref();
      }
    };
    const onInterrupt = () => forward('SIGINT');
    const onTerminate = () => forward('SIGTERM');
    process.once('SIGINT', onInterrupt);
    process.once('SIGTERM', onTerminate);
    child.once('error', (error) => {
      console.error(`Cannot launch Lemma: ${error.message}`);
      process.exitCode = 1;
    });
    child.once('close', (code, signal) => {
      if (escalation !== undefined) clearTimeout(escalation);
      process.removeListener('SIGINT', onInterrupt);
      process.removeListener('SIGTERM', onTerminate);
      process.exitCode = code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1);
    });
  }
}
