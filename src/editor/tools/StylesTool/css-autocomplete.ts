/**
 * css-autocomplete.ts — Context-aware CSS property & keyword value autocomplete
 * for StyleRuleInspectorPopup.
 */

import type { CssRuleEntry } from '@/code/parsing/css-rules-parser';
import type { PresetToken } from '@/shared/types';

export interface CssPropertySpec {
  prop: string;
  /** Keyword / text values appropriate for this property. */
  values?: readonly string[];
  /** Whether color keywords & project color tokens are valid suggestions. */
  acceptsColor?: boolean;
  /** Optional unit/layout hint shown on the right of the dropdown. */
  category: 'layout' | 'flex' | 'grid' | 'spacing' | 'size' | 'typography' | 'visual' | 'fx';
}

export interface CssAutocompleteSuggestion {
  kind: 'property' | 'value';
  /** Display text in the dropdown list. */
  label: string;
  /** Secondary hint (category tag, `'keyword'`, `'token'`, or color hex preview). */
  hint?: string;
  /** Optional swatch hex/CSS color when suggesting a color token. */
  colorSwatch?: string;
  /** Exact text inserted when accepted. */
  insertText: string;
  /** Character offset range in the editor text to replace. */
  replaceFrom: number;
  replaceTo: number;
  /** If true (e.g. inserted `prop: `), immediately keep autocomplete active for value suggestions. */
  triggerValueNext?: boolean;
}

