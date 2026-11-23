// @ts-check
import { spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { packageRoot, runtimeRoot, userDataRoot } from '../src/runtime.ts';

const arguments_ = process.argv.slice(2);
if (arguments_.length) {
  if (arguments_.length === 1 && ['--help', '-h', 'help'].includes(arguments_[0] ?? '')) {
    console.log('Usage: lemma setup-jupyter\n\nPrepare the managed Jupyter, SymPy, and Matplotlib environment.\nLEMMA_JUPYTER_ENV selects its directory; LEMMA_PYTHON selects the base interpreter.');
  } else {
    console.error('Unexpected setup-jupyter arguments. Run lemma setup-jupyter --help.');
    process.exitCode = 1;
  }
} else await setup();

async function setup() {
  const environment = resolve(process.env.LEMMA_JUPYTER_ENV ?? join(userDataRoot, 'jupyter', '.venv'));
  const python = join(environment, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');

  /** @param {string} executable @param {string[]} args */
  async function run(executable, args) {
    const child = spawn(executable, args, { stdio: 'inherit' });
    const forward = () => { child.kill('SIGTERM'); };
    process.once('SIGINT', forward);
    process.once('SIGTERM', forward);
    try {
      await new Promise((resolveRun, reject) => {
        child.once('error', reject);
        child.once('exit', (code, signal) => code === 0 ? resolveRun(undefined) : reject(new Error(`${executable} exited ${signal ?? code}.`)));
      });
    } finally {
      process.removeListener('SIGINT', forward);
      process.removeListener('SIGTERM', forward);
    }
  }

  try {
    let exists = false;
    try { await access(python); exists = true; }
    catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error; }
    if (!exists) {
      console.log(`Creating Jupyter environment: ${environment}`);
      await run(process.env.LEMMA_PYTHON ?? 'python3', ['-m', 'venv', environment]);
    }
    let requirements = join(runtimeRoot, 'jupyter', 'requirements.txt');
    try { await access(requirements); }
    catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      requirements = join(packageRoot, 'jupyter', 'requirements.txt');
    }
    await run(python, ['-m', 'pip', 'install', '--disable-pip-version-check', '-r', requirements]);
    await run(python, ['-c', 'import ipykernel, jupyter_client, sympy, matplotlib; print("Jupyter, SymPy, and Matplotlib are ready.")']);
    console.log(`Python: ${python}`);
    if (process.env.LEMMA_PYTHON) console.log('Unset LEMMA_PYTHON to use this managed environment, or point it at the Python printed above.');
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Jupyter setup failed.');
    process.exitCode = 1;
  }
}
