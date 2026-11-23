import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Block, Workspace } from './model.ts';
import { leanProjectDirectory } from './runtime.ts';
import { formalizationContexts, formalizationCorrespondence, type CorrespondenceStatus } from './formalization.ts';

export interface LeanResult {
  status: 'verified' | 'failed' | 'unavailable';
  diagnostics: string;
  durationMs: number;
  version: string | null;
}

export interface LeanEnvironment {
  status: 'ready' | 'unavailable';
  projectRoot: string;
  toolchain: string;
  version: string | null;
  lake: string | null;
  libraries: {
    name: 'Mathlib' | 'Cslib';
    revision: string;
    source: boolean;
    compiled: boolean;
  }[];
  diagnostics: string[];
}

export interface BlockConversion {
  id: string;
  status: 'generated' | 'attached' | 'unformalized';
  reason: string;
  source: string;
  correspondence: CorrespondenceStatus | 'generated';
  correspondenceReason: string;
}

export interface Compilation {
  source: string;
  blocks: BlockConversion[];
  autoCheck: boolean;
}

type Domain = 'Nat' | 'Int';
type TermOperator = '+' | '-' | '*' | '/' | '%' | '^';
type Comparison = '=' | '≠' | '≤' | '≥' | '<' | '>';
type LogicalOperator = '∧' | '∨' | '→' | '↔';
type Term =
  | { kind: 'literal'; value: string }
  | { kind: 'variable'; name: string }
  | { kind: 'negative'; term: Term }
  | { kind: 'binary'; operator: TermOperator; left: Term; right: Term };
type Proposition =
  | { kind: 'truth'; value: boolean }
  | { kind: 'comparison'; operator: Comparison; left: Term; right: Term }
  | { kind: 'not'; proposition: Proposition }
  | { kind: 'logical'; operator: LogicalOperator; left: Proposition; right: Proposition };
interface Binder { name: string; domain: Domain }
interface Formula { binders: Binder[]; proposition: Proposition; domain: Domain }

const translations: Readonly<Record<string, string>> = {
  '∀': 'forall', 'ℕ': 'Nat', 'ℤ': 'Int', '≤': '<=', '≥': '>=', '≠': '!=',
  '∧': 'and', '∨': 'or', '¬': 'not', '→': '->', '↔': '<->', '·': '*', '==': '=',
};
const comparisons: Readonly<Record<string, Comparison>> = { '=': '=', '!=': '≠', '<=': '≤', '>=': '≥', '<': '<', '>': '>' };

function ownValue<T>(mapping: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(mapping, key) ? mapping[key] : undefined;
}

