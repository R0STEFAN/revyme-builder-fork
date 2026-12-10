/**
 * css-inspector-utils.ts — Formatting, strict declaration parsing, diffing,
 * and live-preview helpers for StyleRuleInspectorPopup.
 */

import { buildClassSelector, parseDeclarations, type CssRuleEntry } from '@/code/parsing/css-rules-parser';
import type { StyleTarget } from '@/code/stores/style-target-store';
import { toKebab } from '@/shared/css-utils';

export type ParseCssDeclarationsResult =
  | { ok: true; styles: Record<string, string> }
  | { ok: false; errorLine: number; reason: string };

const CSS_PROP_NAME_RE = /^(--[a-zA-Z0-9_-]+|[a-zA-Z-][a-zA-Z0-9-]*)$/;
const LINE_PROP_START_RE = /^\s*(--[a-zA-Z0-9_-]+|[a-zA-Z-][a-zA-Z0-9-]*)\s*:/;

/** Convert a camelCase style map into sorted/ordered `kebab-case: value;` CSS declarations. */
export function formatStylesToCssDeclarations(styles: Record<string, string>): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(styles)) {
    if (value == null || value === '') continue;
    const cssProp = key.startsWith('--') ? key : toKebab(key);
    lines.push(`${cssProp}: ${value};`);
  }
  return lines.join('\n');
}

/** Format a single declaration line (`prop: value;`) for CSS rule injection or previews. */
function toCssDeclarationString(styles: Record<string, string>, important = false): string {
  const suffix = important ? ' !important' : '';
  const parts: string[] = [];
  for (const [key, value] of Object.entries(styles)) {
    if (value == null || value === '') continue;
    const cssProp = key.startsWith('--') ? key : toKebab(key);
    parts.push(`${cssProp}: ${value}${suffix};`);
  }
  return parts.join(' ');
}

interface TopLevelStatement {
  text: string;
  startLine: number;
}

/**
 * Scan raw CSS declaration text to catch common syntax mistakes with exact line numbers
 * before delegating declaration normalization to `parseDeclarations`.
 */
