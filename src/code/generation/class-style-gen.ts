// class-style-gen.ts — Pure, non-destructive generators for JSX `className` and unlayered CSS class rules.
// Every function performs targeted byte-range splices without reformatting unrelated nodes or CSS.
// Class rules are ALWAYS emitted unlayered (no `@layer`) and WITHOUT `!important` so they beat
// unlayered universal resets (`* { padding: 0 }`) while cleanly losing to inline `style={{ ... }}`.

import { toCamel, toKebab } from '@/shared/css-utils';
import { trace } from '@/shared/debug-trace';
import { parseJSX, findFirstElementByDataId, findAttribute } from '@/code/parsing/ast-utils';
import { assignCodeComponentElementIds } from '@/code/components/code-component-element-ids';
import { findTagClose } from '@/code/generation/generator-utils';
import { parseCssClassRules, findMediaBlockRanges } from '@/code/parsing/css-rules-parser';

/**
 * Set, update, or remove `className="..."` on the JSX element matching `data-id="${nodeId}"`.
 * Passing an empty/whitespace-only string removes the `className` attribute cleanly.
 */
export function setNodeClassNameInCode(code: string, nodeId: string, className: string): string {
  trace.fn('class-style-gen:setNodeClassNameInCode', { nodeId, className });

  const ast = parseJSX(code);
  if (!ast) return code;

  let opening: any = null;
  findFirstElementByDataId(ast, nodeId, (_path, element) => {
    opening = element.openingElement;
  });
  if (!opening) return code;

  const normalized = className.trim().replace(/\s+/g, ' ');
  const existingAttr = findAttribute(opening, 'className');

  if (!normalized) {
    if (!existingAttr || existingAttr.start == null || existingAttr.end == null) return code;
    const attrStart = existingAttr.start;
    const attrEnd = existingAttr.end;

    // Walk backwards over horizontal whitespace on the same line
    let wsStart = attrStart;
    while (wsStart > 0 && (code[wsStart - 1] === ' ' || code[wsStart - 1] === '\t')) {
      wsStart--;
    }

    // Attribute sits alone at the start of an indented line -> drop its line if newline follows
    if (wsStart > 0 && code[wsStart - 1] === '\n') {
      let after = attrEnd;
      while (after < code.length && (code[after] === ' ' || code[after] === '\t')) after++;
      if (code[after] === '\r' || code[after] === '\n') {
        const lineStart = wsStart > 1 && code[wsStart - 2] === '\r' ? wsStart - 2 : wsStart - 1;
        return code.slice(0, lineStart) + code.slice(attrEnd);
      }
      const nextSpace = code[attrEnd] === ' ' ? attrEnd + 1 : attrEnd;
      return code.slice(0, attrStart) + code.slice(nextSpace);
    }

    return code.slice(0, wsStart) + code.slice(attrEnd);
  }

  const escaped = normalized.replace(/"/g, '&quot;');
  const attrText = `className="${escaped}"`;

  if (existingAttr && existingAttr.start != null && existingAttr.end != null) {
    return code.slice(0, existingAttr.start) + attrText + code.slice(existingAttr.end);
  }

  const idAttr = findAttribute(opening, 'data-id');
  const insertAt = idAttr?.end ?? opening.name?.end;
  if (typeof insertAt !== 'number') return code;

  return code.slice(0, insertAt) + ` ${attrText}` + code.slice(insertAt);
}

/** Detect horizontal whitespace indentation immediately preceding `index` on its line. */
function getLineIndentAt(css: string, index: number): string {
  let i = index;
  while (i > 0 && (css[i - 1] === ' ' || css[i - 1] === '\t')) {
    i--;
  }
  return i === 0 || css[i - 1] === '\n' ? css.slice(i, index) : '';
}

/** Format a CSS class rule block cleanly without `@layer` or `!important`. */
function formatClassRule(selector: string, styles: Record<string, string>, indent: string): string {
  const entries = Object.entries(styles);
  if (entries.length === 0) {
    return `${selector} {}`;
  }
  const declLines = entries.map(([rawKey, val]) => {
    const prop = rawKey.startsWith('--') ? rawKey : toKebab(rawKey);
    return `${indent}  ${prop}: ${val};`;
  });
  return `${selector} {\n${declLines.join('\n')}\n${indent}}`;
}

/** Remove a byte range from CSS along with its leading indent and at most one trailing newline. */
function spliceOutRange(css: string, start: number, end: number): string {
  let removeStart = start;
  while (removeStart > 0 && (css[removeStart - 1] === ' ' || css[removeStart - 1] === '\t')) {
    removeStart--;
  }

  let removeEnd = end;
  const atLineStart = removeStart === 0 || css[removeStart - 1] === '\n';
  if (atLineStart) {
    let after = removeEnd;
    while (after < css.length && (css[after] === ' ' || css[after] === '\t')) after++;
    if (css[after] === '\r') after++;
    if (css[after] === '\n') {
      removeEnd = after + 1;
    }
  } else {
    removeStart = start;
  }

  return css.slice(0, removeStart) + css.slice(removeEnd);
}

/** Remove an empty `@media (max-width: Npx) { ... }` wrapper if no non-whitespace content remains inside. */
function cleanupEmptyMediaBlock(css: string, mediaMaxWidth: number): string {
  const blocks = findMediaBlockRanges(css);
  for (const block of blocks) {
    if (block.maxWidth !== mediaMaxWidth) continue;
    const inner = css.slice(block.openBrace + 1, block.closeBrace);
    if (inner.trim() === '') {
      return spliceOutRange(css, block.start, block.closeBrace + 1);
    }
  }
  return css;
}

/** True when an `@media` block only wraps `:root` tokens (never mix class rules into it or reorder it). */
function isRootTokenMediaBlock(css: string, block: { openBrace: number; closeBrace: number }): boolean {
  const inner = css.slice(block.openBrace + 1, block.closeBrace);
  return /^\s*:root(?:\b|[\s.:[{])/.test(inner) && parseCssClassRules(inner, '__scan__', 'globals').length === 0;
}

/** Splice `blockText` immediately before byte offset `insertAt`, preserving clean blank-line spacing. */
function insertBlockBefore(css: string, insertAt: number, blockText: string): string {
  const before = css.slice(0, insertAt).replace(/[ \t\r\n]+$/, '');
  const after = css.slice(insertAt).replace(/^[ \t]+/, '');
  const prefix = before.length > 0 ? `${before}\n\n` : '';
  const body = blockText.replace(/\s+$/, '');
  return `${prefix}${body}\n\n${after}`;
}

/** Append `blockText` cleanly at the end of `css`. */
function appendBlockAtEnd(css: string, blockText: string): string {
  const base = css.trim().length > 0 ? `${css.replace(/\s+$/, '')}\n\n` : '';
  const body = blockText.replace(/\s+$/, '');
  return `${base}${body}\n`;
}

/**
 * Create, update, or delete declarations on a class-anchored CSS rule using byte-range splicing.
 * Empty string `''` deletes a property; if all declarations become empty (and `!options?.keepEmpty`),
 * the rule (and any now-empty `@media` wrapper) is removed.
 * Always emits unlayered CSS without `!important`, keeping base rules above class `@media`
 * blocks and keeping `@media (max-width: Npx)` blocks sorted widest-first.
 */
export function updateClassRuleInCode(
  css: string,
  selector: string,
  styles: Record<string, string>,
  options?: { mediaMaxWidth?: number; layer?: string; keepEmpty?: boolean },
): string {
  const normalizedSelector = selector.trim().replace(/\s+/g, ' ');
  trace.fn('class-style-gen:updateClassRuleInCode', {
    selector: normalizedSelector,
    mediaMaxWidth: options?.mediaMaxWidth,
  });
  if (!normalizedSelector) return css;

  const rules = parseCssClassRules(css, '__inline__', 'globals');
  const existing = rules.find(
    (r) =>
      r.selector === normalizedSelector &&
      r.mediaMaxWidth === options?.mediaMaxWidth &&
      (options?.layer ? r.layer === options.layer : !r.layer),
  );

  if (existing) {
    const merged: Record<string, string> = { ...existing.styles };
    for (const [rawKey, rawVal] of Object.entries(styles)) {
      const key = rawKey.startsWith('--') ? rawKey : toCamel(rawKey);
      if (rawVal === '') {
        delete merged[key];
      } else {
        merged[key] = rawVal;
      }
    }

    if (Object.keys(merged).length === 0 && !options?.keepEmpty) {
      let next = spliceOutRange(css, existing.range.start, existing.range.end);
      if (options?.mediaMaxWidth !== undefined) {
        next = cleanupEmptyMediaBlock(next, options.mediaMaxWidth);
      }
      return next;
    }

    const indent = getLineIndentAt(css, existing.range.start);
    const formatted = formatClassRule(normalizedSelector, merged, indent);
    return css.slice(0, existing.range.start) + formatted + css.slice(existing.range.end);
  }

  // New rule
  const nextStyles: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(styles)) {
    if (rawVal === '') continue;
    const key = rawKey.startsWith('--') ? rawKey : toCamel(rawKey);
    nextStyles[key] = rawVal;
  }

  if (Object.keys(nextStyles).length === 0 && !options?.keepEmpty) {
    return css;
  }

  const classMediaBlocks = findMediaBlockRanges(css).filter((b) => !isRootTokenMediaBlock(css, b));

  if (options?.mediaMaxWidth !== undefined) {
    const targetMedia = classMediaBlocks.find((b) => b.maxWidth === options.mediaMaxWidth);
    if (targetMedia) {
      const mediaIndent = getLineIndentAt(css, targetMedia.start);
      const innerIndent = `${mediaIndent}  `;
      const formattedRule = formatClassRule(normalizedSelector, nextStyles, innerIndent);
      const beforeClose = css.slice(0, targetMedia.closeBrace);
      const needsNewline = beforeClose.length > 0 && !beforeClose.endsWith('\n');
      const insertion = `${needsNewline ? '\n' : ''}${innerIndent}${formattedRule}\n${mediaIndent}`;
      const trimmedBefore = beforeClose.replace(/[ \t]+$/, '');
      return trimmedBefore + insertion + css.slice(targetMedia.closeBrace);
    }

    const formattedRule = formatClassRule(normalizedSelector, nextStyles, '  ');
    const mediaBlock = `@media (max-width: ${options.mediaMaxWidth}px) {\n  ${formattedRule}\n}`;
    const narrowerMedia = classMediaBlocks.find((b) => b.maxWidth < options.mediaMaxWidth!);
    if (narrowerMedia) {
      return insertBlockBefore(css, narrowerMedia.start, mediaBlock);
    }
    return appendBlockAtEnd(css, mediaBlock);
  }

  // Emit UNLAYERED at root level (never wrap in @layer so unlayered resets never override classes),
  // placed BEFORE any existing class @media blocks so base rules never shadow responsive overrides.
  const formattedRule = formatClassRule(normalizedSelector, nextStyles, '');
  if (!options?.layer && classMediaBlocks.length > 0) {
    return insertBlockBefore(css, classMediaBlocks[0].start, formattedRule);
  }
  return appendBlockAtEnd(css, formattedRule);
}

/**
 * Remove a class rule matching `(selector, mediaMaxWidth)` from CSS and clean up any empty `@media` block.
 */
export function removeClassRuleInCode(
  css: string,
  selector: string,
  mediaMaxWidth?: number,
): string {
  const normalizedSelector = selector.trim().replace(/\s+/g, ' ');
  trace.fn('class-style-gen:removeClassRuleInCode', {
    selector: normalizedSelector,
    mediaMaxWidth,
  });
  if (!normalizedSelector || !css) return css;

  const rules = parseCssClassRules(css, '__inline__', 'globals');
  const existing = rules.find(
    (r) => r.selector === normalizedSelector && r.mediaMaxWidth === mediaMaxWidth && !r.layer,
  );
  if (!existing) return css;

  let next = spliceOutRange(css, existing.range.start, existing.range.end);
  if (mediaMaxWidth !== undefined) {
    next = cleanupEmptyMediaBlock(next, mediaMaxWidth);
  }
  return next;
}

/** Insert a `<style>{`...`}</style>` block inside the root `data-id` element of a page or component TSX file. */
export function createPageStyleBlockInCode(code: string, css: string): string {
  const retIdx = code.search(/\breturn\s*[(<]/);
  const idIdx = code.indexOf('data-id="', retIdx === -1 ? 0 : retIdx);
  if (idIdx !== -1) {
    const gt = findTagClose(code, idIdx);
    if (gt !== -1 && code[gt - 1] !== '/') {
      return code.slice(0, gt + 1) + `\n  <style>{\`\n${css}\`}</style>` + code.slice(gt + 1);
    }
  }
  const rootCloseMatch = code.match(/\}\}>\s*\n/);
  if (rootCloseMatch && rootCloseMatch.index !== undefined) {
    const insertIdx = rootCloseMatch.index + rootCloseMatch[0].length;
    return code.slice(0, insertIdx) + `  <style>{\`\n${css}\`}</style>\n` + code.slice(insertIdx);
  }
  const ast = parseJSX(code);
  const indexed = ast ? assignCodeComponentElementIds(ast) : [];
  const mainReturnIdx = code.search(/export\s+default\b[\s\S]*?\breturn\s*[(<]/);
  const rootEl =
    indexed.find(
      (el) =>
        !el.node.openingElement.selfClosing &&
        el.sourceRange.openEnd > 0 &&
        (mainReturnIdx === -1 || el.sourceRange.openStart >= mainReturnIdx),
    ) ??
    indexed.find((el) => !el.node.openingElement.selfClosing && el.sourceRange.openEnd > 0) ??
    null;
  if (rootEl && !rootEl.node.openingElement.selfClosing && rootEl.sourceRange.openEnd > 0) {
    const insertIdx = rootEl.sourceRange.openEnd;
    return code.slice(0, insertIdx) + `\n  <style>{\`\n${css}\`}</style>` + code.slice(insertIdx);
  }
  return code;
}

/**
 * Update or add a class rule inside the active page's `<style>{`...`}</style>` block,
 * creating the `<style>` block on the root element if missing.
 */
export function updatePageStyleClassRuleInCode(
  pageCode: string,
  selector: string,
  styles: Record<string, string>,
  options?: { mediaMaxWidth?: number; keepEmpty?: boolean },
): string {
  trace.fn('class-style-gen:updatePageStyleClassRuleInCode', {
    selector,
    mediaMaxWidth: options?.mediaMaxWidth,
  });

  const styleBlockRegex = /(<style\b[^>]*>\s*\{[`'])([\s\S]*?)([`']\}\s*<\/style>)/s;
  const blockMatch = styleBlockRegex.exec(pageCode);

  if (blockMatch) {
    const [fullMatch, prefix, existingCSS, suffix] = blockMatch;
    const nextCSS = updateClassRuleInCode(existingCSS, selector, styles, options);
    if (nextCSS === existingCSS) return pageCode;
    return (
      pageCode.slice(0, blockMatch.index!) +
      prefix +
      nextCSS +
      suffix +
      pageCode.slice(blockMatch.index! + fullMatch.length)
    );
  }

  const nextCSS = updateClassRuleInCode('', selector, styles, options);
  if (!nextCSS.trim()) return pageCode;
  return createPageStyleBlockInCode(pageCode, nextCSS);
}
