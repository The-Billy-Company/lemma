import type { ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { packageRoot, runtimeRoot } from './runtime.ts';

const compiled = runtimeRoot === packageRoot ? join(packageRoot, 'dist') : runtimeRoot;
const contentTypes: Record<string, string> = { js: 'text/javascript', css: 'text/css', woff2: 'font/woff2', woff: 'font/woff', ttf: 'font/ttf', otf: 'font/otf', mp3: 'audio/mpeg', wav: 'audio/wav' };

/** Explicit local browser assets; installed applications need no npm modules or CDN. */
export async function serveEditorAsset(path: string, response: ServerResponse): Promise<boolean> {
  if (path !== '/app.js' && path !== '/app.css' && !/^\/assets\/(?:katex|mathlive\/fonts|mathlive\/sounds)\/[a-zA-Z0-9_.-]+$/.test(path)) return false;
  if (path.includes('..')) return false;
  const extension = path.split('.').at(-1) ?? '';
  const type = contentTypes[extension];
  if (!type) return false;
  try {
    const source = await readFile(join(compiled, 'web', path.slice(1)));
    response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); response.end(source);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    response.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' }); response.end('Editor assets are missing. Run npm run build in the checkout.');
  }
  return true;
}
