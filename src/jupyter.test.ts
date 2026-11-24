import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { JupyterKernel, inspectJupyterEnvironment } from './jupyter.ts';
import type { JupyterOutput, KernelExecution } from './jupyter-protocol.ts';

function plain(result: KernelExecution): string {
  return result.outputs.map(output => output.output_type === 'stream' ? output.text : output.output_type === 'error' ? `${output.ename}: ${output.evalue}` : output.data['text/plain'] ?? '').join('');
}

test('Jupyter reports a missing selected interpreter and keeps execution failures recoverable', { timeout: 10_000 }, async context => {
  const directory = await mkdtemp(join(tmpdir(), 'lemma-jupyter-missing-'));
  const previous = process.env.LEMMA_PYTHON;
  process.env.LEMMA_PYTHON = join(directory, 'missing-python');
  const kernel = new JupyterKernel(directory);
  context.after(async () => { await kernel.close(); await rm(directory, { recursive: true, force: true }); });
  try {
    const environment = await inspectJupyterEnvironment();
    assert.equal(environment.status, 'unavailable');
    assert.match(environment.diagnostics.join('\n'), /setup-jupyter/);
    const result = await kernel.execute('1 + 1');
    assert.equal(result.status, 'unavailable');
    assert.match(result.diagnostics, /ENOENT|missing-python/);
  } finally {
    if (previous === undefined) delete process.env.LEMMA_PYTHON; else process.env.LEMMA_PYTHON = previous;
  }
});

test('terminal bridge exceptions retain streamed output and counts without replacing complete terminal results', { timeout: 10_000, skip: process.platform === 'win32' }, async context => {
  const directory = await mkdtemp(join(tmpdir(), 'lemma-jupyter-terminal-'));
  const interpreter = join(directory, 'bridge-fixture.mjs');
  await writeFile(interpreter, `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const emit = value => process.stdout.write(JSON.stringify(value) + '\\n');
emit({ type: 'ready' });
for await (const line of createInterface({ input: process.stdin })) {
  const command = JSON.parse(line);
  if (command.type === 'shutdown') break;
  if (command.type !== 'execute') continue;
  const configuration = JSON.parse(command.source);
  emit({ type: 'output', outputs: [{ output_type: 'stream', name: 'stdout', text: 'streamed output' }], executionCount: 7 });
  emit({ type: 'result', terminal: true, preserveOutputs: configuration.preserve, status: configuration.status,
    outputs: configuration.preserve ? [] : [{ output_type: 'stream', name: 'stdout', text: 'complete output' }],
    executionCount: configuration.preserve ? null : 9, diagnostics: 'terminal bridge result' });
}
`);
  await chmod(interpreter, 0o755);
  const previous = process.env.LEMMA_PYTHON;
  process.env.LEMMA_PYTHON = interpreter;
  context.after(async () => { await rm(directory, { recursive: true, force: true }); });
  try {
    for (const status of ['unavailable', 'interrupted'] as const) {
      for (const preserve of [true, false]) {
        const kernel = new JupyterKernel(directory);
        try {
          const result = await kernel.execute(JSON.stringify({ status, preserve }));
          assert.equal(result.status, status);
          assert.equal(plain(result), preserve ? 'streamed output' : 'complete output');
          assert.equal(result.executionCount, preserve ? 7 : 9);
          assert.equal(kernel.alive, false, 'The terminal result must mark its session lost before resolving.');
        } finally { await kernel.close(); }
      }
    }
  } finally {
    if (previous === undefined) delete process.env.LEMMA_PYTHON; else process.env.LEMMA_PYTHON = previous;
  }
});

