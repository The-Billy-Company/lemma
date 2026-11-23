// @ts-check
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const staging = await mkdtemp(join(root, '.lemma-build-'));
const output = join(staging, 'dist');
const destination = join(root, 'dist');
const previous = join(staging, 'previous');
try {
  const result = spawnSync(process.execPath, [join(root, 'node_modules/typescript/lib/tsc.js'), '-p', join(root, 'tsconfig.build.json'), '--outDir', output], { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exitCode = result.status ?? 1;
  else {
    await copyFile(join(root, 'src/jupyter-kernel.py'), join(output, 'src/jupyter-kernel.py'));
    await mkdir(join(output, 'jupyter'), { recursive: true });
    await copyFile(join(root, 'jupyter/requirements.txt'), join(output, 'jupyter/requirements.txt'));
    await mkdir(join(output, 'web'), { recursive: true });
    for (const file of ['index.html', 'style.css']) await copyFile(join(root, 'web', file), join(output, 'web', file));
    let backedUp = false;
    try { await rename(destination, previous); backedUp = true; }
    catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error; }
    try { await rename(output, destination); }
    catch (error) { if (backedUp) await rename(previous, destination); throw error; }
  }
} finally {
  await rm(staging, { recursive: true, force: true });
}
