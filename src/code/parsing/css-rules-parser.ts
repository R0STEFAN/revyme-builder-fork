// css-rules-parser.ts — Non-destructive, comment/string-aware CSS class rule parser.
// Parses class-anchored rules (.card, .card.featured, .card:hover, .card:hover .img)
// from app/globals.css and page <style> blocks with exact character ranges for byte-range edits.

import { toCamel } from '@/shared/css-utils';
import {
  BUILTIN_PSEUDO_ELEMENTS,
  normalizePseudoKind,
  type PseudoKind,
} from '@/code/parsing/pseudo-parser';
import { trace } from '@/shared/debug-trace';

export interface CssRuleEntry {
  /** Unique key: `${filePath}::${layer?}${mediaMaxWidth ?? 'base'}::${selector}` */
  key: string;
  filePath: string;
  source: 'globals' | 'page-style';
  selector: string;
  baseClasses: string[];
  pseudo?: PseudoKind;
  descendant?: string;
  mediaMaxWidth?: number;
  layer?: string;
  styles: Record<string, string>;
  range: { start: number; end: number };
}

export interface MediaBlockRange {
  maxWidth: number;
  start: number;
  openBrace: number;
  closeBrace: number;
}

const PSEUDO_ELEMENT_SET = new Set<string>(BUILTIN_PSEUDO_ELEMENTS);

/** Skip CSS whitespace and `/* ... *\/` comments starting at `pos`. */
function skipWhitespaceAndComments(css: string, pos: number, limit: number): number {
  let i = pos;
  while (i < limit) {
    const ch = css[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f') {
      i++;
      continue;
    }
    if (ch === '/' && css[i + 1] === '*') {
      const close = css.indexOf('*/', i + 2);
      i = close === -1 ? limit : Math.min(limit, close + 2);
      continue;
    }
    break;
  }
  return i;
}

/** Strip `/* ... *\/` comments from a CSS fragment while respecting quoted strings. */
function stripCssComments(text: string): string {
  let out = '';
  let inQuote: string | null = null;
  let escaped = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (inQuote) {
      out += ch;
      if (ch === '\\') escaped = true;
      else if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      inQuote = ch;
      out += ch;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      if (close === -1) break;
      i = close + 1;
      out += ' ';
      continue;
    }
    out += ch;
  }
  return out;
}

/** Find matching `}` for an opening `{` at `openBraceIdx`, respecting strings and comments. */
function findMatchingBrace(css: string, openBraceIdx: number, limit: number): number {
  let depth = 1;
  let inQuote: string | null = null;
  let escaped = false;

  for (let i = openBraceIdx + 1; i < limit; i++) {
    const ch = css[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inQuote) {
      if (ch === '\\') escaped = true;
      else if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      inQuote = ch;
      continue;
    }
    if (ch === '/' && css[i + 1] === '*') {
      const close = css.indexOf('*/', i + 2);
      if (close === -1) return -1;
      i = close + 1;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Parse CSS declarations from inside `{ ... }` into a camelCase property map. */
export function parseDeclarations(body: string): Record<string, string> {
  const styles: Record<string, string> = {};
  const decls: string[] = [];
  let current = '';
  let inQuote: string | null = null;
  let escaped = false;
  let parenDepth = 0;

  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (inQuote) {
      current += ch;
      if (ch === '\\') escaped = true;
      else if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      inQuote = ch;
      current += ch;
      continue;
    }
    if (ch === '/' && body[i + 1] === '*') {
      const close = body.indexOf('*/', i + 2);
      if (close === -1) break;
      i = close + 1;
      continue;
    }
    if (ch === '(') {
      parenDepth++;
      current += ch;
    } else if (ch === ')') {
      if (parenDepth > 0) parenDepth--;
      current += ch;
    } else if (ch === ';' && parenDepth === 0) {
      decls.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) decls.push(current);

  for (const decl of decls) {
    const trimmed = decl.trim();
    if (!trimmed) continue;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) continue;
    const prop = trimmed.slice(0, colonIdx).trim();
    const rawVal = trimmed.slice(colonIdx + 1).trim();
    const val = rawVal.replace(/\s*!important\s*$/i, '').trim();
    if (!prop || !val) continue;
    const key = prop.startsWith('--') ? prop : toCamel(prop);
    styles[key] = val;
  }

  return styles;
}

/** Check if a normalized selector contains a top-level comma (selector list). */
function hasTopLevelComma(selector: string): boolean {
  let inQuote: string | null = null;
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i];
    if (inQuote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === "'" || ch === '"') inQuote = ch;
    else if (ch === '(') parenDepth++;
    else if (ch === ')' && parenDepth > 0) parenDepth--;
    else if (ch === '[') bracketDepth++;
    else if (ch === ']' && bracketDepth > 0) bracketDepth--;
    else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) return true;
  }
  return false;
}