test('real Jupyter shares variables, emits plots and errors, interrupts, restarts, and closes its kernel', { timeout: 90_000 }, async context => {
  const environment = await inspectJupyterEnvironment();
  if (environment.status !== 'ready') { context.skip('Run lemma setup-jupyter to enable the real kernel integration test.'); return; }
  const directory = await mkdtemp(join(tmpdir(), 'lemma-jupyter-'));
  const kernel = new JupyterKernel(directory);
  context.after(async () => { await kernel.close(); await rm(directory, { recursive: true, force: true }); });

  const first = await kernel.execute('shared_value = 6\nprint("hello")\nshared_value * 7');
  assert.equal(first.status, 'ok', first.diagnostics);
  assert.equal(first.executionCount, 1, 'Hidden kernel initialization must not consume user execution numbers.');
  assert.match(plain(first), /hello\n42/);
  assert.equal(plain(await kernel.execute('shared_value + 1')), '7');

  const failed = await kernel.execute('raise ValueError("visible error")');
  assert.equal(failed.status, 'error');
  assert.ok(failed.outputs.some(output => output.output_type === 'error' && output.ename === 'ValueError' && output.evalue === 'visible error'));
  assert.equal(plain(await kernel.execute('shared_value')), '6', 'A Python exception must leave the session usable.');

  const rich = await kernel.execute('from IPython.display import display, HTML, JSON\ndisplay(HTML("<b>hello</b>"))\ndisplay(JSON({"answer": 42}))\nimport matplotlib.pyplot as plt\nplt.plot([0, 1], [0, 1])\nplt.show()');
  assert.equal(rich.status, 'ok', rich.diagnostics);
  assert.ok(rich.outputs.some(output => output.output_type === 'display_data' && output.data['text/html'] === '<b>hello</b>'));
  assert.ok(rich.outputs.some(output => output.output_type === 'display_data' && JSON.parse(output.data['application/json'] ?? 'null')?.answer === 42));
  assert.ok(rich.outputs.some(output => output.output_type === 'display_data' && (output.data['image/png']?.length ?? 0) > 1000));
  const replaced = await kernel.execute('from IPython.display import display\nhandle = display("before", display_id=True)\nhandle.update("after")');
  assert.equal(replaced.outputs.length, 1);
  assert.match(plain(replaced), /after/);
  assert.doesNotMatch(plain(replaced), /before/);
  const fullOutput = await kernel.execute('from IPython.display import display\nfor i in range(96):\n    display("before", display_id="shared" if i < 2 else None)\ndisplay("after", display_id="shared", update=True);');
  assert.equal(fullOutput.status, 'ok', fullOutput.diagnostics);
  assert.equal(fullOutput.outputs.length, 96);
  assert.equal(fullOutput.diagnostics, '', 'Replacing existing displays must not consume additional output slots.');
  for (const output of fullOutput.outputs.slice(0, 2)) {
    assert.ok(output.output_type === 'display_data');
    assert.equal(output.data['text/plain'], "'after'", 'Every display with the same display_id must update.');
  }
  const largeUpdate = await kernel.execute('handle = display("x" * 130000, display_id=True)\nhandle.update("y" * 130000)');
  assert.equal(largeUpdate.status, 'ok', largeUpdate.diagnostics);
  assert.equal(largeUpdate.outputs.length, 1);
  assert.equal(largeUpdate.diagnostics, '', 'Replacement size must exclude the display being replaced.');
  assert.equal(plain(largeUpdate), "'" + 'y'.repeat(130000) + "'");
  const clearedOutput = await kernel.execute('from IPython.display import clear_output\nprint("before")\nclear_output(wait=True)\nprint("after")');
  assert.match(plain(clearedOutput), /after/);
  assert.doesNotMatch(plain(clearedOutput), /before/);
  const oversized = await kernel.execute('print("x" * 300000)');
  assert.equal(oversized.status, 'ok');
  assert.match(oversized.diagnostics, /truncated/);
  assert.ok(JSON.stringify(oversized.outputs).length < 300_000);
  const input = await kernel.execute('input("cannot prompt")');
  assert.equal(input.status, 'error', 'Interactive input must fail promptly instead of blocking the kernel.');

  let signalStarted: (() => void) | undefined;
  const started = new Promise<void>(resolveStarted => { signalStarted = resolveStarted; });
  const running = kernel.execute('import time\nprint("sleep started", flush=True)\ntime.sleep(60)', (outputs: JupyterOutput[]) => {
    if (outputs.some(output => output.output_type === 'stream' && output.text.includes('sleep started'))) signalStarted?.();
  });
  await Promise.race([started, delay(5000).then(() => { throw new Error('The long-running cell did not publish live output.'); })]);
  assert.equal((await kernel.execute('99')).status, 'unavailable', 'The runtime must reject overlapping execution.');
  kernel.interrupt();
  assert.equal((await running).status, 'interrupted');
  assert.equal(plain(await kernel.execute('shared_value')), '6', 'Interrupting must preserve variables in a cooperative kernel.');

  const pidResult = await kernel.execute('import os\nos.getpid()');
  const kernelPid = Number(plain(pidResult));
  assert.ok(Number.isSafeInteger(kernelPid) && kernelPid > 0);
  await kernel.restart();
  assert.throws(() => process.kill(kernelPid, 0), /ESRCH/, 'Restarting must terminate the old owned kernel.');
  const cleared = await kernel.execute('shared_value');
  assert.equal(cleared.status, 'error');
  assert.match(plain(cleared), /NameError/);
  const freshPid = Number(plain(await kernel.execute('import os\nos.getpid()')));
  await kernel.close();
  assert.throws(() => process.kill(freshPid, 0), /ESRCH/, 'Closing must terminate the owned kernel process.');
});

