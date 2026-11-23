import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const runtimeRoot = dirname(dirname(fileURLToPath(import.meta.url)));
export const packageRoot = import.meta.url.endsWith('.ts') ? runtimeRoot : dirname(runtimeRoot);
export const userDataRoot = process.platform === 'darwin'
  ? join(homedir(), 'Library', 'Application Support', 'Lemma')
  : process.platform === 'win32'
    ? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Lemma')
    : join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'lemma');

// Keep existing development notebooks in place when installing from a checkout.
const legacyData = join(packageRoot, 'data');
export const dataDirectory = process.env.LEMMA_DATA_DIR === undefined
  ? existsSync(join(legacyData, 'workspace.json')) ? legacyData : userDataRoot
  : resolve(process.env.LEMMA_DATA_DIR);

// A linked checkout can reuse its prepared libraries; copied installs use a persistent project.
const bundledProject = join(packageRoot, 'lean');
export function leanProjectDirectory(): string {
  return process.env.LEMMA_LEAN_PROJECT === undefined
    ? existsSync(join(bundledProject, '.lake')) ? bundledProject : join(userDataRoot, 'lean')
    : resolve(process.env.LEMMA_LEAN_PROJECT);
}