const CSS_PROPERTY_CATALOG: readonly CssPropertySpec[] = [
  // Layout & Positioning
  { prop: 'display', category: 'layout', values: ['flex', 'grid', 'block', 'inline-flex', 'inline-grid', 'inline-block', 'inline', 'none', 'contents'] },
  { prop: 'position', category: 'layout', values: ['relative', 'absolute', 'fixed', 'sticky', 'static'] },
  { prop: 'box-sizing', category: 'layout', values: ['border-box', 'content-box'] },
  { prop: 'overflow', category: 'layout', values: ['hidden', 'auto', 'scroll', 'visible', 'clip'] },
  { prop: 'overflow-x', category: 'layout', values: ['hidden', 'auto', 'scroll', 'visible', 'clip'] },
  { prop: 'overflow-y', category: 'layout', values: ['hidden', 'auto', 'scroll', 'visible', 'clip'] },
  { prop: 'visibility', category: 'layout', values: ['visible', 'hidden', 'collapse'] },
  { prop: 'isolation', category: 'layout', values: ['isolate', 'auto'] },
  { prop: 'z-index', category: 'layout', values: ['auto'] },
  { prop: 'top', category: 'layout', values: ['auto'] },
  { prop: 'right', category: 'layout', values: ['auto'] },
  { prop: 'bottom', category: 'layout', values: ['auto'] },
  { prop: 'left', category: 'layout', values: ['auto'] },
  { prop: 'inset', category: 'layout', values: ['auto'] },

  // Flexbox
  { prop: 'flex-direction', category: 'flex', values: ['row', 'column', 'row-reverse', 'column-reverse'] },
  { prop: 'flex-wrap', category: 'flex', values: ['nowrap', 'wrap', 'wrap-reverse'] },
  { prop: 'flex', category: 'flex', values: ['1 1 0%', '0 0 auto', 'auto', 'none'] },
  { prop: 'flex-grow', category: 'flex' },
  { prop: 'flex-shrink', category: 'flex' },
  { prop: 'flex-basis', category: 'flex', values: ['auto', 'content', 'fit-content'] },
  { prop: 'align-items', category: 'flex', values: ['stretch', 'center', 'flex-start', 'flex-end', 'baseline', 'start', 'end'] },
  { prop: 'align-content', category: 'flex', values: ['stretch', 'center', 'flex-start', 'flex-end', 'space-between', 'space-around', 'space-evenly'] },
  { prop: 'align-self', category: 'flex', values: ['auto', 'stretch', 'center', 'flex-start', 'flex-end', 'baseline'] },
  { prop: 'justify-content', category: 'flex', values: ['flex-start', 'center', 'flex-end', 'space-between', 'space-around', 'space-evenly', 'start', 'end'] },
  { prop: 'justify-items', category: 'flex', values: ['stretch', 'center', 'start', 'end'] },
  { prop: 'justify-self', category: 'flex', values: ['auto', 'stretch', 'center', 'start', 'end'] },
  { prop: 'place-items', category: 'flex', values: ['center', 'start', 'end', 'stretch'] },
  { prop: 'place-content', category: 'flex', values: ['center', 'space-between', 'start', 'end', 'stretch'] },
  { prop: 'place-self', category: 'flex', values: ['auto', 'center', 'start', 'end', 'stretch'] },
  { prop: 'order', category: 'flex' },
  { prop: 'gap', category: 'flex' },
  { prop: 'row-gap', category: 'flex' },
  { prop: 'column-gap', category: 'flex' },

  // Grid
  { prop: 'grid-template-columns', category: 'grid', values: ['repeat(2, minmax(0, 1fr))', 'repeat(3, minmax(0, 1fr))', 'repeat(4, minmax(0, 1fr))', 'repeat(12, minmax(0, 1fr))', 'repeat(auto-fit, minmax(240px, 1fr))', 'none'] },
  { prop: 'grid-template-rows', category: 'grid', values: ['auto', 'repeat(2, minmax(0, 1fr))', 'none'] },
  { prop: 'grid-auto-flow', category: 'grid', values: ['row', 'column', 'dense', 'row dense'] },
  { prop: 'grid-column', category: 'grid', values: ['1 / -1', 'auto', 'span 2 / span 2', 'span 3 / span 3', 'span 4 / span 4', 'span 6 / span 6'] },
  { prop: 'grid-row', category: 'grid', values: ['1 / -1', 'auto', 'span 2 / span 2'] },
  { prop: 'grid-area', category: 'grid', values: ['auto'] },

  // Sizing
  { prop: 'width', category: 'size', values: ['100%', 'auto', 'fit-content', 'max-content', 'min-content', '100vw', 'none'] },
  { prop: 'min-width', category: 'size', values: ['0', '100%', 'fit-content', 'max-content', 'min-content', 'auto'] },
  { prop: 'max-width', category: 'size', values: ['100%', 'none', 'fit-content', 'max-content', 'min-content'] },
  { prop: 'height', category: 'size', values: ['100%', 'auto', 'fit-content', '100vh', '100dvh', 'none'] },
  { prop: 'min-height', category: 'size', values: ['0', '100%', '100vh', '100dvh', 'auto'] },
  { prop: 'max-height', category: 'size', values: ['100%', 'none', '100vh', '100dvh'] },
  { prop: 'aspect-ratio', category: 'size', values: ['auto', '1 / 1', '16 / 9', '4 / 3', '3 / 2', '3 / 4'] },

  // Spacing
  { prop: 'padding', category: 'spacing' },
  { prop: 'padding-top', category: 'spacing' },
  { prop: 'padding-right', category: 'spacing' },
  { prop: 'padding-bottom', category: 'spacing' },
  { prop: 'padding-left', category: 'spacing' },
  { prop: 'padding-inline', category: 'spacing' },
  { prop: 'padding-block', category: 'spacing' },
  { prop: 'margin', category: 'spacing', values: ['0 auto', 'auto'] },
  { prop: 'margin-top', category: 'spacing', values: ['auto'] },
  { prop: 'margin-right', category: 'spacing', values: ['auto'] },
  { prop: 'margin-bottom', category: 'spacing', values: ['auto'] },
  { prop: 'margin-left', category: 'spacing', values: ['auto'] },
  { prop: 'margin-inline', category: 'spacing', values: ['auto'] },
  { prop: 'margin-block', category: 'spacing', values: ['auto'] },

  // Typography
  { prop: 'color', category: 'typography', acceptsColor: true, values: ['inherit', 'currentColor', 'transparent'] },
  { prop: 'font-family', category: 'typography', values: ['inherit', 'sans-serif', 'serif', 'monospace'] },
  { prop: 'font-size', category: 'typography' },
  { prop: 'font-weight', category: 'typography', values: ['normal', 'medium', 'bold', '300', '400', '500', '600', '700', '800'] },
  { prop: 'font-style', category: 'typography', values: ['normal', 'italic'] },
  { prop: 'line-height', category: 'typography', values: ['normal'] },
  { prop: 'letter-spacing', category: 'typography', values: ['normal'] },
  { prop: 'text-align', category: 'typography', values: ['left', 'center', 'right', 'justify', 'start', 'end'] },
  { prop: 'text-transform', category: 'typography', values: ['none', 'uppercase', 'lowercase', 'capitalize'] },
  { prop: 'text-decoration', category: 'typography', values: ['none', 'underline', 'line-through'] },
  { prop: 'text-overflow', category: 'typography', values: ['ellipsis', 'clip'] },
  { prop: 'white-space', category: 'typography', values: ['normal', 'nowrap', 'pre', 'pre-wrap', 'pre-line'] },
  { prop: 'word-break', category: 'typography', values: ['normal', 'break-all', 'break-word', 'keep-all'] },

  // Visual / Backgrounds / Borders
  { prop: 'background', category: 'visual', acceptsColor: true, values: ['transparent', 'none', 'currentColor'] },
  { prop: 'background-color', category: 'visual', acceptsColor: true, values: ['transparent', 'currentColor', 'inherit'] },
  { prop: 'background-image', category: 'visual', values: ['none', 'linear-gradient(180deg, rgba(0,0,0,0), rgba(0,0,0,0.6))', 'radial-gradient(circle, rgba(255,255,255,0.12), transparent)'] },
  { prop: 'background-size', category: 'visual', values: ['cover', 'contain', 'auto'] },
  { prop: 'background-position', category: 'visual', values: ['center', 'top', 'bottom', 'left', 'right'] },
  { prop: 'background-repeat', category: 'visual', values: ['no-repeat', 'repeat', 'repeat-x', 'repeat-y'] },
  { prop: 'border', category: 'visual', values: ['none', '1px solid currentColor'] },
  { prop: 'border-top', category: 'visual', values: ['none', '1px solid currentColor'] },
  { prop: 'border-right', category: 'visual', values: ['none', '1px solid currentColor'] },
  { prop: 'border-bottom', category: 'visual', values: ['none', '1px solid currentColor'] },
  { prop: 'border-left', category: 'visual', values: ['none', '1px solid currentColor'] },
  { prop: 'border-style', category: 'visual', values: ['solid', 'dashed', 'dotted', 'double', 'none'] },
  { prop: 'border-width', category: 'visual' },
  { prop: 'border-color', category: 'visual', acceptsColor: true, values: ['transparent', 'currentColor'] },
  { prop: 'border-radius', category: 'visual', values: ['9999px', '50%'] },
  { prop: 'border-top-left-radius', category: 'visual' },
  { prop: 'border-top-right-radius', category: 'visual' },
  { prop: 'border-bottom-right-radius', category: 'visual' },
  { prop: 'border-bottom-left-radius', category: 'visual' },
  { prop: 'outline', category: 'visual', values: ['none', '1px solid currentColor'] },
  { prop: 'outline-offset', category: 'visual' },
  { prop: 'box-shadow', category: 'visual', values: ['none'] },
  { prop: 'object-fit', category: 'visual', values: ['cover', 'contain', 'fill', 'none', 'scale-down'] },
  { prop: 'object-position', category: 'visual', values: ['center', 'top', 'bottom', 'left', 'right'] },
  { prop: 'fill', category: 'visual', acceptsColor: true, values: ['currentColor', 'none'] },
  { prop: 'stroke', category: 'visual', acceptsColor: true, values: ['currentColor', 'none'] },

  // Effects & Interaction
  { prop: 'opacity', category: 'fx' },
  { prop: 'cursor', category: 'fx', values: ['pointer', 'default', 'not-allowed', 'grab', 'grabbing', 'text', 'move', 'zoom-in'] },
  { prop: 'pointer-events', category: 'fx', values: ['auto', 'none'] },
  { prop: 'user-select', category: 'fx', values: ['none', 'auto', 'text', 'all'] },
  { prop: 'filter', category: 'fx', values: ['none', 'blur(8px)', 'brightness(0.9)', 'grayscale(1)'] },
  { prop: 'backdrop-filter', category: 'fx', values: ['none', 'blur(8px)', 'blur(12px)', 'blur(16px)'] },
  { prop: 'mix-blend-mode', category: 'fx', values: ['normal', 'multiply', 'screen', 'overlay', 'darken', 'lighten', 'difference', 'exclusion'] },
  { prop: 'transform', category: 'fx', values: ['none'] },
  { prop: 'transform-origin', category: 'fx', values: ['center', 'top left', 'top', 'bottom', 'left', 'right'] },
  { prop: 'transition', category: 'fx', values: ['all 0.2s ease', 'opacity 0.2s ease', 'transform 0.25s cubic-bezier(0.22, 1, 0.36, 1)', 'none'] },
  { prop: 'transition-property', category: 'fx', values: ['all', 'transform', 'opacity', 'color', 'background-color', 'border-color', 'none'] },
  { prop: 'transition-timing-function', category: 'fx', values: ['ease', 'ease-in-out', 'ease-out', 'ease-in', 'linear'] },
  { prop: 'will-change', category: 'fx', values: ['auto', 'transform', 'opacity'] },
];