export function parseCssDeclarationsStrict(text: string): ParseCssDeclarationsResult {
  if (!text.trim()) {
    return { ok: true, styles: {} };
  }

  let line = 1;
  let inComment = false;
  let commentStartLine = 1;
  let quote: '"' | "'" | null = null;
  let quoteStartLine = 1;
  let parenDepth = 0;
  let parenOpenLine = 1;

  const statements: TopLevelStatement[] = [];
  let current = '';
  let currentStartLine: number | null = null;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];

    if (inComment) {
      if (ch === '\n') line++;
      if (ch === '*' && next === '/') {
        inComment = false;
        i++;
      }
      continue;
    }

    if (quote) {
      if (ch === '\n') {
        return { ok: false, errorLine: quoteStartLine, reason: 'Unclosed string literal' };
      }
      if (ch === '\\' && i + 1 < text.length) {
        current += ch + next;
        i++;
        continue;
      }
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }

    if (ch === '/' && next === '*') {
      inComment = true;
      commentStartLine = line;
      i++;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      quoteStartLine = line;
      if (currentStartLine === null) currentStartLine = line;
      current += ch;
      continue;
    }

    if (ch === '{' || ch === '}') {
      return {
        ok: false,
        errorLine: line,
        reason: 'Write declarations only (without { } braces)',
      };
    }

    if (ch === '(') {
      if (parenDepth === 0) parenOpenLine = line;
      parenDepth++;
      if (currentStartLine === null) currentStartLine = line;
      current += ch;
      continue;
    }

    if (ch === ')') {
      if (parenDepth === 0) {
        return { ok: false, errorLine: line, reason: 'Unexpected closing parenthesis )' };
      }
      parenDepth--;
      current += ch;
      continue;
    }

    if (ch === ';' && parenDepth === 0) {
      const trimmed = current.trim();
      if (trimmed) {
        statements.push({ text: trimmed, startLine: currentStartLine ?? line });
      }
      current = '';
      currentStartLine = null;
      continue;
    }

    if (ch === '\n') {
      line++;
      if (currentStartLine !== null) current += ch;
      continue;
    }

    if (currentStartLine === null && !/\s/.test(ch)) {
      currentStartLine = line;
    }
    if (currentStartLine !== null) {
      current += ch;
    }
  }

  if (inComment) {
    return { ok: false, errorLine: commentStartLine, reason: 'Unclosed comment /* ... */' };
  }
  if (quote) {
    return { ok: false, errorLine: quoteStartLine, reason: 'Unclosed string literal' };
  }
  if (parenDepth > 0) {
    return { ok: false, errorLine: parenOpenLine, reason: 'Unclosed parenthesis (' };
  }

  const trailing = current.trim();
  if (trailing) {
    statements.push({ text: trailing, startLine: currentStartLine ?? line });
  }

  for (const stmt of statements) {
    // Check if a single statement spans multiple `prop: value` lines due to a missing `;`.
    const stmtLines = stmt.text.split('\n');
    if (stmtLines.length > 1) {
      let declLineOffset: number | null = null;
      for (let idx = 0; idx < stmtLines.length; idx++) {
        const lineText = stmtLines[idx].trim();
        if (!lineText) continue;
        if (LINE_PROP_START_RE.test(lineText)) {
          if (declLineOffset !== null) {
            return {
              ok: false,
              errorLine: stmt.startLine + declLineOffset,
              reason: 'Missing semicolon (;) at end of declaration',
            };
          }
          declLineOffset = idx;
        }
      }
    }

    const colonIdx = stmt.text.indexOf(':');
    if (colonIdx === -1) {
      return {
        ok: false,
        errorLine: stmt.startLine,
        reason: 'Expected "property: value"',
      };
    }

    const rawProp = stmt.text.slice(0, colonIdx).trim();
    const rawVal = stmt.text.slice(colonIdx + 1).trim();
    if (!CSS_PROP_NAME_RE.test(rawProp)) {
      return {
        ok: false,
        errorLine: stmt.startLine,
        reason: `Invalid CSS property "${rawProp}"`,
      };
    }
    if (!rawVal) {
      return {
        ok: false,
        errorLine: stmt.startLine,
        reason: `Missing value for "${rawProp}"`,
      };
    }
  }

  // Strip comments safely once syntax is validated, then delegate to the shared parser.
  const withoutComments = text.replace(/\/\*[\s\S]*?\*\//g, ' ');
  return { ok: true, styles: parseDeclarations(withoutComments) };
}

/**
 * Compute a mutation diff map from `prev` to `next`.
 * Removed keys map to `''` (Revyme delete-property invariant).
 * Keys in `protectedKeys` (e.g. `dynamicStyleKeys`) are never overwritten or deleted.
 */
export function diffStyleMaps(
  prev: Record<string, string>,
  next: Record<string, string>,
  protectedKeys?: Readonly<Record<string, unknown>>,
): Record<string, string> {
  const diff: Record<string, string> = {};

  for (const [key, val] of Object.entries(next)) {
    if (protectedKeys && key in protectedKeys) continue;
    if (prev[key] !== val) {
      diff[key] = val;
    }
  }

  for (const key of Object.keys(prev)) {
    if (protectedKeys && key in protectedKeys) continue;
    if (!(key in next) && prev[key] !== '') {
      diff[key] = '';
    }
  }

  return diff;
}

export interface ExtractExactTargetStylesInput {
  styleTarget: StyleTarget;
  activeSelector: string | null;
  controlStyles: Record<string, string>;
  cssRulesIndex: CssRuleEntry[];
  isReplica: boolean;
  vpWidth: number;
  dynamicStyleKeys?: Readonly<Record<string, unknown>>;
}

/**
 * Extract ONLY the CSS declarations owned directly by the currently active badge/rule
 * (no inherited base/desktop cascade, no inline-override masking, no dynamic JS expressions).
 */
