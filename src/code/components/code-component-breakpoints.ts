import type { CanvasNode } from '@/code/parsing/parser';
import { extractStyleCSS } from '@/code/parsing/parser';
import type { CssRuleEntry } from '@/code/parsing/css-rules-parser';
import { parseContainerRules } from '@/code/stores/container-query-store';
import { trace } from '@/shared/debug-trace';

export interface CodeComponentBreakpoint {
  width: number;
  queryType: 'max-width' | 'min-width';
  source: 'component-style' | 'globals-class' | 'node-override';
  selectors: string[];
  /** True for max-width breakpoints whose CSS rules can be edited by ControlProvider/class-style-gen. */
  editable: boolean;
}

const STANDARD_PRESET_WIDTHS = new Set([1280, 810, 390]);

function addSelector(list: string[], sel: string): void {
  if (sel && !list.includes(sel)) list.push(sel);
}

/** Collect CSS class names referenced in parsed nodes or static JSX className attrs as a fallback. */
function collectUsedClassNames(code: string, nodes?: ReadonlyMap<string, CanvasNode>): Set<string> {
  const out = new Set<string>();
  if (nodes && nodes.size > 0) {
    for (const node of nodes.values()) {
      for (const cls of node.classList ?? []) {
        if (cls) out.add(cls);
      }
      for (const cls of node.detectedDynamicClasses ?? []) {
        if (cls) out.add(cls);
      }
    }
  }
  const attrRe = /\bclassName\s*=\s*["']([^"']+)["']/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(code)) !== null) {
    for (const token of match[1].trim().split(/\s+/)) {
      if (token) out.add(token);
    }
  }
  return out;
}

/**
 * Scan `<style>` blocks inside a Code Component and matching class rules in `cssRulesIndex`
 * (e.g. `app/globals.css`) to discover responsive breakpoints already authored by an agent.
 */
export function detectCodeComponentBreakpoints(
  code: string,
  cssRulesIndex: ReadonlyArray<CssRuleEntry>,
  options?: { filePath?: string; nodes?: ReadonlyMap<string, CanvasNode> },
): CodeComponentBreakpoint[] {
  const byKey = new Map<string, CodeComponentBreakpoint>();

  const upsert = (
    width: number,
    queryType: 'max-width' | 'min-width',
    source: CodeComponentBreakpoint['source'],
    selectors: string[],
  ) => {
    if (!Number.isFinite(width) || width <= 0) return;
    const rounded = Math.round(width);
    const key = `${queryType}:${rounded}`;
    const existing = byKey.get(key);
    if (existing) {
      for (const sel of selectors) addSelector(existing.selectors, sel);
      if (source === 'component-style' && existing.source !== 'component-style') {
        existing.source = 'component-style';
      }
      return;
    }
    byKey.set(key, {
      width: rounded,
      queryType,
      source,
      selectors: selectors.filter(Boolean),
      editable: queryType === 'max-width',
    });
  };

  const componentCss = extractStyleCSS(code);
  if (componentCss) {
    // 1a. [data-id="..."] rules in component <style>
    const nodeRules = parseContainerRules(componentCss);
    for (const [maxWidth, selMap] of nodeRules) {
      const selectors = Array.from(selMap.keys()).map((id) => `[data-id="${id}"]`);
      upsert(maxWidth, 'max-width', 'node-override', selectors);
    }

    // 1b. Arbitrary @media / @container width queries in component <style>
    const mediaRe = /@(?:media|container)\s*[^{]*\b(max-width|min-width)\s*:\s*(\d+(?:\.\d+)?)px/gi;
    let m: RegExpExecArray | null;
    while ((m = mediaRe.exec(componentCss)) !== null) {
      const queryType = m[1].toLowerCase() === 'min-width' ? 'min-width' : 'max-width';
      const w = parseFloat(m[2]);
      upsert(w, queryType, 'component-style', []);
    }
  }

  // 2. Class-based @media (max-width: Npx) rules in globals.css or component <style>
  const usedClasses = collectUsedClassNames(code, options?.nodes);
  const filePath = options?.filePath;
  for (const rule of cssRulesIndex) {
    if (rule.mediaMaxWidth === undefined) continue;
    const matchesFile = Boolean(filePath && rule.filePath === filePath);
    const matchesUsedClass = rule.baseClasses.some((c) => usedClasses.has(c));
    if (!matchesFile && !matchesUsedClass) continue;
    const source: CodeComponentBreakpoint['source'] =
      rule.filePath === 'app/globals.css' ? 'globals-class' : 'component-style';
    upsert(rule.mediaMaxWidth, 'max-width', source, [rule.selector]);
  }

  const list = Array.from(byKey.values()).sort((a, b) => b.width - a.width);
  trace.fn('code-component-breakpoints:detect', {
    filePath: options?.filePath,
    count: list.length,
    widths: list.map((b) => `${b.queryType}:${b.width}`),
  });
  return list;
}

/** True when `width` matches one of the built-in width presets (1280 / 810 / 390). */
export function isStandardCodeComponentPresetWidth(width: number): boolean {
  return STANDARD_PRESET_WIDTHS.has(width);
}