function tokensFor(content: string): string[] {
  let input = content.trim();
  if (input.startsWith('$$') && input.endsWith('$$')) input = input.slice(2, -2).trim();
  else if (input.startsWith('$') && input.endsWith('$')) input = input.slice(1, -1).trim();
  if (!input || input.length > 4000) throw new Error('Enter a formula of at most 4,000 characters, or attach Lean source.');
  const pattern = /\s+|<->|->|<=|>=|!=|==|[(),:+*/%^=<>\-∀ℕℤ≤≥≠∧∨¬→↔·]|[0-9]+|[\p{L}_][\p{L}\p{N}_']*/uy;
  const tokens: string[] = [];
  let offset = 0;
  while (offset < input.length) {
    pattern.lastIndex = offset;
    const found = pattern.exec(input);
    if (found === null) throw new Error('This notation is not supported by the automatic converter. Attach Lean source to formalize it.');
    const raw = found[0];
    offset = pattern.lastIndex;
    if (/^\s+$/.test(raw)) continue;
    if (raw.length > 100) throw new Error('A formula token is too long for automatic conversion.');
    tokens.push(ownValue(translations, raw) ?? raw);
    if (tokens.length > 512) throw new Error('This formula exceeds the automatic converter’s 512-token limit.');
  }
  return tokens;
}

class FormulaParser {
  private index = 0;
  private readonly binders: Binder[] = [];
  private readonly variables = new Set<string>();
  private negative = false;
  private readonly tokens: readonly string[];
  constructor(tokens: readonly string[]) { this.tokens = tokens; }
  private peek(): string | undefined { return this.tokens[this.index]; }
  private take(): string {
    const value = this.tokens[this.index++];
    if (value === undefined) throw new Error('The formula is incomplete.');
    return value;
  }
  private expect(value: string): void {
    if (this.take() !== value) throw new Error(`Expected “${value}” in the formula.`);
  }
  parse(): Formula {
    while (this.peek() === 'forall') {
      this.take();
      const parenthesized = this.peek() === '(';
      if (parenthesized) this.take();
      const names: string[] = [];
      while (this.peek() !== ':') {
        const name = this.take();
        if (!/^[\p{L}_][\p{L}\p{N}_']*$/u.test(name) || ['forall', 'and', 'or', 'not', 'True', 'False', 'Nat', 'Int'].includes(name)) throw new Error('Quantifiers need variable names followed by : Nat or : Int.');
        names.push(name);
      }
      if (names.length === 0) throw new Error('A quantifier needs at least one variable.');
      this.expect(':');
      const domain = this.take();
      if (domain !== 'Nat' && domain !== 'Int') throw new Error('Automatic quantifiers currently support Nat and Int. Other domains can use attached Lean.');
      for (const name of names) {
        if (this.variables.has(name)) throw new Error(`Variable ${name} is bound more than once.`);
        this.variables.add(name);
        this.binders.push({ name, domain });
      }
      if (parenthesized) this.expect(')');
      this.expect(',');
    }
    const proposition = this.equivalence();
    if (this.peek() !== undefined) throw new Error('The whole block must be one supported formula; put explanations in a text block.');
    const domain = this.binders[0]?.domain ?? 'Int';
    if (this.binders.some(binder => binder.domain !== domain)) throw new Error('Mixed arithmetic domains need explicit Lean source.');
    if (domain === 'Nat' && this.negative) throw new Error('Negative literals need Int; Nat subtraction uses truncated subtraction.');
    return { binders: this.binders, proposition, domain };
  }
  private equivalence(): Proposition {
    const left = this.implication();
    if (this.peek() !== '<->') return left;
    this.take();
    return { kind: 'logical', operator: '↔', left, right: this.equivalence() };
  }
  private implication(): Proposition {
    const left = this.disjunction();
    const token = this.peek();
    if (token === '->') {
      this.take();
      return { kind: 'logical', operator: '→', left, right: this.implication() };
    }
    return left;
  }
  private disjunction(): Proposition {
    let left = this.conjunction();
    while (this.peek() === 'or') { this.take(); left = { kind: 'logical', operator: '∨', left, right: this.conjunction() }; }
    return left;
  }
  private conjunction(): Proposition {
    let left = this.atom();
    while (this.peek() === 'and') { this.take(); left = { kind: 'logical', operator: '∧', left, right: this.atom() }; }
    return left;
  }
  private parenthesesContainProposition(): boolean {
    let depth = 0;
    for (let cursor = this.index; cursor < this.tokens.length; cursor += 1) {
      const token = this.tokens[cursor];
      if (token === '(') depth += 1;
      if (token === ')') {
        depth -= 1;
        if (depth === 0) {
          const after = this.tokens[cursor + 1];
          return after === undefined || (!['+', '-', '*', '/', '%', '^'].includes(after) && ownValue(comparisons, after) === undefined);
        }
      }
    }
    throw new Error('A parenthesis is not closed.');
  }
  private atom(): Proposition {
    if (this.peek() === 'not') { this.take(); return { kind: 'not', proposition: this.atom() }; }
    if (this.peek() === 'True' || this.peek() === 'False') return { kind: 'truth', value: this.take() === 'True' };
    if (this.peek() === '(' && this.parenthesesContainProposition()) {
      this.take();
      const result = this.equivalence();
      this.expect(')');
      return result;
    }
    const left = this.term();
    const operator = ownValue(comparisons, this.take());
    if (operator === undefined) throw new Error('Arithmetic propositions need a comparison such as =, ≤, or <.');
    return { kind: 'comparison', operator, left, right: this.term() };
  }
  private term(minimum = 0): Term {
    let left = this.termAtom();
    const precedence: Readonly<Record<string, number>> = { '+': 10, '-': 10, '*': 20, '/': 20, '%': 20, '^': 30 };
    while (true) {
      const token = this.peek();
      const rank = token === undefined ? undefined : ownValue(precedence, token);
      if (token === undefined || rank === undefined || rank < minimum) break;
      this.take();
      if (token !== '+' && token !== '-' && token !== '*' && token !== '/' && token !== '%' && token !== '^') throw new Error('Unsupported arithmetic operator.');
      left = { kind: 'binary', operator: token, left, right: this.term(rank + (token === '^' ? 0 : 1)) };
    }
    return left;
  }
  private termAtom(): Term {
    const token = this.take();
    if (token === '(') { const result = this.term(); this.expect(')'); return result; }
    if (token === '-') { this.negative = true; return { kind: 'negative', term: this.term(30) }; }
    if (/^\d+$/.test(token)) return { kind: 'literal', value: token.replace(/^0+(?=\d)/, '') };
    if (this.variables.has(token)) return { kind: 'variable', name: token };
    throw new Error(`“${token}” is not a bound arithmetic variable or integer. Use an explicit quantifier or attach Lean source.`);
  }
}

function renderTerm(term: Term): string {
  switch (term.kind) {
    case 'literal': return term.value;
    case 'variable': return `«${term.name}»`;
    case 'negative': return `(-${renderTerm(term.term)})`;
    case 'binary': return `(${renderTerm(term.left)} ${term.operator} ${renderTerm(term.right)})`;
  }
}

function renderProposition(proposition: Proposition, domain: Domain): string {
  switch (proposition.kind) {
    case 'truth': return proposition.value ? 'True' : 'False';
    case 'comparison': return `((${renderTerm(proposition.left)} : ${domain}) ${proposition.operator} (${renderTerm(proposition.right)} : ${domain}))`;
    case 'not': return `¬(${renderProposition(proposition.proposition, domain)})`;
    case 'logical': return `(${renderProposition(proposition.left, domain)} ${proposition.operator} ${renderProposition(proposition.right, domain)})`;
  }
}

function safeComment(value: string): string {
  return value.replace(/[\r\n\u2028\u2029]/g, ' ').replaceAll('/-', '/ -').replaceAll('-/', '- /');
}

function convertBlock(block: Block, preceding: readonly Block[], contextHash: string): BlockConversion {
  const unformalized = (reason: string): BlockConversion => ({ id: block.id, status: 'unformalized', reason, source: '', correspondence: 'none', correspondenceReason: 'This block has no formal statement to compare with its mathematics.' });
  if (block.kind === 'python' && !block.lean.trim()) return unformalized('Python cell runs in the shared Jupyter kernel.');
  if (block.lean.trim()) {
    const correspondence = formalizationCorrespondence(block, preceding, contextHash);
    return { id: block.id, status: 'attached', reason: `Authored Lean source. Checked only when you explicitly run Check Lean. ${correspondence.reason}`, source: block.lean.trim(), correspondence: correspondence.status, correspondenceReason: correspondence.reason };
  }
  if (block.kind !== 'theorem' && block.kind !== 'example') return unformalized(block.kind === 'text' ? 'Text remains part of your project without being treated as a formal claim.' : 'Attach Lean source to formalize this definition.');
  try {
    const formula = new FormulaParser(tokensFor(block.content)).parse();
    const name = `block_${block.id.replace(/[^a-zA-Z0-9_]/g, '_')}`;
    const binders = formula.binders.map(binder => `∀ («${binder.name}» : ${binder.domain}), `).join('');
    const declaration = block.kind === 'example' ? 'example' : `theorem ${name}`;
    const intro = formula.binders.length > 0 ? `\n  intro ${formula.binders.map(binder => `«${binder.name}»`).join(' ')}` : '';
    const source = `${declaration} : ${binders}${renderProposition(formula.proposition, formula.domain)} := by${intro}\n  ${formula.binders.length > 0 ? 'omega' : 'decide'}`;
    return { id: block.id, status: 'generated', reason: `Translated a parsed ${formula.domain} arithmetic proposition. Unquantified arithmetic uses Int. Lean must still check the proof attempt.`, source, correspondence: 'generated', correspondenceReason: 'The formal statement was generated directly from the current formula using the supported arithmetic grammar.' };
  } catch (error: unknown) {
    return unformalized(error instanceof Error ? error.message : 'Attach Lean source for this notation.');
  }
}

function codeWithoutCommentsAndStrings(source: string): string {
  let output = '';
  let index = 0;
  let depth = 0;
  let string = false;
  let line = false;
  while (index < source.length) {
    const char = source[index] ?? '';
    const next = source[index + 1];
    if (line) {
      output += char === '\n' ? '\n' : ' ';
      if (char === '\n') line = false;
      index += 1;
    } else if (depth > 0) {
      if (char === '/' && next === '-') { depth += 1; output += '  '; index += 2; }
      else if (char === '-' && next === '/') { depth -= 1; output += '  '; index += 2; }
      else { output += char === '\n' ? '\n' : ' '; index += 1; }
    } else if (string) {
      if (char === '\\') { output += '  '; index += 2; }
      else { if (char === '"') string = false; output += char === '\n' ? '\n' : ' '; index += 1; }
    } else if (char === '-' && next === '-') { line = true; output += '  '; index += 2; }
    else if (char === '/' && next === '-') { depth = 1; output += '  '; index += 2; }
    else if (char === '"') { string = true; output += ' '; index += 1; }
    else { output += char; index += 1; }
  }
  return output;
}

export function compileWorkspace(workspace: Workspace): Compilation {
  const contexts = formalizationContexts(workspace.blocks);
  const blocks = workspace.blocks.map((block, index) => convertBlock(block, workspace.blocks.slice(0, index), contexts[index]!));
  const imports = new Set<string>();
  let moduleMode = false;
  const declarations = blocks.filter(block => block.source).map(block => {
    const raw = block.source.split('\n');
    const code = codeWithoutCommentsAndStrings(block.source).split('\n');
    const body = raw.map((line, index) => {
      const content = code[index] ?? '';
      const moduleHeader = /^\s*module\s*$/.test(content);
      const found = /^\s*((?:(?:public|private)\s+)?(?:meta\s+)?)import\s+([A-Za-z_][A-Za-z0-9_.]*(?:\s+[A-Za-z_][A-Za-z0-9_.]*)*)\s*$/.exec(content);
      if (moduleHeader || found?.[2] !== undefined) {
        if (moduleHeader) moduleMode = true;
        else if (found?.[2] !== undefined) for (const name of found[2].split(/\s+/)) imports.add(`${found[1] ?? ''}import ${name}`);
        const start = content.search(/\S/);
        return line.slice(0, start) + line.slice(content.trimEnd().length);
      }
      return line;
    }).join('\n').trim();
    const title = workspace.blocks.find(candidate => candidate.id === block.id)?.title ?? block.id;
    return `-- ${safeComment(title || block.id)}\n${body}`;
  });
  const source = [`-- Generated from Lemma revision ${workspace.revision}.`, ...(moduleMode ? ['module'] : []), ...imports, '', 'namespace Lemma', '', ...declarations.map(declaration => `${declaration}\n`), 'end Lemma', ''].join('\n');
  const autoCheck = blocks.some(block => block.status === 'generated') && !blocks.some(block => block.status === 'attached') && workspace.blocks.every(block => block.kind === 'text' || block.kind === 'python' || blocks.find(conversion => conversion.id === block.id)?.status === 'generated');
  return { source, blocks, autoCheck };
}

export function generateLean(workspace: Workspace): string {
  return compileWorkspace(workspace).source;
}

export function getCheckTimeout(source: string): number {
  const code = codeWithoutCommentsAndStrings(source);
  const imports = code.matchAll(/^\s*(?:(?:public|private)\s+)?(?:meta\s+)?import\s+([^\n]*)/gm);
  for (const imported of imports) {
    const modules = imported[1]?.trim().split(/\s+/) ?? [];
    if (modules.some(name => name === 'Mathlib' || name === 'Cslib')) return 300_000;
  }
  return 30_000;
}

interface ProcessResult {
  code: number | null;
  output: string;
  reason: string | null;
}

async function runBounded(
  executable: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
  environment?: NodeJS.ProcessEnv,
): Promise<ProcessResult> {
  if (signal?.aborted) return { code: null, output: '', reason: 'Verification cancelled.' };
  return new Promise(resolve => {
    const child = spawn(executable, [...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: environment === undefined ? undefined : { ...process.env, ...environment } });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let reason: string | null = null;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    let finished = false;
    const stop = (message: string): void => {
      if (reason !== null || finished) return;
      reason = message;
      child.kill('SIGTERM');
      escalation = setTimeout(() => { child.kill('SIGKILL'); }, 250);
      escalation.unref();
    };
    const onAbort = (): void => stop('Verification cancelled.');
    const timeout = setTimeout(() => stop(`Lean exceeded ${timeoutMs / 1000}s verification deadline.`), timeoutMs);
    const clean = (): void => {
      finished = true;
      clearTimeout(timeout);
      if (escalation !== undefined) clearTimeout(escalation);
      signal?.removeEventListener('abort', onAbort);
    };
    const onData = (chunk: Buffer): void => {
      const remaining = 65536 - bytes;
      if (remaining > 0) {
        const piece = chunk.subarray(0, remaining);
        chunks.push(piece);
        bytes += piece.length;
      }
      if (chunk.length > remaining) stop('Lean diagnostic output exceeded 64 KiB.');
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.once('error', error => {
      clean();
      resolve({ code: null, output: Buffer.concat(chunks).toString('utf8'), reason: error.message });
    });
    child.once('close', code => {
      clean();
      resolve({ code, output: Buffer.concat(chunks).toString('utf8'), reason });
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

interface ResolvedEnvironment {
  report: LeanEnvironment;
  executable: string | null;
  variables: NodeJS.ProcessEnv;
}

async function readable(path: string): Promise<boolean> {
  try { await access(path, constants.R_OK); return true; } catch { return false; }
}

async function executableAt(candidates: readonly string[]): Promise<string | null> {
  for (const candidate of candidates) {
    try { await access(candidate, constants.X_OK); return candidate; } catch { continue; }
  }
  return null;
}

function revisionsFrom(value: unknown): Map<string, string> {
  if (typeof value !== 'object' || value === null || !('packages' in value) || !Array.isArray(value.packages)) throw new Error('Lake manifest must contain a packages array.');
  const revisions = new Map<string, string>();
  for (const entry of value.packages) {
    if (typeof entry !== 'object' || entry === null || !('name' in entry) || !('rev' in entry)) continue;
    if (typeof entry.name === 'string' && typeof entry.rev === 'string' && /^[a-f0-9]{40}$/i.test(entry.rev)) revisions.set(entry.name, entry.rev);
  }
  return revisions;
}

async function resolveLeanEnvironment(signal?: AbortSignal): Promise<ResolvedEnvironment> {
  const projectRoot = leanProjectDirectory();
  const report: LeanEnvironment = { status: 'unavailable', projectRoot, toolchain: '', version: null, lake: null, libraries: [], diagnostics: [] };
  const unavailable = (message: string): ResolvedEnvironment => {
    report.diagnostics.push(message);
    return { report, executable: null, variables: {} };
  };
  let expectedVersion: string;
  try {
    report.toolchain = (await readFile(join(projectRoot, 'lean-toolchain'), 'utf8')).trim();
    const parsed = /^leanprover\/lean4:v(4\.\d+\.\d+(?:-rc\d+)?)$/.exec(report.toolchain);
    if (parsed?.[1] === undefined) return unavailable('The project must pin an exact Lean 4 release in lean-toolchain.');
    expectedVersion = parsed[1];
    const manifest: unknown = JSON.parse(await readFile(join(projectRoot, 'lake-manifest.json'), 'utf8'));
    const revisions = revisionsFrom(manifest);
    for (const [packageName, moduleName] of [['mathlib', 'Mathlib'], ['cslib', 'Cslib']] as const) {
      const revision = revisions.get(packageName);
      if (revision === undefined) return unavailable(`Lake manifest does not pin ${packageName} to an exact revision.`);
      const packageRoot = join(projectRoot, '.lake', 'packages', packageName);
      report.libraries.push({
        name: moduleName,
        revision,
        source: await readable(join(packageRoot, `${moduleName}.lean`)),
        compiled: await readable(join(packageRoot, '.lake', 'build', 'lib', 'lean', `${moduleName}.olean`)),
      });
    }
  } catch (error: unknown) {
    return unavailable(`Lean project configuration is unavailable: ${error instanceof Error ? error.message : 'read failed'}. Run lemma setup-lean to prepare it.`);
  }
  const installed = join(homedir(), '.local', 'share', 'mise', 'installs', 'github-leanprover-lean4', expectedVersion, 'bin');
  const configured = process.env.LEMMA_LEAN;
  const executable = await executableAt(configured === undefined ? [join(installed, 'lean'), '/opt/homebrew/bin/lean', '/usr/local/bin/lean'] : [configured]);
  if (executable === null) return unavailable(`Lean ${expectedVersion} is not installed. Point LEMMA_LEAN to an existing compatible executable.`);
  const version = await runBounded(executable, ['--short-version'], projectRoot, 2000, signal);
  if (version.code !== 0 || version.reason !== null) return unavailable(version.reason ?? 'The Lean version command failed.');
  report.version = version.output.trim();
  if (report.version !== expectedVersion) return unavailable(`Lean ${report.version} does not match the pinned toolchain ${expectedVersion}.`);
  const configuredLake = process.env.LEMMA_LAKE;
  report.lake = await executableAt(configuredLake === undefined ? [join(installed, 'lake'), join(dirname(executable), 'lake')] : [configuredLake]);
  if (report.lake === null) return unavailable(`Lake ${expectedVersion} is unavailable. Point LEMMA_LAKE to the matching existing executable.`);
  if (report.libraries.some(library => !library.source || !library.compiled)) return unavailable('Project-local Mathlib/CSLib sources or compiled artifacts are missing. Run lemma setup-lean to prepare them; checking never downloads dependencies.');
  const lake = await runBounded(report.lake, ['env'], projectRoot, 5000, signal);
  if (lake.code !== 0 || lake.reason !== null) return unavailable(lake.reason ?? 'Lake could not resolve the project environment.');
  const variables: NodeJS.ProcessEnv = {};
  const allowed = new Set(['LEAN_PATH', 'LEAN_SRC_PATH', 'LEAN_SYSROOT', 'PATH', 'DYLD_LIBRARY_PATH', 'LD_LIBRARY_PATH']);
  for (const line of lake.output.split('\n')) {
    const separator = line.indexOf('=');
    const key = line.slice(0, separator);
    if (separator > 0 && allowed.has(key)) variables[key] = line.slice(separator + 1);
  }
  if (!variables.LEAN_PATH || !variables.LEAN_SYSROOT) return unavailable('Lake did not return the required Lean module search paths.');
  report.status = 'ready';
  report.diagnostics.push('Pinned compiler version, Lake environment, and compiled Mathlib/CSLib entry modules are available.');
  return { report, executable, variables };
}

export async function inspectLeanEnvironment(signal?: AbortSignal): Promise<LeanEnvironment> {
  return (await resolveLeanEnvironment(signal)).report;
}

export async function checkLean(source: string, cwd: string, signal?: AbortSignal): Promise<LeanResult> {
  const started = performance.now();
  const result = (status: LeanResult['status'], diagnostics: string, version: string | null): LeanResult => ({
    status, diagnostics, version, durationMs: Math.round(performance.now() - started),
  });
  if (Buffer.byteLength(source, 'utf8') > 1_048_576) return result('failed', 'Lean source exceeds the 1 MiB checking limit.', null);
  const code = codeWithoutCommentsAndStrings(source);
  if (/\b(?:sorry|admit|axiom)\b/u.test(code)) return result('failed', 'Proof holes and added axiom declarations cannot receive verified status. Replace sorry, admit, and axiom with checked definitions and proofs.', null);
  if (!/\b(?:theorem|lemma|example|def|abbrev|structure|inductive|class|instance|opaque)\b/u.test(code)) return result('unavailable', 'There are no formal declarations to check. Add a supported formula or attach Lean source to a block.', null);
  const environment = await resolveLeanEnvironment(signal);
  const executable = environment.executable;
  const version = environment.report.version;
  if (environment.report.status !== 'ready' || executable === null) return result('unavailable', environment.report.diagnostics.join('\n'), version);
  await mkdir(cwd, { recursive: true });
  const directory = await mkdtemp(join(cwd, '.lean-check-'));
  try {
    const file = join(directory, 'WorkspaceCheck.lean');
    await writeFile(file, source, 'utf8');
    const timeoutMs = getCheckTimeout(source);
    const memoryMiB = timeoutMs === 300_000 ? 8192 : 2048;
    const checked = await runBounded(executable, ['-j', '1', '-M', String(memoryMiB), '-T', '100000', '-DwarningAsError=true', '-DautoImplicit=false', file], directory, timeoutMs, signal, environment.variables);
    if (checked.code !== 0 || checked.reason !== null) {
      return result('failed', [checked.output.trim(), checked.reason].filter(Boolean).join('\n'), version);
    }
    return result('verified', checked.output.trim() || 'Lean accepted the exported declarations. Unformalized blocks are outside this result.', version);
  } catch (error: unknown) {
    return result('failed', error instanceof Error ? error.message : 'Lean verification failed.', version);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
