import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { userDataRoot } from './runtime.ts';
import { parseJupyterOutputs, type JupyterEnvironment, type JupyterOutput, type KernelExecution } from './jupyter-protocol.ts';

function pythonExecutable(): string {
  if (process.env.LEMMA_PYTHON) return process.env.LEMMA_PYTHON;
  const environment = resolve(process.env.LEMMA_JUPYTER_ENV ?? join(userDataRoot, 'jupyter', '.venv'));
  const managed = join(environment, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  return existsSync(managed) ? managed : 'python3';
}

export async function inspectJupyterEnvironment(signal?: AbortSignal): Promise<JupyterEnvironment> {
  const python = pythonExecutable();
  return await new Promise((resolveEnvironment) => {
    const child = spawn(python, ['-c', 'import sys, jupyter_client, ipykernel; print(sys.version.split()[0])'], { stdio: ['ignore', 'pipe', 'pipe'], signal });
    let output = ''; let diagnostics = ''; let settled = false;
    const finish = (status: JupyterEnvironment['status'], detail?: string): void => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      resolveEnvironment({ status, python, version: status === 'ready' ? output.trim() : null, diagnostics: status === 'ready' ? [] : [detail || diagnostics.trim() || 'Python or Jupyter is unavailable.', 'Run lemma setup-jupyter, or select an environment with LEMMA_PYTHON.'] });
    };
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish('unavailable', 'The Jupyter environment check timed out.'); }, 10_000);
    child.stdout.on('data', (chunk: Buffer) => { output = (output + chunk.toString()).slice(-4096); });
    child.stderr.on('data', (chunk: Buffer) => { diagnostics = (diagnostics + chunk.toString()).slice(-8192); });
    child.once('error', error => finish('unavailable', error.message));
    child.once('close', code => finish(code === 0 && /^\d+\.\d+\.\d+/.test(output.trim()) ? 'ready' : 'unavailable'));
  });
}

interface PendingExecution {
  started: number;
  outputs: JupyterOutput[];
  count: number | null;
  interrupted: boolean;
  callback?: (outputs: JupyterOutput[], executionCount: number | null) => void;
  resolve: (result: KernelExecution) => void;
  timer: ReturnType<typeof setTimeout>;
  interruptTimer?: ReturnType<typeof setTimeout>;
}

/** One service owns this kernel and closes it when its workspace service exits. */
export class JupyterKernel {
  private child: ChildProcessWithoutNullStreams | undefined;
  private kernelPid: number | undefined;
  private ready = false;
  private closed = false;
  private starting: Promise<void> | undefined;
  private stopping: Promise<void> | undefined;
  private pending: PendingExecution | undefined;
  private timeout: number;
  private directory: string;

  constructor(directory: string) {
    this.directory = resolve(directory);
    this.timeout = Number(process.env.LEMMA_JUPYTER_TIMEOUT_MS ?? 120_000);
    if (!Number.isSafeInteger(this.timeout) || this.timeout < 100 || this.timeout > 3_600_000) throw new Error('LEMMA_JUPYTER_TIMEOUT_MS must be an integer from 100 to 3600000.');
  }

  get alive(): boolean { return this.ready && this.child !== undefined; }

  execute(source: string, onOutput?: (outputs: JupyterOutput[], executionCount: number | null) => void): Promise<KernelExecution> {
    if (typeof source !== 'string' || source.length > 40_000 || !source.trim()) return Promise.resolve({ status: 'error', outputs: [], executionCount: null, diagnostics: 'Use nonempty Python source of at most 40000 characters.', durationMs: 0 });
    if (this.closed || this.pending) return Promise.resolve({ status: 'unavailable', outputs: [], executionCount: null, diagnostics: this.closed ? 'The Jupyter kernel is closed.' : 'The shared Jupyter kernel is already executing a cell.', durationMs: 0 });
    return new Promise(resolveExecution => {
      const pending: PendingExecution = {
        started: performance.now(), outputs: [], count: null, interrupted: false, callback: onOutput, resolve: resolveExecution,
        timer: setTimeout(() => { void this.stop('interrupted', 'Execution timed out. The kernel was stopped; run the cell again to start a fresh kernel.'); }, this.timeout + 25_000),
      };
      this.pending = pending;
      void this.start().then(() => {
        if (this.pending !== pending) return;
        if (pending.interrupted) { void this.stop('interrupted', 'Execution interrupted.'); return; }
        this.child?.stdin.write(JSON.stringify({ type: 'execute', source, timeout: this.timeout / 1000 }) + '\n');
      }).catch((error: unknown) => {
        if (this.pending === pending) this.finish('unavailable', error instanceof Error ? error.message : 'Jupyter could not start.');
      });
    });
  }

