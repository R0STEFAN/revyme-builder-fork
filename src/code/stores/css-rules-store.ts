// css-rules-store.ts — Derived index of parsed CSS class rules across app/globals.css and active page <style>.

import { atom } from 'jotai';
import { stableCodeAtom } from './store';
import { projectFS, projectVersionAtom } from '@/code/project/project-fs';
import { activeFilePathAtom } from '@/code/project/active-file-store';
import { extractStyleCSS } from '@/code/parsing/parser';
import {
  parseCssClassRules,
  extractProjectClassNames,
  type CssRuleEntry,
} from '@/code/parsing/css-rules-parser';

/** Bumped on immediate class-rule mutations so cssRulesIndexAtom refreshes without
 *  triggering expensive whole-project scans gated on projectVersionAtom. */
export const cssRulesVersionAtom = atom(0);

export const cssRulesIndexAtom = atom<CssRuleEntry[]>((get) => {
  get(projectVersionAtom); // subscribe to globals.css mutations & undo/redo
  get(cssRulesVersionAtom);
  const pageCode = get(stableCodeAtom) || '';
  const activeFile = get(activeFilePathAtom) || 'app/page.client.tsx';
  const globalsCSS = projectFS.readFile('app/globals.css') || '';
  const pageCSS = extractStyleCSS(pageCode) || '';
  return [
    ...parseCssClassRules(globalsCSS, 'app/globals.css', 'globals'),
    ...parseCssClassRules(pageCSS, activeFile, 'page-style'),
  ];
});

export const projectClassNamesAtom = atom<string[]>((get) =>
  extractProjectClassNames(get(cssRulesIndexAtom)),
);

/**
 * Find the best-matching CSS class rule for `(selector, vpWidth)`.
 * - When `vpWidth` is omitted/null: matches the base rule (`mediaMaxWidth === undefined`).
 * - When `vpWidth` is provided: prefers an exact `mediaMaxWidth === vpWidth` match,
 *   then (unless `options.exactViewport`) the narrowest matching `@media (max-width: Npx)`
 *   where `vpWidth <= N`, then falls back to the base rule.
 */
export function findMatchedClassRule(
  rules: readonly CssRuleEntry[],
  selector: string,
  vpWidth?: number | null,
  options?: { exactViewport?: boolean; filePath?: string },
): CssRuleEntry | undefined {
  const normalized = selector.trim().replace(/\s+/g, ' ');
  if (!normalized) return undefined;

  const matching = rules.filter(
    (r) =>
      r.selector === normalized &&
      (!options?.filePath || r.filePath === options.filePath),
  );
  if (matching.length === 0) return undefined;

  // Prefer unlayered rules when both layered and unlayered exist; pick last in source order.
  const pickLast = (list: CssRuleEntry[]): CssRuleEntry | undefined => {
    if (list.length === 0) return undefined;
    const unlayered = list.filter((r) => !r.layer);
    const pool = unlayered.length > 0 ? unlayered : list;
    return pool[pool.length - 1];
  };

  if (vpWidth == null) {
    return pickLast(matching.filter((r) => r.mediaMaxWidth === undefined));
  }

  const exact = pickLast(matching.filter((r) => r.mediaMaxWidth === vpWidth));
  if (exact || options?.exactViewport) {
    return exact;
  }

  const widerMedia = matching
    .filter((r) => r.mediaMaxWidth !== undefined && vpWidth <= r.mediaMaxWidth)
    .sort((a, b) => a.mediaMaxWidth! - b.mediaMaxWidth!);
  if (widerMedia.length > 0) {
    const smallestWidth = widerMedia[0].mediaMaxWidth!;
    return pickLast(widerMedia.filter((r) => r.mediaMaxWidth === smallestWidth));
  }

  return pickLast(matching.filter((r) => r.mediaMaxWidth === undefined));
}
