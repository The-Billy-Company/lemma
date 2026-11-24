// @ts-check
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { dataDirectory, leanProjectDirectory } from '../src/runtime.ts';
import { PROTOCOL_VERSION } from '../src/protocol.ts';
import { prepareNativeProject, runCargo } from './native.mjs';
import { applicationPath, installDesktop } from './install-desktop.mjs';

const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && !['--prepare', '--dev', '--help', '-h'].includes(args[0] ?? ''))) {
  console.error('Usage: lemma desktop [--prepare | --dev]');
  process.exitCode = 1;
} else if (args[0] === '--help' || args[0] === '-h') {
  console.log('Usage: lemma desktop [--prepare | --dev]\n\nOpen the installed Lemma app. --dev runs the native shell from source.');
} else if (args[0] === '--prepare' || args[0] === '--dev') {
  const { nativeRoot, configPath } = await prepareNativeProject();
  if (args[0] === '--prepare') console.log(`Prepared ${configPath}`);
  else process.exitCode = await runCargo(['run', '--locked', '--jobs', '2', '--manifest-path', join(nativeRoot, 'Cargo.toml')]);
} else if (process.platform !== 'darwin') {
  throw new Error('The Lemma desktop app currently supports macOS. Use lemma serve for the browser workspace.');
} else {
  let response;
  try { response = await fetch('http://127.0.0.1:4317/api/health', { signal: AbortSignal.timeout(1000) }); }
  catch { /* No service is running yet; the native shell will check again. */ }
  if (response !== undefined) {
    const health = await response.json().catch(() => undefined);
    if (!response.ok || health === null || typeof health !== 'object' || health.application !== 'lemma' || health.protocolVersion !== PROTOCOL_VERSION) throw new Error('Port 4317 is occupied by an incompatible service. Quit the running Lemma app or stop lemma serve, then reopen Lemma to start the updated service.');
    if (typeof health.dataDirectory === 'string' && health.dataDirectory !== dataDirectory) {
      throw new Error(`Lemma is already running with workspace ${health.dataDirectory}. Quit it before opening ${dataDirectory}.`);
    }
  }
  if (!existsSync(join(applicationPath, 'Contents', 'MacOS', 'Lemma'))) await installDesktop();
  const result = spawnSync('open', ['--env', `LEMMA_DATA_DIR=${dataDirectory}`, '--env', `LEMMA_LEAN_PROJECT=${leanProjectDirectory()}`, applicationPath], { stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