  interrupt(): void {
    const pending = this.pending;
    if (!pending) return;
    pending.interrupted = true;
    if (!this.ready) { void this.stop('interrupted', 'Execution interrupted while the kernel was starting.'); return; }
    this.child?.stdin.write('{"type":"interrupt"}\n');
    pending.interruptTimer ??= setTimeout(() => { void this.stop('interrupted', 'The cell did not stop after interrupting. The kernel was stopped.'); }, 3000);
  }

  async restart(): Promise<void> {
    if (this.closed) throw new Error('The Jupyter kernel is closed.');
    await this.stop('interrupted', 'The Jupyter kernel was restarted.');
    // A fresh kernel starts lazily on the next execution, avoiding idle resources.
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.stop('interrupted', 'The workspace service stopped.');
  }

  private finish(status: KernelExecution['status'], diagnostics: string, outputs?: JupyterOutput[], executionCount?: number | null): void {
    const pending = this.pending;
    if (!pending) return;
    this.pending = undefined;
    clearTimeout(pending.timer); if (pending.interruptTimer) clearTimeout(pending.interruptTimer);
    pending.resolve({ status: pending.interrupted && status !== 'unavailable' ? 'interrupted' : status, diagnostics, outputs: outputs ?? pending.outputs, executionCount: executionCount === undefined ? pending.count : executionCount, durationMs: performance.now() - pending.started });
  }

  private async start(): Promise<void> {
    if (this.stopping) await this.stopping;
    if (this.closed) throw new Error('The Jupyter kernel is closed.');
    if (this.ready && this.child) return;
    if (this.starting) return this.starting;
    const promise = this.spawnKernel();
    this.starting = promise;
    try { await promise; }
    finally { if (this.starting === promise) this.starting = undefined; }
  }

