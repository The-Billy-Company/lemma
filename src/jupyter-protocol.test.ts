import assert from 'node:assert/strict';
import test from 'node:test';
import { applyAction, initialWorkspace, parseAction, parseWorkspace } from './model.ts';
import { compileWorkspace } from './lean.ts';
import { emptyJupyterState, parseJupyterOutputs, parseJupyterState } from './jupyter-protocol.ts';

test('Python extends saved blocks compatibly and remains independent of Lean source', () => {
  const legacy = { ...initialWorkspace(), blocks: [{ id: 'legacy', kind: 'text', title: '', content: '', lean: '' }] };
  assert.equal(parseWorkspace(legacy).blocks[0]?.python, '');
  let workspace = applyAction(initialWorkspace(), { type: 'add', kind: 'python', python: 'n = 7' });
  workspace = applyAction(workspace, { type: 'add', kind: 'theorem', content: '1 + 1 = 2' });
  const compiled = compileWorkspace(workspace);
  assert.equal(compiled.autoCheck, true, 'A Python cell must not suppress supported automatic Lean checks.');
  assert.doesNotMatch(compiled.source, /n = 7/);
  workspace = applyAction(workspace, { type: 'update', id: 'python', patch: { python: 'n = 8', lean: 'def n := 8' } });
  assert.equal(workspace.blocks[0]?.python, 'n = 8');
  assert.match(compileWorkspace(workspace).source, /def n := 8/);
  assert.throws(() => parseAction({ type: 'add', kind: 'python', python: 42 }), /Python source/);
  assert.throws(() => parseAction({ type: 'update', id: 'python', patch: { python: 'x'.repeat(40_001) } }), /at most/);
});

test('Jupyter boundary validation accepts structured outputs and rejects malformed or oversized data', () => {
  assert.deepEqual(parseJupyterState(emptyJupyterState()), emptyJupyterState());
  const outputs = [{ output_type: 'stream', name: 'stdout', text: 'hello' }, { output_type: 'execute_result', execution_count: 1, data: { 'text/plain': '49', 'application/javascript': 'alert(1)' } }];
  const parsed = parseJupyterOutputs(outputs);
  assert.deepEqual(parsed[1], { output_type: 'execute_result', execution_count: 1, data: { 'text/plain': '49' } });
  assert.throws(() => parseJupyterOutputs([{ output_type: 'stream', name: 'other', text: '' }]), /Jupyter/);
  assert.throws(() => parseJupyterOutputs([{ output_type: 'execute_result', execution_count: -1, data: {} }]), /integer/);
  assert.throws(() => parseJupyterOutputs([{ output_type: 'stream', name: 'stdout', text: 'x'.repeat(600_001) }]), /size limit/);
});
