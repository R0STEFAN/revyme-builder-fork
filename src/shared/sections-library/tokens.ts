// tokens.ts — token hygiene for the token-driven (layout) blueprints.
//
// The base layouts reference the starter design tokens by name
// (var(--color-*), var(--space-*), var(--radius-*), var(--shadow-*),
// var(--typo-*-*)). A project created before those tokens existed has no
// definition for them, and an undefined custom property resolves to nothing:
// the section would insert "successfully" and paint unstyled.
//
// Decision (2026-12): the layouts REQUIRE the starter tokens rather than
// shipping `var(--x, fallback)` literals. A literal fallback is rejected by
// the oracle for spacing (SPACING_UNIT_NOT_PX accepts a single token or a
// token-with-token-fallback only), the UNKNOWN_TOKEN gate flags the missing
// token regardless of any fallback, and a fallback would silently pin one
// palette. Insertion tools therefore check first and refuse with the list of
// missing tokens, so the agent creates them (tokens.* / presets) before
// inserting.

/** Every `var(--name)` a piece of source references, in first-use order. */
export function referencedTokens(source: string): string[] {
  const out: string[] = [];
  for (const match of source.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
    if (!out.includes(match[1])) out.push(match[1]);
  }
  return out;
}

/** True when a stylesheet defines the custom property (anywhere, any block). */
function definesToken(css: string, token: string): boolean {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`${escaped}\\s*:`).test(css);
}

/** Tokens `source` references that `css` does not define (empty = ready). */
export function missingDesignTokens(source: string, css: string | null | undefined): string[] {
  if (!css) return referencedTokens(source);
  return referencedTokens(source).filter((token) => !definesToken(css, token));
}

/** The refusal message an insertion tool returns for missing tokens. */
export function missingTokensMessage(blueprintId: string, missing: string[]): string {
  const shown = missing.slice(0, 12).join(', ');
  const more = missing.length > 12 ? `, … (${missing.length} total)` : '';
  return (
    `"${blueprintId}" uses design tokens this project does not define yet: ${shown}${more}. ` +
    'Create them in app/globals.css first (tokens.* / manage_presets), then insert again. ' +
    'Layout blueprints have no literal fallbacks by design.'
  );
}