  private async spawnKernel(): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    if (this.closed || !this.pending) throw new Error('Jupyter startup was cancelled.');
    const child = spawn(pythonExecutable(), ['-u', fileURLToPath(new URL('./jupyter-kernel.py', import.meta.url)), this.directory], { stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    this.child = child;
    this.ready = false;
    this.kernelPid = undefined;
    let buffer = ''; let diagnostics = ''; let bridgeKernelPid: number | undefined;
    child.stdin.on('error', () => { /* Process errors are reported by the close/error handlers. */ });
    return await new Promise<void>((resolveStarted, rejectStarted) => {
      let settled = false;
      const startupTimer = setTimeout(() => {
        const message = 'The Jupyter kernel did not become ready within 25 seconds. Run lemma setup-jupyter to check its environment.';
        fail(new Error(message)); void this.stop('unavailable', message);
      }, 25_000);
      const fail = (error: Error): void => { if (!settled) { settled = true; clearTimeout(startupTimer); rejectStarted(error); } };
      child.stderr.on('data', (chunk: Buffer) => { diagnostics = (diagnostics + chunk.toString()).slice(-8192); });
      child.stdout.on('data', (chunk: Buffer) => {
        buffer += chunk.toString();
        if (buffer.length > 1_048_576) { fail(new Error('Jupyter returned an oversized bridge message.')); void this.stop('unavailable', 'Jupyter returned an oversized bridge message.'); return; }
        let newline: number;
        while ((newline = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
          try {
            const value: unknown = JSON.parse(line);
            if (typeof value !== 'object' || value === null || !('type' in value)) throw new Error('Invalid Jupyter bridge response.');
            if (value.type === 'kernel') {
              if (!('pid' in value) || typeof value.pid !== 'number' || !Number.isSafeInteger(value.pid) || value.pid <= 0) throw new Error('Invalid Jupyter kernel process.');
              bridgeKernelPid = value.pid;
              if (this.child === child) this.kernelPid = value.pid;
            } else if (value.type === 'ready') {
              if (this.child !== child) continue;
              this.ready = true; settled = true; clearTimeout(startupTimer); resolveStarted();
            } else if (value.type === 'output' || value.type === 'result') {
              if (this.child !== child || !this.pending) continue;
              if (!('outputs' in value) || !('executionCount' in value) || (value.executionCount !== null && (typeof value.executionCount !== 'number' || !Number.isSafeInteger(value.executionCount) || value.executionCount < 0))) throw new Error('Invalid Jupyter execution response.');
              const reportedOutputs = parseJupyterOutputs(value.outputs);
              const preserveOutputs = value.type === 'result' && 'terminal' in value && value.terminal === true && 'preserveOutputs' in value && value.preserveOutputs === true;
              const outputs = preserveOutputs ? this.pending.outputs : reportedOutputs;
              const executionCount = preserveOutputs ? this.pending.count : value.executionCount as number | null;
              this.pending.outputs = outputs; this.pending.count = executionCount;
              if (value.type === 'output') this.pending.callback?.(outputs, executionCount);
              else {
                if (!('status' in value) || !['ok', 'error', 'interrupted', 'unavailable'].includes(String(value.status)) || !('diagnostics' in value) || typeof value.diagnostics !== 'string') throw new Error('Invalid Jupyter execution result.');
                if ('terminal' in value && value.terminal === true) void this.stop(value.status as KernelExecution['status'], value.diagnostics);
                else this.finish(value.status as KernelExecution['status'], value.diagnostics, outputs, executionCount);
              }
            } else throw new Error('Unknown Jupyter bridge message.');
          } catch (error) {
            const detail = error instanceof Error ? error.message : 'Invalid Jupyter bridge response.';
            fail(new Error(detail)); void this.stop('unavailable', detail);
          }
        }
      });
      child.once('error', error => { fail(error); if (this.child === child) { this.child = undefined; this.ready = false; this.finish('unavailable', `${error.message} Run lemma setup-jupyter.`); } });
      child.once('close', () => {
        const detail = diagnostics.trim() || 'The Jupyter kernel stopped. Run the cell again to start a fresh kernel.';
        fail(new Error(`${detail} Run lemma setup-jupyter if dependencies are missing.`));
        killOwnedProcess(bridgeKernelPid);
        if (this.child === child) { this.child = undefined; this.ready = false; this.kernelPid = undefined; this.finish('unavailable', detail); }
      });
    });
  }

  private async stop(status: KernelExecution['status'], diagnostics: string): Promise<void> {
    if (this.stopping) { this.finish(status, diagnostics); return this.stopping; }
    const child = this.child;
    const kernelPid = this.kernelPid;
    this.child = undefined; this.ready = false; this.kernelPid = undefined;
    this.finish(status, diagnostics);
    if (!child) return;
    const operation = new Promise<void>(resolveStopped => {
      if (child.exitCode !== null || child.signalCode !== null) { killOwnedProcess(kernelPid); resolveStopped(); return; }
      const timer = setTimeout(() => { killOwnedProcess(kernelPid); killOwnedProcess(child.pid); }, 1500);
      child.once('close', () => { clearTimeout(timer); killOwnedProcess(kernelPid); resolveStopped(); });
      child.stdin.end('{"type":"shutdown"}\n');
    });
    this.stopping = operation;
    try { await operation; }
    finally { if (this.stopping === operation) this.stopping = undefined; }
  }
}

function killOwnedProcess(pid: number | undefined): void {
  if (!pid) return;
  try { process.kill(process.platform === 'win32' ? pid : -pid, 'SIGKILL'); }
  catch { try { process.kill(pid, 'SIGKILL'); } catch { /* Already stopped. */ } }
}
