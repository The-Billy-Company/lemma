import type { Block, Formalization } from './model.ts';

export type CorrespondenceStatus = 'none' | 'unreviewed' | 'current' | 'stale';
export interface FormalizationCorrespondence { status: CorrespondenceStatus; reason: string }

// This module also runs in the browser through the shared model. Keep the
// fingerprint synchronous and independent of Node and browser-only APIs.
const constants = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const rotate = (value: number, bits: number): number => (value >>> bits) | (value << (32 - bits));

function fingerprint(value: string): string {
  const bytes = new TextEncoder().encode(value);
  const padded = new Uint8Array(Math.ceil((bytes.length + 9) / 64) * 64);
  padded.set(bytes); padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  const bits = bytes.length * 8;
  view.setUint32(padded.length - 8, Math.floor(bits / 0x1_0000_0000));
  view.setUint32(padded.length - 4, bits >>> 0);
  const state = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const words = new Uint32Array(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let index = 0; index < 16; index += 1) words[index] = view.getUint32(offset + index * 4);
    for (let index = 16; index < 64; index += 1) {
      const first = words[index - 15]!, second = words[index - 2]!;
      const sigma0 = rotate(first, 7) ^ rotate(first, 18) ^ (first >>> 3);
      const sigma1 = rotate(second, 17) ^ rotate(second, 19) ^ (second >>> 10);
      words[index] = (words[index - 16]! + sigma0 + words[index - 7]! + sigma1) >>> 0;
    }
    let a = state[0]!, b = state[1]!, c = state[2]!, d = state[3]!;
    let e = state[4]!, f = state[5]!, g = state[6]!, h = state[7]!;
    for (let index = 0; index < 64; index += 1) {
      const sigma1 = rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25);
      const choose = (e & f) ^ (~e & g);
      const first = (h + sigma1 + choose + constants[index]! + words[index]!) >>> 0;
      const sigma0 = rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const second = (sigma0 + majority) >>> 0;
      h = g; g = f; f = e; e = (d + first) >>> 0;
      d = c; c = b; b = a; a = (first + second) >>> 0;
    }
    for (const [index, word] of [a, b, c, d, e, f, g, h].entries()) state[index] = (state[index]! + word) >>> 0;
  }
  return [...state].map(word => word.toString(16).padStart(8, '0')).join('');
}

function extendContext(previous: string, block: Block): string {
  return fingerprint(JSON.stringify({ previous, id: block.id, kind: block.kind, content: block.content, lean: block.lean, python: block.python ?? '' }));
}

function contextFingerprint(preceding: readonly Block[]): string {
  return preceding.reduce(extendContext, fingerprint('[]'));
}

/** Fingerprints for each block's preceding context, computed in one pass. */
export function formalizationContexts(blocks: readonly Block[]): string[] {
  let previous = fingerprint('[]');
  return blocks.map(block => { const context = previous; previous = extendContext(previous, block); return context; });
}

/** Records an author's claimed correspondence; it does not prove matching meaning. */
export function bindFormalization(block: Block, preceding: readonly Block[], contextHash = contextFingerprint(preceding)): Formalization {
  return {
    sourceHash: fingerprint(block.lean),
    mathHash: fingerprint(JSON.stringify({ kind: block.kind, content: block.content })),
    // Without an explicit dependency graph, every earlier block can supply
    // context. Titles are labels, so renaming one does not stale proofs.
    contextHash,
  };
}

export function formalizationCorrespondence(block: Block, preceding: readonly Block[], contextHash?: string): FormalizationCorrespondence {
  if (!block.lean.trim()) return { status: 'none', reason: 'No authored Lean source is attached.' };
  if (!block.formalization) return { status: 'unreviewed', reason: 'This Lean source has no recorded link to the current mathematics. Review its mathematical interpretation before linking it.' };
  const current = bindFormalization(block, preceding, contextHash);
  const changed: string[] = [];
  if (current.mathHash !== block.formalization.mathHash) changed.push('the mathematics');
  if (current.sourceHash !== block.formalization.sourceHash) changed.push('the Lean source');
  if (current.contextHash !== block.formalization.contextHash) changed.push('earlier mathematical context');
  if (changed.length) return { status: 'stale', reason: `The recorded correspondence needs review because ${changed.join(' and ')} changed. Checking Lean alone does not update this link.` };
  return { status: 'current', reason: 'An author linked this Lean source to the current mathematics and earlier context. This records the intended correspondence; Lean checks the formal declarations, not whether that interpretation matches your intent.' };
}
