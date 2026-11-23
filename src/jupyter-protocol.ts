// Shared wire contract for the service, CLI, and notebook UI. No runtime dependencies.
export type JupyterOutput =
  | { output_type: 'stream'; name: 'stdout' | 'stderr'; text: string }
  | { output_type: 'display_data'; data: Record<string, string> }
  | { output_type: 'execute_result'; data: Record<string, string>; execution_count: number | null }
  | { output_type: 'error'; ename: string; evalue: string; traceback: string[] };

export interface KernelExecution {
  status: 'ok' | 'error' | 'interrupted' | 'unavailable';
  outputs: JupyterOutput[];
  executionCount: number | null;
  diagnostics: string;
  durationMs: number;
}
export interface JupyterEnvironment {
  status: 'ready' | 'unavailable';
  python: string;
  version: string | null;
  diagnostics: string[];
}
export interface JupyterRun extends Omit<KernelExecution, 'status'> {
  id: string;
  source: string;
  revision: number;
  session: string;
  status: KernelExecution['status'] | 'running';
}
export interface JupyterState {
  status: 'stopped' | 'idle' | 'busy' | 'unavailable';
  session: string | null;
  diagnostics: string;
  runningId: string | null;
  results: JupyterRun[];
}
export const emptyJupyterState = (): JupyterState => ({ status: 'stopped', session: null, diagnostics: '', runningId: null, results: [] });

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Invalid Jupyter object.');
  return value as Record<string, unknown>;
}
function string(value: unknown, maximum = 524_288): string {
  if (typeof value !== 'string' || value.length > maximum) throw new Error('Invalid Jupyter text.');
  return value;
}
function natural(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('Invalid Jupyter integer.');
  return value;
}
function count(value: unknown): number | null { return value === null ? null : natural(value); }
function choice<const T extends string>(value: unknown, options: readonly T[]): T {
  for (const option of options) if (option === value) return option;
  throw new Error('Invalid Jupyter status.');
}
function strings(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 1024) throw new Error('Invalid Jupyter diagnostics.');
  return value.map(item => string(item));
}
export function parseJupyterOutputs(value: unknown): JupyterOutput[] {
  if (!Array.isArray(value) || value.length > 128) throw new Error('Invalid Jupyter outputs.');
  let size = 0;
  return value.map((item: unknown): JupyterOutput => {
    const output = object(item);
    size += JSON.stringify(output).length;
    if (size > 600_000) throw new Error('Jupyter outputs exceed the size limit.');
    if (output.output_type === 'stream') return { output_type: 'stream', name: choice(output.name, ['stdout', 'stderr']), text: string(output.text) };
    if (output.output_type === 'error') return { output_type: 'error', ename: string(output.ename, 1024), evalue: string(output.evalue), traceback: strings(output.traceback) };
    if (output.output_type !== 'display_data' && output.output_type !== 'execute_result') throw new Error('Invalid Jupyter output type.');
    const bundle = object(output.data);
    const data: Record<string, string> = {};
    for (const mime of ['text/plain', 'text/html', 'text/latex', 'image/png', 'image/jpeg', 'application/json']) if (Object.hasOwn(bundle, mime)) data[mime] = string(bundle[mime]);
    return output.output_type === 'display_data' ? { output_type: 'display_data', data } : { output_type: 'execute_result', data, execution_count: count(output.execution_count) };
  });
}
export function parseJupyterEnvironment(value: unknown): JupyterEnvironment {
  const input = object(value);
  return { status: choice(input.status, ['ready', 'unavailable']), python: string(input.python, 4096), version: input.version === null ? null : string(input.version, 4096), diagnostics: strings(input.diagnostics) };
}
export function parseJupyterState(value: unknown): JupyterState {
  const input = object(value);
  if (!Array.isArray(input.results) || input.results.length > 128) throw new Error('Invalid Jupyter results.');
  const results = input.results.map((item: unknown): JupyterRun => {
    const run = object(item);
    const durationMs = run.durationMs;
    if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) throw new Error('Invalid Jupyter duration.');
    const id = string(run.id, 80);
    if (!/^[a-z][a-z0-9-]*$/.test(id)) throw new Error('Invalid Jupyter block id.');
    return { id, source: string(run.source, 40_000), revision: natural(run.revision), session: string(run.session, 128), status: choice(run.status, ['running', 'ok', 'error', 'interrupted', 'unavailable']), outputs: parseJupyterOutputs(run.outputs), executionCount: count(run.executionCount), diagnostics: string(run.diagnostics), durationMs };
  });
  if (new Set(results.map(run => run.id)).size !== results.length) throw new Error('Duplicate Jupyter result ids.');
  return { status: choice(input.status, ['stopped', 'idle', 'busy', 'unavailable']), session: input.session === null ? null : string(input.session, 128), runningId: input.runningId === null ? null : string(input.runningId, 80), diagnostics: string(input.diagnostics), results };
}
