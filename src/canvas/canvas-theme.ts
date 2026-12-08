// canvas-theme.ts — the canvas shows the website in the EDITOR's colour mode.
//
// A website's tokens live in app/globals.css twice: `:root { … }` for light
// and `:root.dark { … }` for dark (the class next-themes puts on <html> on
// the live site). The canvas iframe never carries that class — its <html> is
// the sandbox's — so the dark block never applied and the canvas could only
// ever paint the light scheme, whatever the editor was set to.
//
// The lifter now reads the editor's own mode (the `.dark` class the bottom
// toolbar toggles on the editor's <html>) and, in dark mode, appends the dark
// block AFTER the light one, scoped to [data-content-root] like every lifted
// token block; last rule wins, so the canvas paints the dark values. The
// toolbar re-lifts on toggle, and the preview is pinned to the same mode, so
// canvas, preview and the editor chrome agree.
//
// One extractor for both lifters (Renderer at render time, node-ops on token
// edits) — they used to keep two copies of this scan, and a rule one knew
// about and the other did not was exactly the kind of drift a live token
// edit would expose.

export type CanvasThemeMode = 'light' | 'dark';

/** The mode the editor chrome is in: the `.dark` class on its <html>. */
export function canvasThemeMode(): CanvasThemeMode {
  return typeof document !== 'undefined' && document.documentElement.classList.contains('dark')
    ? 'dark' : 'light';
}

/** Every `@<name> … { … }` block, nested braces included. A regex breaks on
 *  the nested `from { } to { }` of a keyframes rule. */
function atRuleBlocks(css: string, name: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < css.length) {
    const start = css.indexOf(name, i);
    if (start === -1) break;
    let j = start + name.length;
    while (j < css.length && css[j] !== '{') j++;
    if (j >= css.length) break;
    let depth = 1; j++;
    while (j < css.length && depth > 0) {
      if (css[j] === '{') depth++;
      else if (css[j] === '}') depth--;
      j++;
    }
    out.push(css.slice(start, j));
    i = j;
  }
  return out;
}

function stripAtRuleBlocks(css: string, name: string): string {
  let result = '';
  let i = 0;
  while (i < css.length) {
    const start = css.indexOf(name, i);
    if (start === -1) {
      result += css.slice(i);
      break;
    }
    result += css.slice(i, start);
    let j = start + name.length;
    while (j < css.length && css[j] !== '{') j++;
    if (j >= css.length) break;
    let depth = 1; j++;
    while (j < css.length && depth > 0) {
      if (css[j] === '{') depth++;
      else if (css[j] === '}') depth--;
      j++;
    }
    i = j;
  }
  return result;
}

/**
 * Rewrite interactive pseudo-class selectors (`:hover`, `:active`, `:focus-visible`)
 * including descendant and combinator selectors (e.g. `.card:hover .img { ... }`)
 * into canvas preview attribute selectors so editor state previews work without
 * colliding with live canvas pointer hover.
 */