/** Find the first top-level combinator or whitespace splitting subject and descendant. */
function findCombinatorSplitIndex(selector: string): number {
  let inQuote: string | null = null;
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i];
    if (inQuote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === "'" || ch === '"') inQuote = ch;
    else if (ch === '(') parenDepth++;
    else if (ch === ')' && parenDepth > 0) parenDepth--;
    else if (ch === '[') bracketDepth++;
    else if (ch === ']' && bracketDepth > 0) bracketDepth--;
    else if (parenDepth === 0 && bracketDepth === 0 && (ch === ' ' || ch === '>' || ch === '+' || ch === '~')) {
      return i;
    }
  }
  return -1;
}

interface ParsedClassSelector {
  selector: string;
  baseClasses: string[];
  pseudo?: PseudoKind;
  descendant?: string;
}

/** Parse a class-anchored selector (e.g. `.hero-card.featured:hover > img`). Returns null for non-class selectors. */
function parseClassSelector(rawSelector: string): ParsedClassSelector | null {
  const normalized = rawSelector.trim().replace(/\s+/g, ' ');
  if (!normalized || !normalized.startsWith('.')) return null;
  if (normalized.includes('[data-id') || normalized.includes('[data-node-id')) return null;
  if (hasTopLevelComma(normalized)) return null;

  const splitIdx = findCombinatorSplitIndex(normalized);
  const head = splitIdx === -1 ? normalized : normalized.slice(0, splitIdx);
  const descendantRaw = splitIdx === -1 ? '' : normalized.slice(splitIdx).trim();
  const descendant = descendantRaw || undefined;

  const baseClasses: string[] = [];
  let cursor = 0;
  while (cursor < head.length) {
    const m = head.slice(cursor).match(/^\.([a-zA-Z_-][a-zA-Z0-9_-]*)/);
    if (!m) break;
    baseClasses.push(m[1]);
    cursor += m[0].length;
  }
  if (baseClasses.length === 0) return null;

  const pseudoRaw = head.slice(cursor).trim();
  let pseudo: PseudoKind | undefined;
  if (pseudoRaw) {
    const parsedPseudo = normalizePseudoKind(pseudoRaw);
    if (!parsedPseudo) return null;
    pseudo = parsedPseudo;
  }

  return { selector: normalized, baseClasses, pseudo, descendant };
}

