import type { Extensions } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { BlockMath, InlineMath } from '@tiptap/extension-mathematics';
import { Markdown } from '@tiptap/markdown';

export const notebookMathMacros = { '\\R': '\\mathbb{R}', '\\N': '\\mathbb{N}', '\\Z': '\\mathbb{Z}', '\\Q': '\\mathbb{Q}', '\\C': '\\mathbb{C}' };
export type MathType = 'inlineMath' | 'blockMath';

/** Editing and export share one Markdown schema and the same equation notation. */
export function notebookExtensions(onMathClick?: (type: MathType, pos: number) => void): Extensions {
  return [
    StarterKit.configure({ link: { openOnClick: false, autolink: false }, trailingNode: false }),
    InlineMath.configure({ onClick: (_node, pos) => onMathClick?.('inlineMath', pos), katexOptions: { displayMode: false, throwOnError: false, trust: false, macros: notebookMathMacros } }),
    BlockMath.configure({ onClick: (_node, pos) => onMathClick?.('blockMath', pos), katexOptions: { displayMode: true, throwOnError: false, trust: false, macros: notebookMathMacros } }),
    Markdown,
  ];
}