export function rewriteHoverPreviewSelectors(css: string): string {
  return css
    .replace(/:hover(?=\s*[\{,>+~ .#:\[])/g, '[data-hover-preview]')
    .replace(/:active(?=\s*[\{,>+~ .#:\[])/g, '[data-active-preview]')
    .replace(/:focus-visible(?=\s*[\{,>+~ .#:\[])/g, '[data-focus-visible-preview]');
}

/**
 * Splice or insert the `/* canvas-classes-start * /.../* canvas-classes-end * /`
 * block into a `[data-canvas-styles]` stylesheet string, keeping classes after
 * tokens (when present) and before page-level `[data-id]` overrides.
 */
export function spliceCanvasClassesBlock(current: string, classesCSS: string): string {
  const startMarker = '/* canvas-classes-start */';
  const endMarker = '/* canvas-classes-end */';
  const startIdx = current.indexOf(startMarker);
  const endIdx = current.indexOf(endMarker);

  if (startIdx >= 0 && endIdx > startIdx) {
    return (
      current.slice(0, startIdx) +
      startMarker + '\n' + classesCSS + '\n' + endMarker +
      current.slice(endIdx + endMarker.length)
    );
  }
  if (!classesCSS) return current;

  const block = `${startMarker}\n${classesCSS}\n${endMarker}`;
  const tokensEndMarker = '/* canvas-tokens-end */';
  const tokensEndIdx = current.indexOf(tokensEndMarker);
  if (tokensEndIdx >= 0) {
    const insertAt = tokensEndIdx + tokensEndMarker.length;
    return current.slice(0, insertAt) + '\n' + block + current.slice(insertAt);
  }
  return block + (current ? '\n' + current : '');
}

function skipCssWsAndComments(css: string, pos: number, limit: number): number {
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

function stripCommentsForSelector(text: string): string {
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
  return out.trim();
}

function findCssMatchingBrace(css: string, openBraceIdx: number, limit: number): number {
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

function splitTopLevelSelectorList(selector: string): string[] {
  const parts: string[] = [];
  let cur = '';
  let parenDepth = 0;
  let bracketDepth = 0;
  let inQuote: string | null = null;
  let escaped = false;
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (inQuote) {
      cur += ch;
      if (ch === '\\') escaped = true;
      else if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      inQuote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(') parenDepth++;
    else if (ch === ')' && parenDepth > 0) parenDepth--;
    else if (ch === '[') bracketDepth++;
    else if (ch === ']' && bracketDepth > 0) bracketDepth--;
    else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      parts.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function isExcludedResetSelector(sel: string): boolean {
  const s = sel.trim();
  if (!s) return true;
  if (/^\*(?:::[a-zA-Z-]+)*$/.test(s)) return true;
  if (/^(?:html|body|a|img)$/i.test(s)) return true;
  if (/^:root(?:\.[a-zA-Z0-9_-]+|\[[^\]]*\])*$/.test(s)) return true;
  if (/^\[data-theme[^\]]*\]$/.test(s)) return true;
  return false;
}

function collectScopedClassRules(css: string, start: number, limit: number): string[] {
  const rules: string[] = [];
  let pos = start;
  while (pos < limit) {
    pos = skipCssWsAndComments(css, pos, limit);
    if (pos >= limit) break;

    let headerEnd = -1;
    let isBlock = false;
    let inQuote: string | null = null;
    let escaped = false;
    let parenDepth = 0;

    for (let i = pos; i < limit; i++) {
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
          i = limit;
          break;
        }
        i = close + 1;
        continue;
      }
      if (ch === '(') parenDepth++;
      else if (ch === ')' && parenDepth > 0) parenDepth--;
      else if (ch === '{') {
        headerEnd = i;
        isBlock = true;
        break;
      } else if (ch === ';' && parenDepth === 0) {
        headerEnd = i;
        isBlock = false;
        break;
      }
    }

    if (headerEnd === -1) break;
    if (!isBlock) {
      pos = headerEnd + 1;
      continue;
    }

    const closeBrace = findCssMatchingBrace(css, headerEnd, limit);
    if (closeBrace === -1) break;

    const rawHeader = stripCommentsForSelector(css.slice(pos, headerEnd));
    if (rawHeader.startsWith('@')) {
      const lower = rawHeader.toLowerCase();
      if (/^@(?:layer|scope)\b/.test(lower)) {
        // Unwrap @layer into unlayered rules (unlayered resets would otherwise beat @layer)
        rules.push(...collectScopedClassRules(css, headerEnd + 1, closeBrace));
      } else if (/^@(?:media|supports|container)\b/.test(lower)) {
        const inner = collectScopedClassRules(css, headerEnd + 1, closeBrace);
        if (inner.length > 0) {
          rules.push(`${rawHeader} {\n${inner.join('\n')}\n}`);
        }
      }
      // Skip @font-face, @keyframes, @-webkit-keyframes, @property, etc.
      pos = closeBrace + 1;
      continue;
    }

    const parts = splitTopLevelSelectorList(rawHeader);
    const kept = parts.filter((p) => !isExcludedResetSelector(p));
    if (kept.length > 0) {
      const body = css.slice(headerEnd + 1, closeBrace);
      const selectorOut = kept.length === parts.length ? rawHeader : kept.join(', ');
      rules.push(`${selectorOut} {${body}}`);
    }

    pos = closeBrace + 1;
  }
  return rules;
}

/**
 * What the canvas lifts out of app/globals.css, and nothing else: the token
 * blocks for `mode`, `@keyframes`, separately for the stable fonts sheet —
 * `@import` and `@font-face` — and separately `classesCSS` wrapped in
 * `@scope ([data-content-root]) { ... }`. Never the resets, `body`, `a`, `img`:
 * those would leak into the builder UI.
 *
 * `:root` is scoped to `[data-content-root]` for the same reason. A dark
 * block (`:root.dark`, or the legacy `[data-theme="dark"]`) is lifted only
 * in dark mode, after the light blocks, so its values win by order; any
 * other `[data-theme=…]` block is lifted as before.
 */
export function extractCanvasGlobals(
  rawCSS: string,
  mode: CanvasThemeMode,
): { tokensCSS: string; fontsCSS: string; classesCSS: string } {
  const imports: string[] = [];
  // @import MUST be the first rule in its sheet (CSS spec) — collected up
  // front and emitted first in the fonts sheet.
  const css = rawCSS.replace(/@import\s+url\([^)]*\)[^;]*;/g, (match) => {
    imports.push(match);
    return '';
  });
  const light: string[] = [];
  const dark: string[] = [];
  let m: RegExpExecArray | null;
  // Strip @media blocks so responsive typography/overrides are not lifted as unconditional globals.
  // Viewport-specific token assignments are resolved per-tile by buildViewportTokensCSS.
  const baseCss = stripAtRuleBlocks(css, '@media');
  const rootRx = /:root\s*\{([^}]*)\}/g;
  while ((m = rootRx.exec(baseCss)) !== null) light.push(`[data-content-root] {${m[1]}}`);
  const darkRx = /:root\.dark\s*\{([^}]*)\}/g;
  while ((m = darkRx.exec(baseCss)) !== null) dark.push(`[data-content-root] {${m[1]}}`);
  const themeRx = /\[data-theme([^\]]*)\]\s*\{([^}]*)\}/g;
  while ((m = themeRx.exec(baseCss)) !== null) {
    (/dark/.test(m[1]) ? dark : light).push(`[data-content-root] {${m[2]}}`);
  }
  const tokens = [...light, ...(mode === 'dark' ? dark : []), ...atRuleBlocks(css, '@keyframes')];
  const classRules = collectScopedClassRules(css, 0, css.length);
  const classesCSS = classRules.length > 0
    ? `@scope ([data-content-root]) {\n${classRules.join('\n')}\n}`
    : '';
  return {
    tokensCSS: tokens.join('\n'),
    fontsCSS: [...imports, ...atRuleBlocks(css, '@font-face')].join('\n'),
    classesCSS,
  };
}