function scanBlockStatements(
  css: string,
  start: number,
  end: number,
  ctx: {
    filePath: string;
    source: 'globals' | 'page-style';
    mediaMaxWidth?: number;
    layer?: string;
  },
  outRules: CssRuleEntry[],
  outMediaBlocks?: MediaBlockRange[],
): void {
  let pos = skipWhitespaceAndComments(css, start, end);

  while (pos < end) {
    const headerStart = pos;
    let inQuote: string | null = null;
    let escaped = false;
    let parenDepth = 0;
    let delimiterIdx = -1;
    let delimiterChar: '{' | ';' | '' = '';

    for (let i = pos; i < end; i++) {
      const ch = css[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (inQuote) {
        if (ch === '\\') escaped = true;
        else if (ch === inQuote) inQuote = null;
        continue;
      }
      if (ch === "'" || ch === '"') {
        inQuote = ch;
        continue;
      }
      if (ch === '/' && css[i + 1] === '*') {
        const close = css.indexOf('*/', i + 2);
        if (close === -1) {
          i = end;
          break;
        }
        i = close + 1;
        continue;
      }
      if (ch === '(') parenDepth++;
      else if (ch === ')' && parenDepth > 0) parenDepth--;
      else if (parenDepth === 0 && (ch === '{' || ch === ';')) {
        delimiterIdx = i;
        delimiterChar = ch;
        break;
      }
    }

    if (delimiterIdx === -1) break;
    if (delimiterChar === ';') {
      pos = skipWhitespaceAndComments(css, delimiterIdx + 1, end);
      continue;
    }

    const openBrace = delimiterIdx;
    const closeBrace = findMatchingBrace(css, openBrace, end);
    if (closeBrace === -1) break;

    const rawHeader = stripCssComments(css.slice(headerStart, openBrace)).trim();

    if (rawHeader.startsWith('@')) {
      const lower = rawHeader.toLowerCase();
      if (/^@media\b/.test(lower)) {
        const maxWidthMatch = rawHeader.match(/max-width\s*:\s*(\d+(?:\.\d+)?)px/i);
        if (maxWidthMatch) {
          const maxWidth = Number(maxWidthMatch[1]);
          if (outMediaBlocks && ctx.mediaMaxWidth === undefined && ctx.layer === undefined) {
            outMediaBlocks.push({ maxWidth, start: headerStart, openBrace, closeBrace });
          }
          scanBlockStatements(
            css,
            openBrace + 1,
            closeBrace,
            { ...ctx, mediaMaxWidth: maxWidth },
            outRules,
            outMediaBlocks,
          );
        }
      } else if (/^@layer\b/.test(lower)) {
        const layerName = rawHeader.slice(6).trim() || undefined;
        scanBlockStatements(
          css,
          openBrace + 1,
          closeBrace,
          { ...ctx, layer: layerName },
          outRules,
          outMediaBlocks,
        );
      }
      // Skip @keyframes, @font-face, @supports, @container, @property, @scope, etc.
    } else {
      const parsedSelector = parseClassSelector(rawHeader);
      if (parsedSelector) {
        const body = css.slice(openBrace + 1, closeBrace);
        const styles = parseDeclarations(body);
        const layerPrefix = ctx.layer ? `${ctx.layer}::` : '';
        const key = `${ctx.filePath}::${layerPrefix}${ctx.mediaMaxWidth ?? 'base'}::${parsedSelector.selector}`;
        outRules.push({
          key,
          filePath: ctx.filePath,
          source: ctx.source,
          selector: parsedSelector.selector,
          baseClasses: parsedSelector.baseClasses,
          ...(parsedSelector.pseudo ? { pseudo: parsedSelector.pseudo } : {}),
          ...(parsedSelector.descendant ? { descendant: parsedSelector.descendant } : {}),
          ...(ctx.mediaMaxWidth !== undefined ? { mediaMaxWidth: ctx.mediaMaxWidth } : {}),
          ...(ctx.layer !== undefined ? { layer: ctx.layer } : {}),
          styles,
          range: { start: headerStart, end: closeBrace + 1 },
        });
      }
    }

    pos = skipWhitespaceAndComments(css, closeBrace + 1, end);
  }
}

/**
 * Parse all class-anchored CSS rules from `globals.css` or a page `<style>` block,
 * descending into `@media (max-width: Npx)` and `@layer` while preserving exact byte ranges.
 */
export function parseCssClassRules(
  css: string,
  filePath: string,
  source: 'globals' | 'page-style',
): CssRuleEntry[] {
  const rules: CssRuleEntry[] = [];
  if (!css) {
    trace.fn('css-rules-parser:parseCssClassRules', { filePath, count: 0 });
    return rules;
  }
  scanBlockStatements(css, 0, css.length, { filePath, source }, rules);
  trace.fn('css-rules-parser:parseCssClassRules', { filePath, count: rules.length });
  return rules;
}

/**
 * Find top-level `@media (max-width: Npx)` block byte ranges in CSS for non-destructive splicing.
 */
export function findMediaBlockRanges(css: string): MediaBlockRange[] {
  const blocks: MediaBlockRange[] = [];
  if (!css) return blocks;
  const dummyRules: CssRuleEntry[] = [];
  scanBlockStatements(css, 0, css.length, { filePath: '__scan__', source: 'globals' }, dummyRules, blocks);
  return blocks;
}

/**
 * Extract sorted unique class names referenced across parsed CSS class rules
 * (both base/combo classes and descendant class selectors).
 */
export function extractProjectClassNames(rules: CssRuleEntry[]): string[] {
  const names = new Set<string>();
  for (const rule of rules) {
    for (const cls of rule.baseClasses) {
      if (cls) names.add(cls);
    }
    if (rule.descendant) {
      const matches = rule.descendant.matchAll(/\.([a-zA-Z_-][a-zA-Z0-9_-]*)/g);
      for (const m of matches) {
        if (m[1]) names.add(m[1]);
      }
    }
  }
  return Array.from(names).sort();
}

/**
 * Build a canonical CSS selector from class names, optional pseudo-class/element, and optional descendant.
 * Example: `buildClassSelector(['hero-card'], 'hover', '> img')` -> `'.hero-card:hover > img'`.
 */
export function buildClassSelector(
  classes: string[],
  pseudo?: PseudoKind,
  descendant?: string,
): string {
  const base = classes
    .map((c) => c.trim().replace(/^\.+/, ''))
    .filter(Boolean)
    .map((c) => `.${c}`)
    .join('');
  if (!base) return '';

  let suffix = '';
  if (pseudo) {
    if (pseudo.startsWith('custom:')) {
      suffix = pseudo.slice('custom:'.length);
    } else if (PSEUDO_ELEMENT_SET.has(pseudo)) {
      suffix = `::${pseudo}`;
    } else {
      suffix = `:${pseudo}`;
    }
  }

  const desc = descendant?.trim();
  return desc ? `${base}${suffix} ${desc}` : `${base}${suffix}`;
}