export function extractExactTargetStyles(input: ExtractExactTargetStylesInput): Record<string, string> {
  const {
    styleTarget,
    activeSelector,
    controlStyles,
    cssRulesIndex,
    isReplica,
    vpWidth,
    dynamicStyleKeys,
  } = input;

  if (styleTarget.kind === 'class') {
    const selector =
      activeSelector ||
      buildClassSelector(styleTarget.classes, styleTarget.pseudo, styleTarget.descendant);
    if (!selector) return {};

    const targetWidth = isReplica && vpWidth > 0 ? vpWidth : undefined;
    const matching = cssRulesIndex.filter(
      (r) =>
        r.filePath === styleTarget.filePath &&
        r.selector === selector &&
        r.mediaMaxWidth === targetWidth,
    );
    if (matching.length === 0) return {};

    const unlayered = matching.filter((r) => !r.layer);
    const chosen = unlayered.length > 0 ? unlayered : matching;
    const out: Record<string, string> = {};
    for (const rule of chosen) {
      for (const [k, v] of Object.entries(rule.styles)) {
        if (v !== undefined && v !== '') out[k] = v;
      }
    }
    return out;
  }

  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(controlStyles)) {
    if (v === undefined || v === '') continue;
    if (!styleTarget.pseudo && dynamicStyleKeys && k in dynamicStyleKeys) continue;
    out[k] = v;
  }
  return out;
}

export interface LiveCssRuleInput {
  styleTarget: StyleTarget;
  activeSelector: string | null;
  selectedIds: string[];
  styles: Record<string, string>;
  isReplica: boolean;
  vpId?: string;
  vpWidth: number;
  isVisualCodeComponentMode: boolean;
  buildInlinePseudoSelector: (nodeId: string, pseudo: NonNullable<StyleTarget['pseudo']>) => string;
}

/**
 * Build a scoped `<style>` payload for targets whose live preview uses `setLiveSelectorCSS`
 * (class rules, inline pseudo rules, and visual code-component breakpoint rules).
 *
 * Scopes page live previews strictly to the active viewport root (`[data-viewport-primary="true"]`
 * on desktop or `[data-viewport="<vpId>"]` on replicas) so live rules in `[data-canvas-live-selector]`
 * never bleed into or override sibling viewport `@container` rules across the canvas.
 * Returns `null` when live preview should go through inline DOM `patchStyles` instead.
 */
export function buildScopedLiveCssRule(input: LiveCssRuleInput): string | null {
  const {
    styleTarget,
    activeSelector,
    selectedIds,
    styles,
    isReplica,
    vpId,
    vpWidth,
    isVisualCodeComponentMode,
    buildInlinePseudoSelector,
  } = input;

  if (styleTarget.kind === 'class') {
    const selector =
      activeSelector ||
      buildClassSelector(styleTarget.classes, styleTarget.pseudo, styleTarget.descendant);
    if (!selector) return '';
    const decls = toCssDeclarationString(styles, false);
    if (!decls) return '';
    const innerRule = `${selector} { ${decls} }`;
    if (isReplica && vpWidth > 0) {
      if (!isVisualCodeComponentMode && vpId) {
        return `@scope ([data-viewport="${vpId}"]) { ${innerRule} }`;
      }
      return `@scope ([data-content-root]) { @container (max-width: ${vpWidth}px) { ${innerRule} } }`;
    }
    if (!isVisualCodeComponentMode) {
      return `@scope ([data-viewport-primary="true"]) { ${innerRule} }`;
    }
    return `@scope ([data-content-root]) { ${innerRule} }`;
  }

  if (styleTarget.kind === 'inline' && styleTarget.pseudo) {
    if (selectedIds.length === 0) return '';
    const decls = toCssDeclarationString(styles, true);
    if (!decls) return '';
    const rules = selectedIds
      .map((id) => `${buildInlinePseudoSelector(id, styleTarget.pseudo!)} { ${decls} }`)
      .join(' ');
    if (isReplica && vpId && !isVisualCodeComponentMode) {
      return `@scope ([data-viewport="${vpId}"]) { ${rules} }`;
    }
    if (!isReplica && !isVisualCodeComponentMode) {
      return `@scope ([data-viewport-primary="true"]) { ${rules} }`;
    }
    return `@scope ([data-content-root]) { ${rules} }`;
  }

  if (isVisualCodeComponentMode && styleTarget.kind === 'inline' && isReplica && vpWidth > 0) {
    if (selectedIds.length === 0) return '';
    const decls = toCssDeclarationString(styles, true);
    if (!decls) return '';
    const rules = selectedIds
      .map((id) => `[data-cc-id="${id.replace(/"/g, '\\"')}"] { ${decls} }`)
      .join(' ');
    return `@scope ([data-content-root]) { @container (max-width: ${vpWidth}px) { ${rules} } }`;
  }

  return null;
}