test('interrupting before kernel startup settles the request and permits a later run', { timeout: 40_000 }, async context => {
  const environment = await inspectJupyterEnvironment();
  if (environment.status !== 'ready') { context.skip('Run lemma setup-jupyter to enable the real kernel integration test.'); return; }
  const directory = await mkdtemp(join(tmpdir(), 'lemma-jupyter-startup-'));
  const kernel = new JupyterKernel(directory);
  context.after(async () => { await kernel.close(); await rm(directory, { recursive: true, force: true }); });
  const starting = kernel.execute('1 + 1');
  kernel.interrupt();
  assert.equal((await starting).status, 'interrupted');
  assert.equal(plain(await kernel.execute('2 + 2')), '4');
});

test('a cell that ignores interrupts times out, discards the kernel session, and permits a fresh run', { timeout: 40_000 }, async context => {
  const environment = await inspectJupyterEnvironment();
  if (environment.status !== 'ready') { context.skip('Run lemma setup-jupyter to enable the real kernel integration test.'); return; }
  const directory = await mkdtemp(join(tmpdir(), 'lemma-jupyter-timeout-'));
  const previous = process.env.LEMMA_JUPYTER_TIMEOUT_MS;
  process.env.LEMMA_JUPYTER_TIMEOUT_MS = '300';
  let kernel: JupyterKernel;
  try { kernel = new JupyterKernel(directory); }
  finally { if (previous === undefined) delete process.env.LEMMA_JUPYTER_TIMEOUT_MS; else process.env.LEMMA_JUPYTER_TIMEOUT_MS = previous; }
  context.after(async () => { await kernel.close(); await rm(directory, { recursive: true, force: true }); });
  const stopped = await kernel.execute('import signal, time\nsignal.signal(signal.SIGINT, signal.SIG_IGN)\nprint("kept partial output", flush=True)\ntime.sleep(60)');
  assert.equal(stopped.status, 'interrupted');
  assert.match(stopped.diagnostics, /timeout/);
  assert.match(plain(stopped), /kept partial output/);
  assert.equal(kernel.alive, false, 'The server must see the lost session before the execution resolves.');
  const fresh = await kernel.execute('10 + 1');
  assert.equal(fresh.status, 'ok', fresh.diagnostics);
  assert.equal(plain(fresh), '11');
});

test('the Python bridge reaps its kernel when its owner disconnects stdin', { timeout: 30_000 }, async context => {
  const environment = await inspectJupyterEnvironment();
  if (environment.status !== 'ready') { context.skip('Run lemma setup-jupyter to enable the real kernel integration test.'); return; }
  const directory = await mkdtemp(join(tmpdir(), 'lemma-jupyter-disconnect-'));
  const child = spawn(environment.python, ['-u', fileURLToPath(new URL('./jupyter-kernel.py', import.meta.url)), directory], { stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise<number | null>((resolveExit, reject) => { child.once('error', reject); child.once('close', resolveExit); });
  let kernelPid: number | undefined;
  let buffer = ''; let diagnostics = '';
  child.stderr.on('data', (chunk: Buffer) => { diagnostics += chunk.toString(); });
  context.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); await exited; await rm(directory, { recursive: true, force: true }); });
  await new Promise<void>((resolveReady, reject) => {
    child.once('error', reject);
    child.once('close', () => reject(new Error(`Bridge exited before ready: ${diagnostics}`)));
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      let index: number;
      while ((index = buffer.indexOf('\n')) !== -1) {
        const value = JSON.parse(buffer.slice(0, index)) as { type: string; pid?: number };
        buffer = buffer.slice(index + 1);
        if (value.type === 'kernel') kernelPid = value.pid;
        if (value.type === 'ready') resolveReady();
      }
    });
  });
  assert.ok(kernelPid);
  const disconnectedKernelPid = kernelPid;
  child.stdin.end();
  assert.equal(await exited, 0, diagnostics);
  assert.throws(() => process.kill(disconnectedKernelPid, 0), /ESRCH/, 'Owner disconnect must reap the kernel before the bridge exits.');
});