const CATALOG_BY_PROP = new Map<string, CssPropertySpec>(
  CSS_PROPERTY_CATALOG.map((entry) => [entry.prop, entry]),
);

const MAX_SUGGESTIONS = 12;
const MAX_VAR_SUGGESTIONS = 24;

/** Find the start of the active CSS declaration before `cursorPos`. */
function findDeclarationStart(text: string, cursorPos: number): number {
  let parenDepth = 0;
  let quote: '"' | "'" | null = null;
  // Walk backward to nearest unquoted/top-level ';' or newline boundary (unless inside parens).
  for (let i = cursorPos - 1; i >= 0; i--) {
    const ch = text[i];
    if (quote) {
      if (ch === quote && text[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ')') parenDepth++;
    else if (ch === '(') {
      if (parenDepth > 0) parenDepth--;
    } else if ((ch === ';' || ch === '\n') && parenDepth === 0) {
      return i + 1;
    }
  }
  return 0;
}

/** Check if cursor sits inside a CSS comment `/* ... * /`. */
function isInsideCssComment(text: string, cursorPos: number): boolean {
  const before = text.slice(0, cursorPos);
  const lastOpen = before.lastIndexOf('/*');
  if (lastOpen === -1) return false;
  const lastClose = before.lastIndexOf('*/');
  return lastClose < lastOpen;
}

function rankMatch(candidate: string, queryLower: string): number {
  const c = candidate.toLowerCase();
  if (!queryLower) return 0;
  if (c === queryLower) return 100;
  if (c.startsWith(queryLower)) return 80;
  // Segment start match (e.g. `cols` or `font` in `typo-h1-font` or `display_font`)
  const parts = c.split(/[-_]/);
  if (parts.some((p) => p.startsWith(queryLower))) return 65;
  // Mid-word / camelCase match anywhere inside variable or property name
  if (c.includes(queryLower)) return 50;
  return -1;
}

function looksLikeColor(value: string): boolean {
  const v = value.trim().toLowerCase();
  return (
    v.startsWith('#') ||
    v.startsWith('rgb(') ||
    v.startsWith('rgba(') ||
    v.startsWith('hsl(') ||
    v.startsWith('hsla(') ||
    v.startsWith('oklch(') ||
    v.startsWith('oklab(') ||
    v.startsWith('color-mix(')
  );
}

interface AvailableCssVar {
  cssVar: string;
  value: string;
  category: string;
  colorSwatch?: string;
}

export interface ExtraCssVarSources {
  extraStyles?: Record<string, string>;
  globalsCss?: string | null;
  layoutCode?: string | null;
}

function isExtraCssVarSources(
  v: Record<string, string> | ExtraCssVarSources | undefined,
): v is ExtraCssVarSources {
  return !!v && ('extraStyles' in v || 'globalsCss' in v || 'layoutCode' in v);
}

/** Collect all deduplicated CSS custom properties (`--*`) from design tokens, stylesheet rules, globals CSS, layout fonts, and active rule styles. */
export function collectAvailableCssVars(
  presetTokens: PresetToken[] = [],
  cssRulesIndex: CssRuleEntry[] = [],
  sources?: Record<string, string> | ExtraCssVarSources,
): AvailableCssVar[] {
  const map = new Map<string, AvailableCssVar>();
  const normalized: ExtraCssVarSources = isExtraCssVarSources(sources)
    ? sources
    : { extraStyles: sources };

  for (const token of presetTokens) {
    const cssVar = `--${token.name.replace(/^--+/, '')}`;
    if (map.has(cssVar)) continue;
    map.set(cssVar, {
      cssVar,
      value: token.value,
      category: token.category,
      colorSwatch: token.category === 'color' || looksLikeColor(token.value) ? token.value : undefined,
    });
  }

  // Parse ALL `--name: value;` declarations in globals.css (multi-block :root, @theme, .dark, etc.)
  if (normalized.globalsCss) {
    const varDeclRe = /(--[a-zA-Z0-9_-]+)\s*:\s*([^;{}\n]+)\s*;/g;
    let m: RegExpExecArray | null;
    while ((m = varDeclRe.exec(normalized.globalsCss)) !== null) {
      const cssVar = m[1].trim();
      const val = m[2].trim();
      if (!val || map.has(cssVar)) continue;
      map.set(cssVar, {
        cssVar,
        value: val,
        category: cssVar.includes('font') ? 'font' : 'css var',
        colorSwatch: looksLikeColor(val) ? val : undefined,
      });
    }
  }

  // Parse `variable: '--font-...'` font loaders in app/layout.tsx
  if (normalized.layoutCode) {
    const layoutVarRe = /\bvariable\s*:\s*['"](--[a-zA-Z0-9_-]+)['"]/g;
    let m: RegExpExecArray | null;
    while ((m = layoutVarRe.exec(normalized.layoutCode)) !== null) {
      const cssVar = m[1].trim();
      if (map.has(cssVar)) continue;
      map.set(cssVar, {
        cssVar,
        value: 'next/font',
        category: 'font var',
      });
    }
  }

  for (const rule of cssRulesIndex) {
    for (const [k, v] of Object.entries(rule.styles)) {
      if (!k.startsWith('--') || !v) continue;
      if (map.has(k)) continue;
      map.set(k, {
        cssVar: k,
        value: v,
        category: 'css var',
        colorSwatch: looksLikeColor(v) ? v : undefined,
      });
    }
  }

  if (normalized.extraStyles) {
    for (const [k, v] of Object.entries(normalized.extraStyles)) {
      if (!k.startsWith('--') || !v) continue;
      if (map.has(k)) continue;
      map.set(k, {
        cssVar: k,
        value: v,
        category: 'local var',
        colorSwatch: looksLikeColor(v) ? v : undefined,
      });
    }
  }

  return Array.from(map.values());
}

/** Rank and format CSS variable suggestions for `--` or `var(--` queries, matching anywhere inside the variable name. */
function buildCssVarValueSuggestions(
  availableVars: AvailableCssVar[],
  varQuery: string,
  replaceFrom: number,
  replaceTo: number,
  formatInsertText: (cssVar: string) => string,
): CssAutocompleteSuggestion[] {
  const ranked: Array<{ score: number; suggestion: CssAutocompleteSuggestion }> = [];
  for (const item of availableVars) {
    const cleanName = item.cssVar.slice(2);
    const score = varQuery ? rankMatch(cleanName, varQuery) : 60;
    if (score < 0) continue;
    ranked.push({
      score,
      suggestion: {
        kind: 'value',
        label: item.cssVar,
        hint: item.value || item.category,
        colorSwatch: item.colorSwatch,
        insertText: formatInsertText(item.cssVar),
        replaceFrom,
        replaceTo,
      },
    });
  }
  ranked.sort((a, b) => b.score - a.score || a.suggestion.label.localeCompare(b.suggestion.label));
  return ranked.slice(0, MAX_VAR_SUGGESTIONS).map((r) => r.suggestion);
}

/**
 * Compute property or keyword/variable-value autocomplete suggestions for `cursorPos`.
 * Returns `[]` when no contextually relevant suggestions apply or when the active
 * token already uniquely matches an unambiguous value so pressing `Enter` creates a new line.
 */
export function getCssAutocompleteSuggestions(
  text: string,
  cursorPos: number,
  presetTokens: PresetToken[] = [],
  cssRulesIndex: CssRuleEntry[] = [],
  sources?: Record<string, string> | ExtraCssVarSources,
): CssAutocompleteSuggestion[] {
  if (cursorPos < 0 || cursorPos > text.length) return [];
  if (isInsideCssComment(text, cursorPos)) return [];

  const availableVars = collectAvailableCssVars(presetTokens, cssRulesIndex, sources);

  const declStart = findDeclarationStart(text, cursorPos);
  const beforeCursor = text.slice(declStart, cursorPos);

  // Determine end of current line / declaration slice after cursor
  let lineOrSemiEnd = text.length;
  for (let i = cursorPos; i < text.length; i++) {
    if (text[i] === ';' || text[i] === '\n') {
      lineOrSemiEnd = i;
      break;
    }
  }
  const afterCursorOnLine = text.slice(cursorPos, lineOrSemiEnd);
  const hasSemicolonAfter = text[lineOrSemiEnd] === ';';

  const colonIdx = beforeCursor.indexOf(':');

  // ── Property position (no ':' yet in this declaration) ──
  if (colonIdx === -1) {
    const propMatch = beforeCursor.match(/^(\s*)(--?[a-zA-Z0-9-]*|[a-zA-Z-]+)$/);
    if (!propMatch) return [];

    const indentLen = propMatch[1].length;
    const prefix = propMatch[2];
    const queryLower = prefix.toLowerCase();
    const afterWordMatch = afterCursorOnLine.match(/^[a-zA-Z0-9-]*/);
    const afterAfterWord = afterCursorOnLine.slice(afterWordMatch ? afterWordMatch[0].length : 0);
    const hasColonAhead = /^\s*:/.test(afterAfterWord);

    const replaceFrom = declStart + indentLen;
    const replaceTo = cursorPos + (afterWordMatch ? afterWordMatch[0].length : 0);

    const ranked: Array<{ score: number; suggestion: CssAutocompleteSuggestion }> = [];

    for (const spec of CSS_PROPERTY_CATALOG) {
      const score = rankMatch(spec.prop, queryLower);
      if (score < 0) continue;
      // Avoid reopening on exact full property match if colon already exists ahead
      if (spec.prop === queryLower && hasColonAhead) continue;

      ranked.push({
        score,
        suggestion: {
          kind: 'property',
          label: spec.prop,
          hint: spec.category,
          insertText: hasColonAhead ? spec.prop : `${spec.prop}: `,
          replaceFrom,
          replaceTo,
          triggerValueNext: !hasColonAhead,
        },
      });
    }

    // Include custom `--var` declarations from project tokens & rules when user types `--`
    if (prefix.startsWith('--')) {
      for (const item of availableVars) {
        const score = rankMatch(item.cssVar, queryLower);
        if (score < 0) continue;
        ranked.push({
          score: score + 5,
          suggestion: {
            kind: 'property',
            label: item.cssVar,
            hint: item.value || item.category,
            colorSwatch: item.colorSwatch,
            insertText: hasColonAhead ? item.cssVar : `${item.cssVar}: `,
            replaceFrom,
            replaceTo,
            triggerValueNext: false,
          },
        });
      }
    }

    ranked.sort((a, b) => b.score - a.score || a.suggestion.label.localeCompare(b.suggestion.label));
    return ranked.slice(0, MAX_SUGGESTIONS).map((r) => r.suggestion);
  }

  // ── Value position (':' already typed before cursor) ──
  const propName = beforeCursor.slice(0, colonIdx).trim().toLowerCase();
  if (!propName) return [];

  const valueBeforeCursor = beforeCursor.slice(colonIdx + 1);
  // 1) Inside `var(--...`: suggest ALL matching project/rule CSS variables (all categories)
  const varCallMatch = valueBeforeCursor.match(/var\(\s*(--?[a-zA-Z0-9_-]*)$/);
  if (varCallMatch) {
    const varQuery = varCallMatch[1].replace(/^--+/, '').toLowerCase();
    const replaceFrom = cursorPos - varCallMatch[1].length;
    const afterParenClose = /^\)/.test(afterCursorOnLine);
    return buildCssVarValueSuggestions(
      availableVars,
      varQuery,
      replaceFrom,
      cursorPos,
      (cssVar) => (afterParenClose ? cssVar : `${cssVar})`),
    );
  }

  // 2) Typing `--...` directly in value position (e.g. `font-size: --size`, `font-family: --font`, `gap: --`):
  // suggest ALL matching variables across all categories (substring included) and wrap as `var(--...)` on accept.
  const standaloneDashMatch = valueBeforeCursor.match(/(?:^|[\s,])(--[a-zA-Z0-9_-]*)$/);
  if (standaloneDashMatch) {
    const typedVar = standaloneDashMatch[1];
    const varQuery = typedVar.slice(2).toLowerCase();
    const replaceFrom = cursorPos - typedVar.length;
    const afterVarWord = afterCursorOnLine.match(/^[a-zA-Z0-9_-]*/)?.[0] ?? '';
    const replaceToToken = cursorPos + afterVarWord.length;
    const restAfterToken = text.slice(replaceToToken, lineOrSemiEnd).trim();
    const isWholeValue = valueBeforeCursor.slice(0, valueBeforeCursor.length - typedVar.length).trim() === '' && restAfterToken === '';
    const suffix = isWholeValue && !hasSemicolonAfter ? ';' : '';
    return buildCssVarValueSuggestions(
      availableVars,
      varQuery,
      replaceFrom,
      replaceToToken,
      (cssVar) => `var(${cssVar})${suffix}`,
    );
  }

  // Only suggest values when editing at end of value or typing non-numeric keyword/token
  if (afterCursorOnLine.trim().length > 0 && !/^[a-zA-Z0-9_-]+$/.test(afterCursorOnLine)) {
    return [];
  }

  const trimmedVal = valueBeforeCursor.trimStart();
  const leadingSpaceLen = valueBeforeCursor.length - trimmedVal.length;

  // Reject purely numeric input (e.g. `16px`, `0.5`, `-4px`) — user is entering measurements directly
  if (/^-?\d/.test(trimmedVal) && trimmedVal !== '0') {
    const specForNum = CATALOG_BY_PROP.get(propName);
    const matchesNumericKeyword = specForNum?.values?.some((v) => v.toLowerCase().startsWith(trimmedVal.toLowerCase()));
    if (!matchesNumericKeyword) return [];
  }

  const spec = CATALOG_BY_PROP.get(propName);
  const queryLower = trimmedVal.toLowerCase();
  const valueStartOffset = declStart + colonIdx + 1 + leadingSpaceLen;
  const replaceTo = lineOrSemiEnd;

  // Collect candidate values
  const seen = new Set<string>();
  const rankedValues: Array<{ score: number; index: number; suggestion: CssAutocompleteSuggestion }> = [];

  const appendSuffix = hasSemicolonAfter ? '' : ';';

  let orderIdx = 0;
  for (const val of spec?.values ?? []) {
    if (seen.has(val)) continue;
    seen.add(val);
    const score = queryLower ? rankMatch(val, queryLower) : 70;
    if (score < 0) continue;
    rankedValues.push({
      score,
      index: orderIdx++,
      suggestion: {
        kind: 'value',
        label: val,
        hint: 'keyword',
        insertText: `${val}${appendSuffix}`,
        replaceFrom: valueStartOffset,
        replaceTo,
      },
    });
  }

  // Suggest color tokens for color-accepting properties
  if (spec?.acceptsColor) {
    for (const token of presetTokens) {
      if (token.category !== 'color') continue;
      const cleanName = token.name.replace(/^--+/, '');
      const expr = `var(--${cleanName})`;
      if (seen.has(expr)) continue;
      seen.add(expr);
      const score = queryLower ? Math.max(rankMatch(expr, queryLower), rankMatch(cleanName, queryLower)) : 50;
      if (score < 0) continue;
      rankedValues.push({
        score,
        index: orderIdx++,
        suggestion: {
          kind: 'value',
          label: expr,
          hint: token.value,
          colorSwatch: token.value,
          insertText: `${expr}${appendSuffix}`,
          replaceFrom: valueStartOffset,
          replaceTo,
        },
      });
    }
  }

  // If typed value already matches an exact CSS keyword candidate (e.g. `flex` when `inline-flex`
  // also exists, or `grid` when `inline-grid` exists), close dropdown so Enter creates a new line.
  if (queryLower && rankedValues.some((r) => r.suggestion.label.toLowerCase() === queryLower)) {
    return [];
  }

  rankedValues.sort((a, b) => b.score - a.score || a.index - b.index);
  return rankedValues.slice(0, MAX_SUGGESTIONS).map((r) => r.suggestion);
}
