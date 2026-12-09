# CSS Classes, Styles Panel Target Bar, Code Component Freedom & AI Design Pipeline Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development` (recommended) or `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enable full CSS class authoring, inline-vs-class-vs-state editing in Revyme's `StylesTool` (`SelectorBar` + `StateStrip` + `TransitionControl`), unrestricted yet visually editable Hybrid Code Components (`auto` height, live `next-intl` + `@/cms/*.json`, `className`, `data-prop` inline editing), MCP v2 `classes.*`/`cssRules.*`, and viewport-sliced `observe.screenshot` — so AI agents produce editorial-grade sites from scratch while preserving 100% visual editing.

**Architecture:** Extend Revyme's single-source-of-truth loop (`ProjectFS → Parse → CanvasNode + CssRules → Sandbox Canvas → ControlProvider/StylesTool → MutationQueue → Generators → ProjectFS`) with standard unlayered CSS class rules (no `!important` on classes, safely beating unlayered universal resets while losing to inline overrides), `@scope ([data-content-root])` canvas isolation, a unified `styleTargetAtom` routed through `ControlProvider` (reusing all 25+ existing `ToolAtom` controls), cross-iframe locale/CMS runtime sync, auto-detected export dependencies, and content-driven/inline-editable Code Components.

**Tech Stack:** TypeScript, React 19, Jotai, Babel (`@babel/parser`, `@babel/traverse`, `@babel/standalone`), Comlink iframe bridge, Vitest, Zod, Playwright (CLI headless screenshots).

**Spec:** `docs/CSS_CLASSES_STYLES_PANEL_AND_AI_DESIGN_ARCHITECTURE_UA.md`

---

## Global Constraints

1. **Revyme Five Invariants (`AGENTS.md`):**
   - Never touch canvas iframe DOM directly from the parent frame — always go through `src/canvas/node-ops.ts` and `src/canvas/canvas-bridge.ts`.
   - Never read/write `ProjectFS` directly outside `modifyProjectFile` or the mutation queue.
   - Empty string `''` means **delete this style property** everywhere (inline, class rules, responsive overrides, live patches).
   - Every responsive write path takes viewport width (`vpId` / `vpWidth`); source uses `@media`, canvas transforms to `@container`.
   - Never touch `data/builds/` or untracked root files (`zgoda-batkiv-na-tatu.*`).
2. **Zero `!important` & NO `@layer` Wrapper on Class Rules (Critical Reset Compatibility):** Existing projects, `public/preview.html:7`, `src/canvas-sandbox/index.html:37`, and `src/preview/ServerPreview.tsx:226` all inject an **unlayered** `*, *::before, *::after { margin: 0; padding: 0; box-sizing: border-box; }`. Per CSS Cascade Layers spec, an unlayered reset ALWAYS beats any `@layer` rule (which would zero out every class's `padding`/`margin`). Therefore, class rules MUST be emitted **unlayered** and **without `!important`**: `.card` `(0,1,0)` and `.card:hover` `(0,2,0)` naturally beat `* { padding: 0 }` `(0,0,0)`, while cleanly losing to inline `style={{ ... }}` `(1,0,0,0)` and `@media [data-id="x"] { ... !important }`.
3. **100% Backward Compatibility:** Projects without `className` or CSS class rules must render and edit identically to current behavior (`styleTargetAtom` defaults to `{ kind: 'inline' }`). `parseCodeComponentDefaultSize` keeps `{ width: number | null; height: number | null }` for numeric pixel declarations.
4. **Editor UI Isolation & Stub Parity:** All user CSS rules (classes, states, Tailwind) injected into the canvas MUST be wrapped in `@scope ([data-content-root]) { ... }`. Every new RPC method added to `canvas-bridge.ts` / `node-ops.ts` MUST also be stubbed in `src/canvas-sandbox/stubs/canvas-bridge.ts` and `src/canvas-sandbox/stubs/node-ops.ts`.
5. **Iframe Sandbox Boundary (Locale & CMS):** Inside the sandbox iframe, `projectFS` is a stub — Code Components running in the iframe CANNOT read `projectFS.readFile('messages/*.json')` or `projectFS.readFile('cms/*.json')` directly. Locale dictionaries and CMS JSON data MUST be pushed across the Comlink bridge (`setRuntimeContext`).
6. **Non-Default Locale Safety (`next-intl`):** Inline `data-prop` edits inside Code Components while `isDefaultLocaleAtom === false` (or on `{t('key')}`-bound props) MUST write to `messages/{activeLocale}.json`, NEVER silently overwrite the default-locale literal in `page.client.tsx`.
7. **Export & Publish Dependency Parity (`source-export.ts`):** Every npm package allowed in `code-component-runtime.ts` `MODULE_MAP` (`clsx`, `lucide-react`, Tailwind) MUST be conditionally injected into exported Next.js `package.json` by `src/code/project/source-export.ts` when imported, or `next build` / `publish_deploy` will fail.
8. **Debug Traces & Verification:** Preserve and add `trace.action` / `trace.fn` calls; every task must pass its targeted `npx vitest run <test>` and `npx tsc --noEmit` before committing. On Windows PowerShell 5.1, separate commands with `;` (never `&&`).

---

## Orchestrator Execution Graph (Subagent Parallelization Map)

Dispatch parallel subagents ONLY within the same wave. Never run two subagents concurrently if they touch the same file. Merge/verify each wave before launching the next wave.

| Wave | Parallel Tracks | Owned Files (Disjoint) | Merge Gate Before Next Wave |
|---|---|---|---|
| **Wave 1** | **Task 1** (Parser, Oracle, Ingestion, `expandComponent`, `cms-gen`)<br>**Task 2** (CSS Rules Parser, Generator & `preset-gen` Guard)<br>**Task 3** (Viewport-Sliced Screenshots) | T1: `src/code/parsing/parser.ts`, `project-parser.ts`, `src/code/oracle/{check-file.ts,checks/style-object.ts}`, `packages/automation-core/src/ingestion/{styles.ts,jsx.ts}`<br>T2: `src/code/parsing/css-rules-parser.ts` (new), `src/code/generation/class-style-gen.ts` (new), `src/code/generation/preset-gen.test.ts`<br>T3: `packages/cli/src/mcp.ts`, `packages/automation-core/src/operations/observe.ts` | `npx tsc --noEmit` + targeted Vitest suites for T1, T2, T3 |
| **Wave 2** | **Task 4** (Canvas Scoping, Hover Rewrite, Bridge RPC & `editorSync` Refresh)<br>**Task 5** (CSS Rules Store, Target Store, Mutation Queue & `change-parts`) | T4: `src/canvas/{canvas-theme.ts,Renderer.ts,node-ops.ts,canvas-bridge.ts}`, `src/canvas-sandbox/{sandbox-api.ts,bridge-host.ts,bridge-sandbox.ts,sandbox/style-handlers.ts,stubs/canvas-bridge.ts,stubs/node-ops.ts}`, `src/ai/mcp/bridge-client.ts`, `src/backend/version-history.ts`<br>T5: `src/code/stores/{css-rules-store.ts,style-target-store.ts}` (new), `src/code/mutation/mutation-queue.ts`, `src/code/project/change-parts.ts` | `npx tsc --noEmit` + targeted Vitest suites for T4, T5 |
| **Wave 3** | **Task 6** (`ControlProvider` & `ControlLabel` Provenance + Locale Awareness) → then **Task 7** (`SelectorBar`, `StateStrip`, `TransitionControl`) | Sequential within Wave 3 (T7 consumes T6 context exports) | `npx tsc --noEmit` + UI tests (`ControlLabel`, `SelectorBar`, `StylesTool`) |
| **Wave 4** | **Task 8** (MCP v2 `classes.*`, `cssRules.*`, `fragments.insert({ css })` & `meta.guide`)<br>**Task 9** (Code Components Freedom: Fluid Sizing, Bridge-Synced `next-intl` + CMS + External API CMS, `className`, `MODULE_MAP`, Export `package.json`) | T8: `packages/automation-core/src/operations/{classes.ts,css-rules.ts,fragments.ts}`, `register-operations.ts`, `registry.ts` (`meta.guide`)<br>T9: `src/code/components/{controls-parser.ts,component-registry.ts}`, `src/canvas-sandbox/{sandbox-code-host.ts,sandbox-api.ts,bridge-host.ts,bridge-sandbox.ts}`, `src/canvas/{CodeComponentHost.tsx,code-component-runtime.ts}`, `src/preview/LivePreview.tsx`, `src/code/project/source-export.ts`, `src/code/oracle/check-file.ts` | `npx tsc --noEmit` + `npm run build --workspace=@revyme/cli` + T8 & T9 tests |
| **Wave 5** | **Task 10** (`data-prop` Locale-Aware Inline Canvas Editing in Code Components)<br>**Task 11** (Optional Tailwind Canvas/Export Bridge & Agent Skills Upgrade) → then **Task 12** (Final Gate) | T10: `src/canvas-sandbox/{protocol.ts,sandbox-code-host.ts}`, `src/canvas/canvas-bridge.ts`, `src/code/mutation/mutation-queue.ts`, `src/code/generation/code-component-prop-path.ts` (new)<br>T11: `src/canvas/canvas-tailwind.ts` (new), `.agents/skills/{revyme-director,revyme-code-components,revyme-mcp}/**` | Full `npx tsc --noEmit`, `npx vitest run`, `npm run build --workspace=@revyme/cli`, `npm run build:all` |

---

## Wave 1 — Core Parsing, CSS Rule AST, Ingestion, Oracle & Screenshot Slicing

### Task 1: Parse `className` on `CanvasNode`, Preserve `transition*` in Ingestion & Relax Oracle

**Files:**
- Modify: `src/code/parsing/parser.ts:44-46,137-160,1120-1155,1470-1505,1640-1675,4808-4820`
- Modify: `src/code/parsing/project-parser.ts:1600-1612`
- Modify: `src/code/oracle/check-file.ts:880-888`
- Modify: `src/code/oracle/checks/style-object.ts:12-20`
- Modify: `packages/automation-core/src/ingestion/styles.ts:167-205,365-393`
- Modify: `packages/automation-core/src/ingestion/jsx.ts:210-260,614-729`
- Test: `src/code/parsing/parser-classname.test.ts` (create)
- Test: `packages/automation-core/test/ingestion-classes-transitions.test.ts` (create)

**Interfaces:**
- Consumes: Existing Babel AST walkers in `parser.ts` and `ingestJSXNodes` in `ingestion/jsx.ts`.
- Produces:
  - `CanvasNode.className?: string`
  - `CanvasNode.classList?: string[]`
  - `CanvasNode.classNameExpression?: string`
  - `normalizeStyles(..., options?: { preserveTransitions?: boolean })` defaulting `preserveTransitions` to `true`.

- [ ] **Step 1: Write failing tests for `CanvasNode` class parsing and ingestion preservation**

Create `src/code/parsing/parser-classname.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { parseJSXToNodes } from './parser';

describe('parseJSXToNodes className support', () => {
  it('parses static string className into className and classList', () => {
    const code = `
      export default function Page() {
        return (
          <div data-id="root" style={{ width: '100%' }}>
            <article data-id="card-1" className="hero-card   glass-panel" style={{ padding: '24px' }}>
              <h2 data-id="title-1" className="editorial-heading">Hello</h2>
            </article>
          </div>
        );
      }
    `;
    const nodes = parseJSXToNodes(code);
    const card = nodes.get('card-1')!;
    expect(card.className).toBe('hero-card glass-panel');
    expect(card.classList).toEqual(['hero-card', 'glass-panel']);
    expect(card.classNameExpression).toBeUndefined();
    expect(card.attrs?.className).toBeUndefined();
  });

  it('preserves dynamic className expressions as read-only classNameExpression', () => {
    const code = `
      export default function Page({ active }: { active?: boolean }) {
        return (
          <div data-id="root" style={{ width: '100%' }}>
            <div data-id="box-1" className={active ? 'card is-active' : 'card'} style={{ width: '200px' }} />
          </div>
        );
      }
    `;
    const nodes = parseJSXToNodes(code);
    const box = nodes.get('box-1')!;
    expect(box.className).toBeUndefined();
    expect(box.classNameExpression).toContain('is-active');
  });
});
```

Create `packages/automation-core/test/ingestion-classes-transitions.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { normalizeStyles } from '../src/ingestion/styles';
import { ingestJSXNodes } from '../src/ingestion/jsx';
import { IdManager } from '../src/ingestion/ids';

describe('ingestion preserves className and CSS transitions', () => {
  it('preserves transition properties by default', () => {
    const out = normalizeStyles({
      transform: 'translateY(0px)',
      transition: 'transform 320ms cubic-bezier(0.22, 1, 0.36, 1)',
    });
    expect(out.transition).toBe('transform 320ms cubic-bezier(0.22, 1, 0.36, 1)');
  });

  it('preserves className and avoids forcing display:flex on class-styled layout containers', () => {
    const nodes = ingestJSXNodes(
      `<section className="bento-grid"><div className="bento-item"><p>Text</p></div></section>`,
      new IdManager()
    );
    expect(nodes[0].props?.className).toBe('bento-grid');
    expect(nodes[0].styles.display).toBeUndefined();
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/code/parsing/parser-classname.test.ts packages/automation-core/test/ingestion-classes-transitions.test.ts`  
Expected: FAIL (`card.className` is `undefined`, `out.transition` is `undefined`, `nodes[0].styles.display` is `'flex'`).

- [ ] **Step 3: Implement parser, Oracle, and ingestion updates**

1. In `src/code/parsing/parser.ts`:
   - Add fields to `export interface CanvasNode`:
     ```ts
     className?: string;
     classList?: string[];
     classNameExpression?: string;
     ```
   - Add helper `extractClassNameAttr(attrs: any[], code: string): { className?: string; classList?: string[]; classNameExpression?: string }`:
     ```ts
     function extractClassNameAttr(attrs: any[], code: string): {
       className?: string;
       classList?: string[];
       classNameExpression?: string;
     } {
       const attr = attrs.find((a) => a?.type === 'JSXAttribute' && a.name?.name === 'className');
       if (!attr || !attr.value) return {};
       if (attr.value.type === 'StringLiteral') {
         const normalized = attr.value.value.trim().replace(/\s+/g, ' ');
         return normalized ? { className: normalized, classList: normalized.split(' ') } : {};
       }
       if (attr.value.type === 'JSXExpressionContainer') {
         const expr = attr.value.expression;
         if (expr?.type === 'StringLiteral') {
           const normalized = expr.value.trim().replace(/\s+/g, ' ');
           return normalized ? { className: normalized, classList: normalized.split(' ') } : {};
         }
         if (expr?.type === 'TemplateLiteral' && expr.expressions.length === 0 && expr.quasis.length === 1) {
           const normalized = (expr.quasis[0].value.cooked ?? expr.quasis[0].value.raw).trim().replace(/\s+/g, ' ');
           return normalized ? { className: normalized, classList: normalized.split(' ') } : {};
         }
         if (typeof expr?.start === 'number' && typeof expr?.end === 'number') {
           return { classNameExpression: code.slice(expr.start, expr.end) };
         }
       }
       return {};
     }
     ```
   - Attach `...extractClassNameAttr(attrs, code)` in every walker that constructs a `CanvasNode` (keep `className` in `PARSED_SKIP_ATTRS` so it never leaks into generic `node.attrs`, preserving existing `parser.test.ts:443` expectation `expect(nodes.get('s1')!.attrs.className).toBeUndefined()`).
   - Verify `expandComponent` in `parser.ts` copies `className` / `classList` onto expanded child nodes of Design Component instances so classes inside Design Components render on pages.
   - Verify `cms-gen.ts` (`cms.list.create`) preserves `className` on CMS loop card templates when wrapping a node in `.map(...)` / `localizeRows(...)`.
   - Remove `'transition'` from `PARSED_SKIP_ATTRS` only for inline `style` (note: Framer Motion `<motion.div transition={{...}}>` is a JSX prop, so keep `'transition'` in `PARSED_SKIP_ATTRS` for JSX attributes — inline `style={{ transition: '...' }}` is already parsed by `extractStyles`).
2. In `src/code/oracle/check-file.ts:880-887`: remove the `CLASSNAME_STYLING` push (update any existing test in `src/code/oracle/check-file.test.ts` that asserted `CLASSNAME_STYLING` / `CSS_TRANSITION` so expectations match the new spec).
3. In `src/code/oracle/checks/style-object.ts`: disable `CSS_TRANSITION` and `CSS_ANIMATION` violations (keep `STYLE_SHORTHAND_LONGHAND_MIX`, `MINMAX_SIZE_UNIT`, and Tier 3 rules intact).
4. In `packages/automation-core/src/ingestion/styles.ts:193`: change `if (!options?.preserveTransitions && ...)` to `if (options?.preserveTransitions === false && ...)` so CSS transitions are preserved by default.
5. In `packages/automation-core/src/ingestion/jsx.ts`: in `autoHealNodeAndSubtree`, when `Boolean(node.props?.className)` is true and `node.styles.display` is omitted, skip auto-injecting `display: 'flex', flexDirection: 'column'` and `flex: '0 0 auto'` so CSS class grids/layouts are not overridden by inline styles.

- [ ] **Step 4: Run tests & typecheck**

Run: `npx vitest run src/code/parsing/parser-classname.test.ts src/code/parsing/parser.test.ts src/code/oracle/check-file.test.ts packages/automation-core/test/ingestion-classes-transitions.test.ts ; npx tsc --noEmit`  
Expected: All PASS, 0 TypeScript errors.

- [ ] **Step 5: Commit**

```powershell
git add src/code/parsing/parser.ts src/code/parsing/parser-classname.test.ts src/code/parsing/project-parser.ts src/code/oracle/check-file.ts src/code/oracle/check-file.test.ts src/code/oracle/checks/style-object.ts packages/automation-core/src/ingestion/styles.ts packages/automation-core/src/ingestion/jsx.ts packages/automation-core/test/ingestion-classes-transitions.test.ts
git commit -m "feat: parse className on CanvasNode, preserve CSS transitions, relax className/transition Oracle rules"
```

---

### Task 2: Non-Destructive CSS Rules Parser & Byte-Range Class Style Generator

**Files:**
- Create: `src/code/parsing/css-rules-parser.ts`
- Create: `src/code/generation/class-style-gen.ts`
- Test: `src/code/parsing/css-rules-parser.test.ts` (create)
- Test: `src/code/generation/class-style-gen.test.ts` (create)

**Interfaces:**
- Consumes: `toCamel`, `toKebab` from `@/shared/css-utils`; `normalizePseudoKind`, `type PseudoKind` from `@/code/parsing/pseudo-parser`; `findFirstElementByDataId` from `@/shared/ast-utils`; `trace` from `@/shared/debug-trace`.
- Produces:
  - `CssRuleEntry` interface & `parseCssClassRules(css: string, filePath: string, source: 'globals' | 'page-style'): CssRuleEntry[]`
  - `extractProjectClassNames(rules: CssRuleEntry[]): string[]`
  - `buildClassSelector(classes: string[], pseudo?: PseudoKind, descendant?: string): string`
  - `setNodeClassNameInCode(code: string, nodeId: string, className: string): string`
  - `updateClassRuleInCode(css: string, selector: string, styles: Record<string, string>, options?: { mediaMaxWidth?: number; layer?: string; keepEmpty?: boolean }): string`
  - `removeClassRuleInCode(css: string, selector: string, mediaMaxWidth?: number): string`
  - `updatePageStyleClassRuleInCode(pageCode: string, selector: string, styles: Record<string, string>, options?: { mediaMaxWidth?: number; keepEmpty?: boolean }): string`

- [ ] **Step 1: Write failing tests for CSS class rule parsing and byte-range generation**

Create `src/code/parsing/css-rules-parser.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { parseCssClassRules, extractProjectClassNames, buildClassSelector } from './css-rules-parser';

describe('css-rules-parser', () => {
  const sampleCSS = `
    :root { --color-bg: #faf7f2; }

    .hero-card {
      padding: 32px;
      border-radius: 16px;
      transition: transform 300ms ease;
    }
    .hero-card.featured {
      border-color: var(--color-brand);
    }
    @media (max-width: 810px) {
      .hero-card {
        padding: 20px;
      }
    }

    .hero-card:hover {
      transform: translateY(-4px);
    }
    .hero-card:hover .card-img {
      transform: scale(1.04);
    }
  `;

  it('parses base classes, combo classes, @media rules, states, and descendant selectors', () => {
    const rules = parseCssClassRules(sampleCSS, 'app/globals.css', 'globals');
    expect(rules).toHaveLength(5);

    const base = rules.find((r) => r.selector === '.hero-card' && r.mediaMaxWidth === undefined)!;
    expect(base.baseClasses).toEqual(['hero-card']);
    expect(base.styles).toEqual({
      padding: '32px',
      borderRadius: '16px',
      transition: 'transform 300ms ease',
    });

    const tablet = rules.find((r) => r.selector === '.hero-card' && r.mediaMaxWidth === 810)!;
    expect(tablet.styles.padding).toBe('20px');

    const hover = rules.find((r) => r.selector === '.hero-card:hover')!;
    expect(hover.pseudo).toBe('hover');
    expect(hover.descendant).toBeUndefined();

    const descHover = rules.find((r) => r.selector === '.hero-card:hover .card-img')!;
    expect(descHover.baseClasses).toEqual(['hero-card']);
    expect(descHover.pseudo).toBe('hover');
    expect(descHover.descendant).toBe('.card-img');

    expect(extractProjectClassNames(rules)).toEqual(['card-img', 'featured', 'hero-card']);
  });

  it('builds canonical selectors consistently', () => {
    expect(buildClassSelector(['hero-card', 'featured'])).toBe('.hero-card.featured');
    expect(buildClassSelector(['hero-card'], 'hover')).toBe('.hero-card:hover');
    expect(buildClassSelector(['hero-card'], 'before')).toBe('.hero-card::before');
    expect(buildClassSelector(['hero-card'], 'hover', '> img')).toBe('.hero-card:hover > img');
  });
});
```

Create `src/code/generation/class-style-gen.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { setNodeClassNameInCode, updateClassRuleInCode, removeClassRuleInCode } from './class-style-gen';
import { parseCssClassRules } from '@/code/parsing/css-rules-parser';

describe('class-style-gen', () => {
  it('sets, updates, and removes className on a JSX node without touching style', () => {
    const src = `export default function Page() { return <div data-id="box-1" style={{ padding: '16px' }}>Hi</div>; }`;
    const added = setNodeClassNameInCode(src, 'box-1', 'hero-card glass');
    expect(added).toContain('className="hero-card glass"');
    expect(added).toContain("style={{ padding: '16px' }}");

    const updated = setNodeClassNameInCode(added, 'box-1', 'hero-card');
    expect(updated).toContain('className="hero-card"');

    const cleared = setNodeClassNameInCode(updated, 'box-1', '');
    expect(cleared).not.toContain('className=');
  });

  it('creates, updates, deletes properties with empty string, and never adds !important', () => {
    const initial = `/* keep me */\n:root { --bg: #fff; }\n`;
    const c1 = updateClassRuleInCode(initial, '.hero-card', { padding: '24px', borderRadius: '12px' });
    expect(c1).toContain('/* keep me */');
    expect(c1).not.toContain('!important');
    expect(parseCssClassRules(c1, 'app/globals.css', 'globals')[0].styles).toEqual({
      padding: '24px',
      borderRadius: '12px',
    });

    const c2 = updateClassRuleInCode(c1, '.hero-card', { padding: '', borderRadius: '20px' });
    expect(parseCssClassRules(c2, 'app/globals.css', 'globals')[0].styles).toEqual({
      borderRadius: '20px',
    });

    const c3 = updateClassRuleInCode(c2, '.hero-card', { padding: '12px' }, { mediaMaxWidth: 810 });
    expect(c3).toContain('@media (max-width: 810px)');
    const removed = removeClassRuleInCode(c3, '.hero-card', 810);
    expect(parseCssClassRules(removed, 'app/globals.css', 'globals').filter((r) => r.mediaMaxWidth === 810)).toHaveLength(0);
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/code/parsing/css-rules-parser.test.ts src/code/generation/class-style-gen.test.ts`  
Expected: FAIL (modules do not exist).

- [ ] **Step 3: Implement `css-rules-parser.ts` and `class-style-gen.ts`**

Implement `src/code/parsing/css-rules-parser.ts`:
- Write a comment/string-aware balanced-brace scanner that walks top-level statements, descends recursively into `@layer ... { ... }` and `@media (max-width: Npx) { ... }` (recording `mediaMaxWidth` and `layer`), skips `@keyframes` / `@font-face` / `@import` / `:root` / `[data-id="..."]` rules, and parses every class-anchored selector (`.foo`, `.foo.bar`, `.foo:hover`, `.foo::before`, `.foo:hover .bar`, `.foo:hover > img`) into `CssRuleEntry` with exact `range: { start, end }`.
- Strip trailing `!important` on read, convert kebab property names to camelCase with `toCamel`, and implement `buildClassSelector(classes, pseudo, descendant)` + `extractProjectClassNames(rules)`.
- Add `trace.fn('css-rules-parser:parseCssClassRules', { filePath, count: rules.length })`.

Implement `src/code/generation/class-style-gen.ts`:
- `setNodeClassNameInCode`: locate the opening tag of `data-id="${nodeId}"` via `parseJSX` + `findFirstElementByDataId`, splice existing `className="..."` (or insert ` className="${escaped}"` right after `data-id="..."`, or delete the attribute when `className.trim() === ''`). Never touch unrelated nodes or formatting.
- `updateClassRuleInCode`: parse existing rules via `parseCssClassRules`.
  - If an exact `(selector, mediaMaxWidth)` match exists: merge declarations (`''` deletes key), format declarations without `!important`, splice only `rule.range.start..rule.range.end` (or delete the rule if 0 declarations remain and `!options?.keepEmpty`).
  - If not found: append into the matching `@media (max-width: Npx)` block or at the end of CSS (**UNLAYERED** — never wrap in `@layer` so unlayered universal resets in `preview.html`/`ServerPreview.tsx`/`globals.css` never beat class padding/margin), preserving all comments and sibling rules.
- Add a regression test in `src/code/generation/preset-gen.test.ts` verifying that `addPresetTokenToCSS` and `updatePresetTokenInCSS` preserve `.hero-card` class rules and `@media` blocks located below `:root { ... }` in `app/globals.css`.
- `removeClassRuleInCode`: locate matching rule via `parseCssClassRules` and splice out its range (cleaning up an empty `@media` wrapper if no rules remain inside).
- `updatePageStyleClassRuleInCode`: extract `<style>{`...`}</style>` from `pageCode`, apply `updateClassRuleInCode`, and splice back (or call `createStyleBlockInCode` if missing).
- Add `trace.fn` calls on every public generator function.

- [ ] **Step 4: Run tests & typecheck**

Run: `npx vitest run src/code/parsing/css-rules-parser.test.ts src/code/generation/class-style-gen.test.ts ; npx tsc --noEmit`  
Expected: All PASS, 0 TypeScript errors.

- [ ] **Step 5: Commit**

```powershell
git add src/code/parsing/css-rules-parser.ts src/code/parsing/css-rules-parser.test.ts src/code/generation/class-style-gen.ts src/code/generation/class-style-gen.test.ts
git commit -m "feat: add non-destructive CSS class rules parser and byte-range style generator"
```

---

### Task 3: Viewport-Sliced `observe.screenshot` for AI Art-Direction Critique

**Files:**
- Modify: `packages/cli/src/mcp.ts:212-360` (`captureHeadlessScreenshot`)
- Modify: `packages/automation-core/src/operations/observe.ts` (`observe.screenshot` input/output schema)
- Test: `packages/cli/test/mcp-screenshot.test.ts` (modify/extend)

**Interfaces:**
- Consumes: Existing `captureHeadlessScreenshot` scroll-walk logic in `packages/cli/src/mcp.ts` (commit `d08f4795`).
- Produces:
  - `observe.screenshot` optional params: `slices?: boolean`, `sliceHeight?: number` (default `900`), `maxSlices?: number` (default `6`), `overlapPx?: number` (default `60`).
  - Output includes `slices?: Array<{ index: number; y: number; height: number; path: string }>` when `slices: true`.

- [ ] **Step 1: Write failing test for slice calculation and output paths**

In `packages/cli/test/mcp-screenshot.test.ts`, add:

```ts
import { computeScreenshotSliceOffsets } from '../src/mcp';

describe('computeScreenshotSliceOffsets', () => {
  it('splits tall page into overlapping viewport slices capped at maxSlices', () => {
    const slices = computeScreenshotSliceOffsets({
      scrollHeight: 4200,
      sliceHeight: 900,
      overlapPx: 60,
      maxSlices: 6,
    });
    expect(slices.length).toBeLessThanOrEqual(6);
    expect(slices[0]).toEqual({ index: 0, y: 0, height: 900 });
    expect(slices[1].y).toBe(840);
    expect(slices[slices.length - 1].y + slices[slices.length - 1].height).toBeGreaterThanOrEqual(4200);
  });

  it('returns 1 slice when page fits within a single viewport', () => {
    const slices = computeScreenshotSliceOffsets({
      scrollHeight: 720,
      sliceHeight: 900,
      overlapPx: 60,
      maxSlices: 6,
    });
    expect(slices).toEqual([{ index: 0, y: 0, height: 720 }]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/cli/test/mcp-screenshot.test.ts`  
Expected: FAIL (`computeScreenshotSliceOffsets` not exported).

- [ ] **Step 3: Implement `computeScreenshotSliceOffsets` and sliced capture in `packages/cli/src/mcp.ts` + `observe.ts`**

1. Export `computeScreenshotSliceOffsets({ scrollHeight, sliceHeight = 900, overlapPx = 60, maxSlices = 6 })`:
   - Step size `step = Math.max(200, sliceHeight - overlapPx)`.
   - If total slices would exceed `maxSlices`, distribute offsets evenly from `0` to `Math.max(0, scrollHeight - sliceHeight)` across `maxSlices` frames so the footer is always captured.
2. In `captureHeadlessScreenshot`:
   - When `options.slices === true`, after the scroll-walk completes and settles, iterate over `computeScreenshotSliceOffsets(...)`, call `page.evaluate((y) => window.scrollTo(0, y), slice.y)`, wait 120ms for paint, capture `page.screenshot({ type: imgType, fullPage: false })` at viewport `{ width, height: slice.height }`, save each file to `<tmpDir>/<projectId>-<viewport>-slice-0<n>.png`, and return `{ path: slices[0].path, slices }`.
3. In `packages/automation-core/src/operations/observe.ts`: add `slices: z.boolean().optional()`, `sliceHeight: z.number().int().min(300).max(2000).optional()`, `maxSlices: z.number().int().min(1).max(12).optional()` to `observe.screenshot` inputSchema and forward them to the screenshot service.

- [ ] **Step 4: Run tests, rebuild CLI & typecheck**

Run: `npx vitest run packages/cli/test/mcp-screenshot.test.ts ; npx tsc --noEmit ; npm run build --workspace=@revyme/cli`  
Expected: All PASS, CLI bundle built cleanly.

- [ ] **Step 5: Commit**

```powershell
git add packages/cli/src/mcp.ts packages/cli/test/mcp-screenshot.test.ts packages/automation-core/src/operations/observe.ts
git commit -m "feat(mcp): add viewport-sliced capture mode to observe.screenshot"
```

---

## Wave 2 — Canvas Scoped Rendering, 60fps RPC, Stores & Mutation Queue

### Task 4: Scoped Canvas Classes, Descendant Hover Rewrite & 60fps `setCanvasClassesCSS` Bridge

**Files:**
- Modify: `src/canvas/canvas-theme.ts:76-117`
- Modify: `src/canvas/Renderer.ts:1054-1240,2905-2955`
- Modify: `src/canvas/node-ops.ts:443-560`
- Modify: `src/canvas/canvas-bridge.ts:140-210`
- Modify: `src/canvas-sandbox/sandbox-api.ts:200-225`
- Modify: `src/canvas-sandbox/bridge-host.ts:340-365`
- Modify: `src/canvas-sandbox/bridge-sandbox.ts:55-60,428-440`
- Modify: `src/canvas-sandbox/sandbox/style-handlers.ts:404-505`
- Test: `src/canvas/canvas-classes.test.ts` (create)

**Interfaces:**
- Consumes: `CanvasNode.className` (Task 1), `mediaToCanvasContainer` (`@/shared/canvas-band-queries`), `resolveContainerQueryUnits`.
- Produces:
  - `extractCanvasGlobals(rawCSS, mode)` returning `{ tokensCSS: string; fontsCSS: string; classesCSS: string }`
  - `rewriteHoverPreviewSelectors(css: string): string` (rewrites `.card:hover {` AND `.card:hover .img {` to `.card[data-hover-preview] ...`)
  - `refreshCanvasClasses(): void` in `src/canvas/node-ops.ts`
  - `setLiveSelectorCSS(css: string): void` and `clearLiveSelectorCSS(): void` in `src/canvas/node-ops.ts`
  - Bridge RPC `setCanvasClassesCSS(classesCSS: string)` and `setLiveSelectorCSS(css: string)` across `canvas-bridge.ts` + `canvas-sandbox/*`.

- [ ] **Step 1: Write failing tests for scoped `classesCSS` extraction and descendant hover rewrite**

Create `src/canvas/canvas-classes.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { extractCanvasGlobals, rewriteHoverPreviewSelectors } from './canvas-theme';

describe('extractCanvasGlobals classesCSS', () => {
  it('lifts class rules and @media into @scope ([data-content-root]) while excluding raw resets', () => {
    const raw = `
      @import url('https://fonts.googleapis.com/css2?family=Manrope&display=swap');
      * { box-sizing: border-box; }
      body { margin: 0; background: red; }
      :root { --bg: #faf7f2; }
      .hero-card { padding: 32px; transition: transform 0.3s ease; }
      .hero-card:hover .card-img { transform: scale(1.05); }
      @media (max-width: 810px) {
        .hero-card { padding: 20px; }
      }
    `;
    const { tokensCSS, fontsCSS, classesCSS } = extractCanvasGlobals(raw, 'light');
    expect(fontsCSS).toContain('@import');
    expect(tokensCSS).toContain('[data-content-root]');
    expect(classesCSS).toContain('@scope ([data-content-root])');
    expect(classesCSS).toContain('.hero-card');
    expect(classesCSS).toContain('@media (max-width: 810px)');
    expect(classesCSS).not.toMatch(/(?:^|\n)\s*\*\s*\{/);
    expect(classesCSS).not.toMatch(/(?:^|\n)\s*body\s*\{/);
  });
});

describe('rewriteHoverPreviewSelectors', () => {
  it('rewrites both terminal :hover and descendant :hover selectors', () => {
    const css = `.card:hover { opacity: 0.9; }\n.card:hover .card-img { transform: scale(1.05); }\n.card:hover > svg { color: red; }`;
    const out = rewriteHoverPreviewSelectors(css);
    expect(out).toContain('.card[data-hover-preview] { opacity: 0.9; }');
    expect(out).toContain('.card[data-hover-preview] .card-img { transform: scale(1.05); }');
    expect(out).toContain('.card[data-hover-preview] > svg { color: red; }');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/canvas/canvas-classes.test.ts`  
Expected: FAIL (`classesCSS` undefined, `rewriteHoverPreviewSelectors` not exported).

- [ ] **Step 3: Implement scoped `classesCSS`, DOM `class` sync, hover rewrite, and 60fps RPC**

1. In `src/canvas/canvas-theme.ts`:
   - Export `rewriteHoverPreviewSelectors(css: string): string`:
     ```ts
     export function rewriteHoverPreviewSelectors(css: string): string {
       return css
         .replace(/:hover(?=\s*[\{,>+~ .#:\[])/g, '[data-hover-preview]')
         .replace(/:active(?=\s*[\{,>+~ .#:\[])/g, '[data-active-preview]')
         .replace(/:focus-visible(?=\s*[\{,>+~ .#:\[])/g, '[data-focus-visible-preview]');
     }
     ```
   - Update `extractCanvasGlobals(rawCSS, mode)` to also collect all non-reset class/layer/`@media` rules (excluding `*`, `html`, `body`, bare `a`/`img` resets, `@import`, `@font-face`, `:root`, `@keyframes`), and wrap them in `@scope ([data-content-root]) {\n...\n}` as `classesCSS`.
2. In `src/canvas/Renderer.ts`:
   - Pass `lifted.classesCSS` through `mediaToCanvasContainer(..., drawnLadder)`, `rewriteHoverPreviewSelectors(...)`, and `resolveContainerQueryUnits(..., unitWidths, { drawnLadder: !!drawnLadder })`, wrapping inside `/* canvas-classes-start */\n${classesCSS}\n/* canvas-classes-end */\n`.
   - Replace `canvasCSS.replace(/:hover\s*\{/g, '[data-hover-preview]{')` on lines 1178–1180 with `rewriteHoverPreviewSelectors(...)`.
   - Update line 1092 `canvasOverrides` so live state preview can animate CSS transitions when toggled:
     ```ts
     const canvasOverrides = `[data-content-root]:not([data-state-preview-active]) * { animation: none !important; transition: none !important; }\n`
     ```
   - In `patchElement` (near line 2906): apply `node.className`:
     ```ts
     if (node.className) {
       if (el.getAttribute('class') !== node.className) el.setAttribute('class', node.className);
     } else if (!node.classNameExpression && el.hasAttribute('class')) {
       el.removeAttribute('class');
     }
     ```
3. In `src/canvas-sandbox/sandbox/style-handlers.ts`, `sandbox-api.ts`, `bridge-host.ts`, `bridge-sandbox.ts`, `stubs/canvas-bridge.ts`, `stubs/node-ops.ts`, `src/canvas/canvas-bridge.ts`, `src/canvas/node-ops.ts`, `src/ai/mcp/bridge-client.ts`, and `src/backend/version-history.ts`:
   - Add `setCanvasClassesCSS(classesCSS: string)` mirroring `setCanvasTokensCSS` (replaces `/* canvas-classes-start */.../* canvas-classes-end */` in `[data-canvas-styles]` at 60fps).
   - Add `setLiveSelectorCSS(css: string)` writing to a dedicated `<style data-canvas-live-selector="true">` element appended after `[data-canvas-styles]` (never overwritten by `renderNodes()`).
   - Add `refreshCanvasClasses()` in `src/canvas/node-ops.ts` (rAF-debounced like `refreshCanvasTokens`, computes scoped + container-query-transformed `classesCSS` from `projectFS.readFile('app/globals.css')` and pushes to both local DOM and `bridge.setCanvasClassesCSS`).
   - Call `refreshCanvasClasses()` from `refreshCanvasTokensImmediate()` (and export no-op stubs in `src/canvas-sandbox/stubs/node-ops.ts` and `stubs/canvas-bridge.ts`) so MCP `editorSync` (`src/ai/mcp/bridge-client.ts`), Undo/Redo (`src/backend/version-history.ts`), and AI token tools automatically refresh CSS classes on the open live canvas!

- [ ] **Step 4: Run tests & typecheck**

Run: `npx vitest run src/canvas/canvas-classes.test.ts src/canvas/Renderer.test.ts ; npx tsc --noEmit`  
Expected: All PASS, 0 TypeScript errors.

- [ ] **Step 5: Commit**

```powershell
git add src/canvas/canvas-theme.ts src/canvas/canvas-classes.test.ts src/canvas/Renderer.ts src/canvas/node-ops.ts src/canvas/canvas-bridge.ts src/canvas-sandbox/sandbox-api.ts src/canvas-sandbox/bridge-host.ts src/canvas-sandbox/bridge-sandbox.ts src/canvas-sandbox/sandbox/style-handlers.ts
git commit -m "feat(canvas): inject @scope-isolated CSS classes, descendant hover preview, and 60fps class stylesheet RPC"
```

---

### Task 5: CSS Rules Store, Style Target Store & Class Mutations in `mutation-queue.ts`

**Files:**
- Create: `src/code/stores/css-rules-store.ts`
- Create: `src/code/stores/style-target-store.ts`
- Modify: `src/code/mutation/mutation-queue.ts:251-320,905-930,2231-2320,2554-2620`
- Test: `src/code/mutation/class-mutations.test.ts` (create)

**Interfaces:**
- Consumes: `parseCssClassRules`, `extractProjectClassNames`, `buildClassSelector` (Task 2); `setNodeClassNameInCode`, `updateClassRuleInCode`, `removeClassRuleInCode`, `updatePageStyleClassRuleInCode` (Task 2); `refreshCanvasClasses` (Task 4).
- Produces:
  - `cssRulesIndexAtom`, `projectClassNamesAtom`, `findMatchedClassRule(rules, selector, vpWidth)`
  - `StyleTarget` union type, `styleTargetAtom`, `styleStatePreviewAtom`, `defaultStyleTargetAtom`
  - `Mutation` variants: `'setNodeClasses'`, `'updateClassRule'`, `'removeClassRule'`

- [ ] **Step 1: Write failing test for class mutations and globals.css synchronization**

Create `src/code/mutation/class-mutations.test.ts`:

```ts
import { describe, it, expect, beforeEach } from 'vitest';
import { resetProjectFS, projectFS } from '@/code/project/project-fs';
import { initMutationQueue, queueMutation, flushNow } from './mutation-queue';
import { parseCssClassRules } from '@/code/parsing/css-rules-parser';

describe('class mutations in mutation-queue', () => {
  const initialPage = `'use client';\nexport default function Page() { return <div data-id="root" style={{ width: '100%' }}><div data-id="card-1" style={{ padding: '16px' }} /></div>; }`;
  const initialGlobals = `:root { --color-bg: #faf7f2; }\n`;

  beforeEach(() => {
    resetProjectFS(new Map([
      ['app/page.client.tsx', initialPage],
      ['app/globals.css', initialGlobals],
    ]));
    initMutationQueue(initialPage, 'app/page.client.tsx', (nextCode) => {
      projectFS.writeFile('app/page.client.tsx', nextCode);
    });
  });

  it('commits setNodeClasses to page file and updateClassRule to app/globals.css', async () => {
    queueMutation({ type: 'setNodeClasses', nodeId: 'card-1', className: 'hero-card glass' });
    queueMutation({
      type: 'updateClassRule',
      filePath: 'app/globals.css',
      selector: '.hero-card:hover',
      styles: { transform: 'translateY(-4px)', transition: 'transform 250ms ease' },
    });
    await flushNow();

    expect(projectFS.readFile('app/page.client.tsx')).toContain('className="hero-card glass"');
    const rules = parseCssClassRules(projectFS.readFile('app/globals.css') || '', 'app/globals.css', 'globals');
    expect(rules.find((r) => r.selector === '.hero-card:hover')?.styles).toEqual({
      transform: 'translateY(-4px)',
      transition: 'transform 250ms ease',
    });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/code/mutation/class-mutations.test.ts`  
Expected: FAIL (unknown mutation types / TS error).

- [ ] **Step 3: Implement stores and mutation-queue handlers**

1. Create `src/code/stores/css-rules-store.ts`:
   ```ts
   import { atom } from 'jotai';
   import { stableCodeAtom, projectVersionAtom } from './store';
   import { activeFilePathAtom } from '@/code/project/active-file-store';
   import { projectFS } from '@/code/project/project-fs';
   import { extractStyleCSS } from '@/code/parsing/parser';
   import { parseCssClassRules, extractProjectClassNames, type CssRuleEntry } from '@/code/parsing/css-rules-parser';

   export const cssRulesIndexAtom = atom<CssRuleEntry[]>((get) => {
     get(projectVersionAtom); // subscribe to globals.css mutations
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
     extractProjectClassNames(get(cssRulesIndexAtom))
   );
   ```
2. Create `src/code/stores/style-target-store.ts`:
   ```ts
   import { atom } from 'jotai';
   import type { PseudoKind } from '@/code/parsing/pseudo-parser';

   export type StyleTarget =
     | { kind: 'inline'; pseudo?: PseudoKind }
     | { kind: 'class'; classes: string[]; pseudo?: PseudoKind; descendant?: string; filePath: string };

   export const styleTargetAtom = atom<StyleTarget>({ kind: 'inline' });
   export const styleStatePreviewAtom = atom<boolean>(true);
   ```
3. In `src/code/mutation/mutation-queue.ts`:
   - Add `'setNodeClasses'`, `'updateClassRule'`, `'removeClassRule'` to `export type Mutation`.
   - Handle `'setNodeClasses'` in `applyMutationCore` via `setNodeClassNameInCode(code, m.nodeId, m.className)`.
   - Handle `'updateClassRule'` & `'removeClassRule'`:
     - If `m.filePath === 'app/globals.css'`, read/modify/write `app/globals.css` in `projectFS` via `updateClassRuleInCode` / `removeClassRuleInCode`, and register them in `GLOBALS_CSS_VALUE_TYPES` / `GLOBALS_CSS_ADD_REMOVE_TYPES` so `bumpVersionForGlobalsCssMutations` calls both `refreshCanvasTokens()` and `refreshCanvasClasses()`.
     - Otherwise update the active page's `<style>` block via `updatePageStyleClassRuleInCode`.
   - Coalesce consecutive `updateClassRule` entries sharing `(filePath, selector, vpWidth)` inside `processQueue`.
   - Update `src/code/project/change-parts.ts` so `app/globals.css` diffs that add/modify `.class` rules report a dedicated `{ unit: 'class', names: ['.hero-card', ...] }` part instead of opaque `styles:other` in `ChangesCard`.

- [ ] **Step 4: Run tests & typecheck**

Run: `npx vitest run src/code/mutation/class-mutations.test.ts src/code/mutation/mutation-queue.test.ts ; npx tsc --noEmit`  
Expected: All PASS, 0 TypeScript errors.

- [ ] **Step 5: Commit**

```powershell
git add src/code/stores/css-rules-store.ts src/code/stores/style-target-store.ts src/code/mutation/mutation-queue.ts src/code/mutation/class-mutations.test.ts
git commit -m "feat(state): add css-rules-store, style-target-store, and class rule mutations"
```

---

## Wave 3 — `ControlProvider` Target Routing & `StylesTool` UI

### Task 6: Route `ControlProvider` Reads/Writes/Live Scrubbing by `styleTargetAtom` + Provenance in `ControlLabel`

**Files:**
- Modify: `src/editor/controls/ControlProvider.tsx:79-160,360-560`
- Modify: `src/editor/controls/ControlLabel.tsx:350-430,570-620`
- Test: `src/editor/controls/ControlProvider.class-target.test.tsx` (create)

**Interfaces:**
- Consumes: `styleTargetAtom`, `StyleTarget` (Task 5); `cssRulesIndexAtom` (Task 5); `buildClassSelector` (Task 2); `setLiveSelectorCSS`, `clearLiveSelectorCSS` (Task 4).
- Produces:
  - Extended `ControlContextValue`:
    - `styleTarget: StyleTarget`
    - `setStyleTarget: (next: StyleTarget) => void`
    - `styleProvenance: Record<string, PropertyProvenance>`
    - `styles`, `updateStyle`, `updateMultipleStyles`, `updateStyleLive` transparently routed according to `styleTarget`.

- [ ] **Step 1: Write failing test verifying `ControlProvider` routes edits to class rules, states, and inline overrides**

Create `src/editor/controls/ControlProvider.class-target.test.tsx`:

```tsx
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import React from 'react';
import { ControlProvider, useControl } from './ControlProvider';
import { styleTargetAtom } from '@/code/stores/style-target-store';

const queueMutationMock = vi.fn();
vi.mock('@/code/mutation/mutation-queue', async (orig) => {
  const actual = await orig<typeof import('@/code/mutation/mutation-queue')>();
  return { ...actual, queueMutation: (...args: any[]) => queueMutationMock(...args) };
});

describe('ControlProvider styleTarget routing', () => {
  beforeEach(() => queueMutationMock.mockReset());

  it('routes updateStyle to updateClassRule when styleTarget is a class + hover state', () => {
    const store = createStore();
    store.set(styleTargetAtom, {
      kind: 'class',
      classes: ['hero-card'],
      pseudo: 'hover',
      filePath: 'app/globals.css',
    });

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <Provider store={store}>
        <ControlProvider>{children}</ControlProvider>
      </Provider>
    );

    const { result } = renderHook(() => useControl(), { wrapper });
    act(() => {
      result.current.updateStyle('borderRadius', '20px');
    });

    expect(queueMutationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'updateClassRule',
        filePath: 'app/globals.css',
        selector: '.hero-card:hover',
        styles: { borderRadius: '20px' },
      })
    );
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/editor/controls/ControlProvider.class-target.test.tsx`  
Expected: FAIL (`updateClassRule` not called).

- [ ] **Step 3: Implement target routing in `ControlProvider.tsx` and provenance badge in `ControlLabel.tsx`**

1. In `src/editor/controls/ControlProvider.tsx`:
   - Subscribe to `useAtom(styleTargetAtom)` and `useAtomValue(cssRulesIndexAtom)`.
   - On `node?.id` change: reset `pseudo` to `undefined`; if previous target was `kind: 'class'` and all `classes` still exist on `node.classList`, keep it; otherwise switch to `{ kind: 'inline' }`.
   - Compute `activeSelector = styleTarget.kind === 'class' ? buildClassSelector(styleTarget.classes, styleTarget.pseudo, styleTarget.descendant) : null`.
   - Compute `resolvedStyles` and `styleProvenance`:
     - When `styleTarget.kind === 'class'`: resolve cascading class declarations (`base` → `vpWidth` if `isReplica` → `pseudo` state). Mark keys owned by the exact `(activeSelector, vpWidth)` as `{ source: 'target' }`; if `node?.styles[k]` is also set inline, mark `{ source: 'inline-override' }`.
     - When `styleTarget.kind === 'inline'` and `styleTarget.pseudo`: read from `pseudoStylesAtom.get(node.id)?.[styleTarget.pseudo]`.
     - When `styleTarget.kind === 'inline'` without `pseudo`: use existing `node.styles` + replica overrides; for any unset property present in `node.classList` matched CSS rules, record `{ source: 'class', selector: matchedRule.selector, filePath: matchedRule.filePath }`.
   - Update `updateStyle` / `updateMultipleStyles`:
     - `kind === 'class'` → clear live selector CSS and call `queueMutation({ type: 'updateClassRule', filePath: styleTarget.filePath, selector: activeSelector!, vpWidth: isReplica ? vpWidth : undefined, styles: cssStyles })`.
     - `kind === 'inline' && styleTarget.pseudo` → `queueMutation({ type: 'updatePseudoStyle', nodeId: id, pseudo: styleTarget.pseudo, styles: nextPseudoStyles })`.
     - `kind === 'inline' && !styleTarget.pseudo` → existing `updateNodeStyles(...)` path.
   - When `isDefaultLocale === false` (editing a secondary locale like `en`) and `styleTarget.kind === 'class'`: show an explicit badge in `SelectorBar` (*"Global class — applies to all locales"*) with an optional `[lang="en"]` toggle to scope the rule to `[lang="${activeLocale}"] ${selector}` instead of mutating the shared base class across all languages.
   - Update `updateStyleLive`:
     - When `kind === 'class'`, call `setLiveSelectorCSS` with `@scope ([data-content-root]) { ${previewSelector} { ${toKebab(key)}: ${value}; } }` (rewriting `:hover` to `[data-hover-preview]`).
2. In `src/editor/controls/ControlLabel.tsx`:
   - Read `styleProvenance[property]` from `useControl()`.
   - Render a subtle colored provenance dot (`class` = teal/slate, `inline-override` = amber) with a click popover: *"From `.hero-card` — Edit class"* (calls `setStyleTarget({ kind: 'class', classes: [...], filePath })`) or *"Overridden in Inline — Reset inline override"*.

- [ ] **Step 4: Run tests & typecheck**

Run: `npx vitest run src/editor/controls/ControlProvider.class-target.test.tsx src/editor/controls/ControlLabel.test.tsx ; npx tsc --noEmit`  
Expected: All PASS, 0 TypeScript errors.

- [ ] **Step 5: Commit**

```powershell
git add src/editor/controls/ControlProvider.tsx src/editor/controls/ControlLabel.tsx src/editor/controls/ControlProvider.class-target.test.tsx
git commit -m "feat(editor): route ControlProvider styles and provenance by active Inline/Class/State target"
```

---

### Task 7: `SelectorBar` (Inline + Classes + Combo + Sub-Selector), `StateStrip` & `TransitionControl` UI

**Files:**
- Create: `src/editor/tools/StylesTool/SelectorBar.tsx`
- Create: `src/editor/tools/StylesTool/atoms/TransitionControl.tsx`
- Modify: `src/editor/tools/StylesTool/atoms/index.ts`
- Modify: `src/editor/tools/StylesTool/dynamic-styles.ts`
- Modify: `src/editor/tools/StylesTool/index.tsx`
- Modify: `src/editor/PropertiesPanel.tsx:780-805`
- Test: `src/editor/tools/StylesTool/SelectorBar.test.tsx` (create)

**Interfaces:**
- Consumes: `useControl` (Task 6), `projectClassNamesAtom`, `cssRulesIndexAtom` (Task 5), `styleStatePreviewAtom` (Task 5), `parseTransitionShorthand` / `formatTransitionShorthand` / `CSS_EASING_OPTIONS` (`@/shared/animation-utils`), `getCanvasBridge().setAttribute` (for toggling `data-hover-preview` / `data-state-preview-active`).
- Produces:
  - `SelectorBar` component mounted at the top of `PropertiesPanel` / `StylesTool`
  - `TransitionControl` atom registered in `StylesTool` and `DYNAMIC_STYLES`

- [ ] **Step 1: Write failing component test for `SelectorBar` interactions**

Create `src/editor/tools/StylesTool/SelectorBar.test.tsx`:

```tsx
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import React from 'react';
import { SelectorBar } from './SelectorBar';
import { styleTargetAtom } from '@/code/stores/style-target-store';

vi.mock('../../controls/ControlProvider', () => ({
  useControl: () => ({
    nodeId: 'card-1',
    node: { id: 'card-1', type: 'div', name: 'Card', className: 'hero-card glass', classList: ['hero-card', 'glass'], styles: { padding: '24px' }, children: [], parentId: 'root' },
    styles: { padding: '24px' },
    styleTarget: { kind: 'inline' },
    setStyleTarget: vi.fn(),
  }),
}));

describe('SelectorBar', () => {
  it('renders Inline chip, class chips, add-class input, and state tabs', () => {
    const store = createStore();
    render(
      <Provider store={store}>
        <SelectorBar />
      </Provider>
    );

    expect(screen.getByRole('button', { name: /Inline/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /\.hero-card/i })).toBeTruthy();
    expect(screen.getByRole('button', { name: /\.glass/i })).toBeTruthy();
    expect(screen.getByPlaceholderText(/Add class/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: ':hover' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '::before' })).toBeTruthy();
  });

  it('selects a class and toggles :hover state on click', () => {
    const store = createStore();
    render(
      <Provider store={store}>
        <SelectorBar />
      </Provider>
    );

    fireEvent.click(screen.getByRole('button', { name: /\.hero-card/i }));
    expect(store.get(styleTargetAtom)).toMatchObject({ kind: 'class', classes: ['hero-card'] });

    fireEvent.click(screen.getByRole('button', { name: ':hover' }));
    expect(store.get(styleTargetAtom)).toMatchObject({ kind: 'class', classes: ['hero-card'], pseudo: 'hover' });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/editor/tools/StylesTool/SelectorBar.test.tsx`  
Expected: FAIL (`SelectorBar.tsx` does not exist).

- [ ] **Step 3: Implement `SelectorBar.tsx`, `TransitionControl.tsx`, and mount in `StylesTool` / `PropertiesPanel`**

1. Create `src/editor/tools/StylesTool/SelectorBar.tsx`:
   - **Row 1 — Target Well:**
     - Amber **`Inline`** chip (with active indicator dot when `Object.keys(node.styles).length > 0`).
     - Element class chips from `node.classList` (`.hero-card`, `.glass`):
       - Click selects single class `{ kind: 'class', classes: [cls], filePath }`.
       - `Shift`/`Alt` + Click toggles combo class preserving `node.classList` order.
       - `×` button dispatches `queueMutation({ type: 'setNodeClasses', nodeId: node.id, className: remaining.join(' ') })`.
     - Inline **`+ Add class`** input with fuzzy dropdown suggestions from `projectClassNamesAtom`. On Enter: validates `/^[a-zA-Z_-][a-zA-Z0-9_-]*$/`, appends class via `setNodeClasses`, creates rule if missing (`updateClassRule` with `keepEmpty: true`), and activates it.
     - Source selector dropdown (`app/globals.css` vs active page `<style>`).
     - Optional **Sub-selector** picker when `styleTarget.kind === 'class'` (`None`, `> img`, `> svg`, or child classes detected from `node.children`) for visual parent-hover editing (`.hero-card:hover > img`).
   - **Row 2 — `StateStrip`:**
     - Tabs: `Default`, `:hover`, `:active`, `:focus-visible`, `::before`, `::after`, plus `+` menu (`:focus`, `:focus-within`, `:disabled`, `:checked`, `::placeholder`, custom suffix).
     - Dot indicator on any tab that already has CSS declarations in `cssRulesIndexAtom` (for class target) or `pseudoStylesAtom` (for inline target).
     - Eye toggle (`styleStatePreviewAtom`): when enabled and a state like `:hover` is active, sets `data-hover-preview="true"` on the selected node via `getCanvasBridge().setAttribute(nodeId, vpPrefix, 'data-hover-preview', 'true')` (and clears it on cleanup/target change).
2. Create `src/editor/tools/StylesTool/atoms/TransitionControl.tsx`:
   - Reuses `parseTransitionShorthand`, `formatTransitionShorthand`, `CSS_EASING_OPTIONS` from `@/shared/animation-utils`.
   - Reads/writes `styles.transition` through `useControl()` so it works identically on `Inline`, `.class`, and `.class:hover`.
3. Register `TransitionControl` in `src/editor/tools/StylesTool/atoms/index.ts`, `dynamic-styles.ts`, and `StylesTool/index.tsx`.
4. Mount `<SelectorBar />` at the top of the visual inspector in `src/editor/PropertiesPanel.tsx` (hidden for SVG groups / vector sets / non-styleable nodes).

- [ ] **Step 4: Run tests & typecheck**

Run: `npx vitest run src/editor/tools/StylesTool/SelectorBar.test.tsx ; npx tsc --noEmit`  
Expected: All PASS, 0 TypeScript errors.

- [ ] **Step 5: Commit**

```powershell
git add src/editor/tools/StylesTool/SelectorBar.tsx src/editor/tools/StylesTool/SelectorBar.test.tsx src/editor/tools/StylesTool/atoms/TransitionControl.tsx src/editor/tools/StylesTool/atoms/index.ts src/editor/tools/StylesTool/dynamic-styles.ts src/editor/tools/StylesTool/index.tsx src/editor/PropertiesPanel.tsx
git commit -m "feat(ui): add SelectorBar (Inline/Classes/States) and TransitionControl to StylesTool"
```

---

## Wave 4 — MCP v2 Class/CSS Operations & Code Components Freedom

### Task 8: MCP v2 `classes.*`, `cssRules.*`, and `fragments.insert({ css })`

**Files:**
- Create: `packages/automation-core/src/operations/classes.ts`
- Create: `packages/automation-core/src/operations/css-rules.ts`
- Modify: `packages/automation-core/src/operations/fragments.ts` (optional `css?: string` field)
- Modify: `packages/automation-core/src/register-operations.ts`
- Test: `packages/automation-core/test/capabilities/T26-classes-and-css-rules.test.ts` (create)

**Interfaces:**
- Consumes: `setNodeClassNameInCode`, `updateClassRuleInCode`, `removeClassRuleInCode`, `updatePageStyleClassRuleInCode` (Task 2); `parseCssClassRules` (Task 2).
- Produces:
  - MCP operations: `classes.set`, `classes.add`, `classes.remove`, `cssRules.list`, `cssRules.set`, `cssRules.batchSet`, `cssRules.remove`.
  - Extended `fragments.insert` / `fragments.replace` accepting optional `css?: string` (written to `app/globals.css` or page `<style>` in the same atomic transaction).

- [ ] **Step 1: Write failing capability tests for `classes.*`, `cssRules.*`, and `fragments.insert({ css })`**

Create `packages/automation-core/test/capabilities/T26-classes-and-css-rules.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { defaultRegistry } from '../../src/registry';
import '../../src/register-operations';

describe('T26: classes.* and cssRules.* MCP operations', () => {
  const baseFiles = new Map([
    ['app/globals.css', ':root { --color-bg: #faf7f2; }\n'],
    ['app/page.client.tsx', `'use client';\nexport default function Page() { return <div data-id="root" style={{ width: '100%' }}><div data-id="card-1" style={{ width: '320px' }} /></div>; }`],
  ]);

  it('registers and executes classes.add and cssRules.batchSet', async () => {
    const addOp = defaultRegistry.get('classes.add')!;
    const batchOp = defaultRegistry.get('cssRules.batchSet')!;
    expect(addOp).toBeDefined();
    expect(batchOp).toBeDefined();

    const snap = { files: new Map(baseFiles), revision: 1 } as any;
    const res1 = await addOp.execute(snap, { nodeId: 'card-1', classes: ['editorial-card', 'hover-lift'] });
    expect(res1.changes[0].content).toContain('className="editorial-card hover-lift"');

    const res2 = await batchOp.execute(snap, {
      filePath: 'app/globals.css',
      rules: [
        { selector: '.editorial-card', styles: { borderRadius: '16px', transition: 'transform 300ms ease' } },
        { selector: '.editorial-card:hover', styles: { transform: 'translateY(-6px)' } },
        { selector: '.editorial-card:hover img', styles: { transform: 'scale(1.05)' } },
      ],
    });
    expect(res2.changes[0].path).toBe('app/globals.css');
    expect(res2.changes[0].content).toContain('.editorial-card:hover img');
    expect(res2.changes[0].content).not.toContain('!important');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/automation-core/test/capabilities/T26-classes-and-css-rules.test.ts`  
Expected: FAIL (`classes.add` / `cssRules.batchSet` not registered).

- [ ] **Step 3: Implement `classes.ts`, `css-rules.ts`, extend `fragments.ts`, register & rebuild CLI**

1. Create `packages/automation-core/src/operations/classes.ts`:
   - `classes.set({ filePath?, nodeId, className })`
   - `classes.add({ filePath?, nodeId, classes: string[] })`
   - `classes.remove({ filePath?, nodeId, classes: string[] })`
   - Register all three on `defaultRegistry`.
2. Create `packages/automation-core/src/operations/css-rules.ts`:
   - `cssRules.list({ filePath? })` (returns parsed `CssRuleEntry[]` from `app/globals.css` + active page).
   - `cssRules.set({ filePath?, selector, styles, breakpoint?, layer? })` (resolves breakpoint aliases `tablet` → `810`, `mobile` → `390` via `resolveBreakpointWidth`).
   - `cssRules.batchSet({ filePath?, rules: Array<{ selector, styles, breakpoint?, layer? }> })` (applies all rules in one atomic file change).
   - `cssRules.remove({ filePath?, selector, breakpoint? })`
   - Register all four on `defaultRegistry`.
3. In `packages/automation-core/src/operations/fragments.ts`: add `css: z.string().optional()` and `cssTarget: z.enum(['globals', 'page']).optional()` to `fragments.insert` and `fragments.replace`; when provided, append/merge CSS cleanly into `app/globals.css` (default `'globals'`) or page `<style>` in the returned `changes` array.
4. Export `./operations/classes` and `./operations/css-rules` from `packages/automation-core/src/register-operations.ts`.
5. Update `TASK_SCOPES` in `packages/automation-core/src/registry.ts` (`meta.guide`, lines `400-616`) so `quick-ui-insert`, `full-page-pipeline`, `motion-and-interactions`, and `read-only-audit` no longer contradict the new skills (remove *"CSS transitions on JSX nodes are stripped automatically"*, add `classes.*`, `cssRules.batchSet`, `fragments.insert({ css })`, and `observe.screenshot({ slices: true })` to recommended tools & recipes).

- [ ] **Step 4: Run tests, typecheck & rebuild `@revyme/cli`**

Run: `npx vitest run packages/automation-core/test/capabilities/T26-classes-and-css-rules.test.ts ; npx tsc --noEmit ; npm run build --workspace=@revyme/cli`  
Expected: All PASS, CLI bundle rebuilt.

- [ ] **Step 5: Commit**

```powershell
git add packages/automation-core/src/operations/classes.ts packages/automation-core/src/operations/css-rules.ts packages/automation-core/src/operations/fragments.ts packages/automation-core/src/register-operations.ts packages/automation-core/test/capabilities/T26-classes-and-css-rules.test.ts
git commit -m "feat(mcp): add classes.*, cssRules.* operations and css support in fragments.insert"
```

---

### Task 9: Code Component Freedom — Fluid Sizing, Real `next-intl` + `@/cms/*.json`, `className` & Expanded `MODULE_MAP`

**Files:**
- Modify: `src/code/components/controls-parser.ts:84-173`
- Modify: `src/canvas-sandbox/sandbox-code-host.ts:90-115,340-410`
- Modify: `src/canvas/CodeComponentHost.tsx:50-75`
- Modify: `src/canvas/code-component-runtime.ts:1-25,184-260`
- Modify: `src/code/oracle/check-file.ts:69-106`
- Test: `src/code/components/controls-parser.fluid.test.ts` (create)
- Test: `src/canvas/code-component-runtime.i18n-cms.test.ts` (create)

**Interfaces:**
- Consumes: `projectFS` (`@/code/project/project-fs`), `activeLocale` / `messages/*.json`.
- Produces:
  - `parseCodeComponentDefaultSize(code)` supporting `'100%'`, `'auto'`, `'fit-content'` in addition to pixel numbers, plus `isSectionCodeComponent(code): boolean` (`/** @section true */`).
  - `setCanvasRuntimeLocale(locale: string, messages: Record<string, any>)` in `code-component-runtime.ts`.
  - Dynamic `@/cms/*.json` and local `./*` module resolution inside `compileCodeComponent`.
  - `className` forwarded through `CodeComponentHost.tsx`.

- [ ] **Step 1: Write failing tests for fluid sizing, `className` forwarding, and live `next-intl` + `@/cms/*.json` in code components**

Create `src/code/components/controls-parser.fluid.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { parseCodeComponentLayoutMeta, parseComponentControlsMeta } from './controls-parser';

describe('controls-parser fluid sizing & TS Props fallback', () => {
  it('supports fluid 100% width and auto height annotations', () => {
    const code = `
      'use client';
      /** @section true */
      /** @defaultWidth 100% */
      /** @defaultHeight auto */
      /** @controls { "headline": { "type": "text", "label": "Headline", "default": "Studio" } } */
      export default function HeroSection({ headline = 'Studio' }: { headline?: string }) {
        return <section data-id="root"><h1>{headline}</h1></section>;
      }
    `;
    const size = parseCodeComponentLayoutMeta(code);
    expect(size.width).toBe('100%');
    expect(size.height).toBe('auto');
    expect(size.isSection).toBe(true);
    expect(parseComponentControlsMeta(code)?.controls.headline.type).toBe('text');
  });
});
```

Create `src/canvas/code-component-runtime.i18n-cms.test.ts`:

```ts
import { describe, it, expect, beforeEach } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { resetProjectFS } from '@/code/project/project-fs';
import { compileCodeComponent, setCanvasRuntimeLocale } from './code-component-runtime';

describe('code-component-runtime live i18n and CMS JSON imports', () => {
  beforeEach(() => {
    resetProjectFS(new Map([
      ['messages/uk.json', JSON.stringify({ hero: { title: 'Соломія Весна' } })],
      ['cms/series.json', JSON.stringify([{ id: '1', title: 'Світло ранку' }])],
    ]));
    setCanvasRuntimeLocale('uk', { hero: { title: 'Соломія Весна' } });
  });

  it('resolves next-intl translations and @/cms/*.json imports inside compiled code components', () => {
    const code = `
      'use client';
      import { useTranslations, useLocale } from 'next-intl';
      import series from '@/cms/series.json';
      export default function Gallery() {
        const t = useTranslations('hero');
        const locale = useLocale();
        return <div data-id="root">{locale}:{t('title')}:{series[0].title}</div>;
      }
    `;
    const Comp = compileCodeComponent(code, 'Gallery')!;
    const html = renderToStaticMarkup(React.createElement(Comp));
    expect(html).toContain('uk:Соломія Весна:Світло ранку');
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/code/components/controls-parser.fluid.test.ts src/canvas/code-component-runtime.i18n-cms.test.ts`  
Expected: FAIL (regex only matches digits; `setCanvasRuntimeLocale` not exported; `@/cms/series.json` unresolved).

- [ ] **Step 3: Implement fluid sizing, live `next-intl` + `@/cms/*.json`, `className` pass-through, and expanded `IMPORT_ALLOWLIST`**

1. In `src/code/components/controls-parser.ts` AND `src/code/components/component-registry.ts`:
   - Keep `parseCodeComponentDefaultSize(code)` returning `{ width: number | null; height: number | null }` for numeric pixel annotations (preserving all existing `controls-parser.test.ts` expectations) AND add `parseCodeComponentLayoutMeta(code)` returning `{ width: number | string | null; height: number | string | null; isSection: boolean }` supporting `100%`, `auto`, `fit-content`, `fill` (normalized to `100%`), and `/** @section true */`.
   - **CRITICAL FIX in `src/code/components/component-registry.ts:215-227` (`getCodeComponentInsertSize`):** use `parseCodeComponentLayoutMeta(code)` and format with `typeof declared.width === 'number' ? `${declared.width}px` : declared.width` so `'100%'` and `'auto'` NEVER become `'100%px'` or `'autopx'`!
2. In `src/canvas-sandbox/sandbox-code-host.ts`:
   - When a mounted code component has `height === 'auto'` or `height === 'fit-content'` (or `@section true`), render without forcing a fixed pixel height on the wrapper (reusing `hasUserDim` guard so `ResizeObserver` never enters a feedback loop).
3. In `src/canvas/CodeComponentHost.tsx:60` (and update `CodeComponentHost.test.ts:98-116`):
   - Forward `node.className` onto the code component's `props.className` when present (keep skipping `data-*` and `style`, which are handled separately).
4. In `src/canvas/code-component-runtime.ts`, `src/canvas-sandbox/{sandbox-api.ts,bridge-host.ts,bridge-sandbox.ts}`, and `src/preview/LivePreview.tsx`:
   - Maintain module-level `_runtimeLocale`, `_runtimeMessages`, and `_runtimeCmsCollections` updated by `setCanvasRuntimeLocale(locale, messages)` and `setCanvasCmsData(collections)`.
   - **Cross-iframe bridge sync (CRITICAL):** expose `setRuntimeContext({ locale, messages, cmsCollections })` on `sandbox-api.ts` / `bridge-host.ts` / `bridge-sandbox.ts` and call it from the parent whenever `activeLocaleAtom`, `messages/*.json`, or `collectionDataAtom` changes — because `projectFS` is a stub inside the sandbox iframe! Also seed it identically in `src/preview/LivePreview.tsx`.
   - Update `stubUseTranslations(namespace)` to look up nested keys in `_runtimeMessages` (falling back to the key string if missing) and `useLocale()` to return `_runtimeLocale`.
   - In the custom `require` resolver inside `compileCodeComponent`:
     - Resolve `/^@\/cms\/([a-z0-9-]+)\.json$/` from `_runtimeCmsCollections[name]` (falling back to `projectFS.readFile('cms/' + name + '.json')` in parent/Node tests), so both local JSON CMS and `localizeRows(rows, useLocale())` from `@revyme/runtime` work identically on canvas, preview, and production!
     - Add `clsx` (lightweight built-in helper `(...args) => args.flat().filter(Boolean).join(' ')`) and `lucide-react` (if installed in workspace `package.json`, else lazy icon proxy) to `MODULE_MAP`.
     - Allow relative sibling component imports (`./SubComponent`) by recursively calling `compileCodeComponent` from an injected file map / `projectFS`.
5. **External API CMS (`cms.api.*`) & Export `package.json` Parity (`src/code/project/source-export.ts:1250-1305,2262-2280`):**
   - In `buildPackageJson` (`source-export.ts:2262`): scan all project `.tsx`/`.ts`/`.css` files and conditionally add `clsx` (`^2.1.1`), `lucide-react` (`^0.500.0`), `embla-carousel*`, and Tailwind devDependencies (`tailwindcss`, `@tailwindcss/postcss`, `postcss.config.mjs`) whenever imported, so `next build` / `publish_deploy` / `export_generate` never fail with `Module not found`.
   - In `source-export.ts:1251,1299`: extend the `apiCollections['slug']` detector to also recognize `<MyCodeComponent items={apiCollections['slug']} />` props so External API CMS collections work seamlessly inside Hybrid Code Components.
6. In `src/code/oracle/check-file.ts:69-106`: add `/^clsx$/`, `/^lucide-react$/`, and `/^\.\//` (for sibling helper modules inside `components/` when `kind === 'code-component'`) to `IMPORT_ALLOWLIST`, and verify `cms-dialect.ts` / `cms-locale-dialect.ts` do not falsely reject valid `@/cms/*.json` imports inside `kind === 'code-component'`.

- [ ] **Step 4: Run tests & typecheck**

Run: `npx vitest run src/code/components/controls-parser.fluid.test.ts src/canvas/code-component-runtime.i18n-cms.test.ts src/canvas/CodeComponentHost.test.ts ; npx tsc --noEmit`  
Expected: All PASS, 0 TypeScript errors.

- [ ] **Step 5: Commit**

```powershell
git add src/code/components/controls-parser.ts src/code/components/controls-parser.fluid.test.ts src/canvas-sandbox/sandbox-code-host.ts src/canvas/CodeComponentHost.tsx src/canvas/CodeComponentHost.test.ts src/canvas/code-component-runtime.ts src/canvas/code-component-runtime.i18n-cms.test.ts src/code/oracle/check-file.ts
git commit -m "feat(code-components): enable fluid section sizing, className forwarding, live next-intl and CMS JSON imports"
```

---

## Wave 5 — `data-prop` Inline Canvas Editing, Optional Tailwind Bridge, Skills & Final Gate

### Task 10: Inline Canvas Editing of `data-prop` Text Inside Code Components

**Files:**
- Modify: `src/canvas-sandbox/protocol.ts` (add `codeComponentPropEdit` event)
- Modify: `src/canvas-sandbox/sandbox-code-host.ts` (attach double-click inline editor on `[data-prop]` inside mounted code components)
- Modify: `src/canvas/canvas-bridge.ts` (dispatch `codeComponentPropEdit` to mutation queue)
- Modify: `src/code/mutation/mutation-queue.ts` (route prop update for literal prop or nested `objectList` path `items[0].title`)
- Test: `src/code/generation/code-component-prop-path.test.ts` (create)

**Interfaces:**
- Consumes: `SandboxEvent` (`src/canvas-sandbox/protocol.ts`), existing component instance prop writer in `mutation-queue.ts`.
- Produces:
  - `SandboxEvent` variant: `{ type: 'codeComponentPropEdit'; nodeId: string; propPath: string; value: string }`
  - `updatePropPathValue(currentProps, propPath, nextValue)` supporting both flat props (`headline`) and indexed array paths (`items[0].title`).

- [ ] **Step 1: Write failing unit test for flat & nested `data-prop` path updates**

Create `src/code/generation/code-component-prop-path.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { applyPropPathUpdate } from './code-component-prop-path';

describe('applyPropPathUpdate', () => {
  it('updates a top-level text prop', () => {
    const next = applyPropPathUpdate({ headline: 'Old', align: 'left' }, 'headline', 'New Headline');
    expect(next).toEqual({ headline: 'New Headline', align: 'left' });
  });

  it('updates a nested objectList item field without mutating original array', () => {
    const orig = { items: [{ title: 'A', desc: '1' }, { title: 'B', desc: '2' }] };
    const next = applyPropPathUpdate(orig, 'items[1].title', 'B Updated');
    expect(next.items[1].title).toBe('B Updated');
    expect(orig.items[1].title).toBe('B');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/code/generation/code-component-prop-path.test.ts`  
Expected: FAIL (`code-component-prop-path.ts` does not exist).

- [ ] **Step 3: Implement `applyPropPathUpdate`, sandbox `[data-prop]` dblclick handler, and bridge commit**

1. Create `src/code/generation/code-component-prop-path.ts` implementing immutable `applyPropPathUpdate(props, propPath, nextValue)` handling `foo` and `items[0].title` paths.
2. In `src/canvas-sandbox/protocol.ts`: add `| { type: 'codeComponentPropEdit'; nodeId: string; propPath: string; value: string }` to `SandboxEvent`.
3. In `src/canvas-sandbox/sandbox-code-host.ts`: on a mounted code component wrapper, listen for `dblclick`; if `event.target.closest('[data-prop]')` matches within the component root, enable `contentEditable="plaintext-only"`, focus/select text, and on `blur` or `Enter` (Esc cancels), restore `contentEditable`, emit `{ type: 'codeComponentPropEdit', nodeId, propPath, value: el.textContent ?? '' }` to the parent frame.
4. In `src/canvas/canvas-bridge.ts`: handle `codeComponentPropEdit` with **locale awareness**:
   - Check `isDefaultLocaleAtom` and whether the target instance prop is bound to `{t('key')}`:
     - If bound to `{t('key')}` OR `isDefaultLocale === false` → update `messages/{activeLocale}.json` (creating/reusing the instance prop translation key via `translations.instanceProp` helper) so non-default locale edits NEVER overwrite the default-locale source string in `page.client.tsx`!
     - Otherwise (default locale literal prop or `items[i].field`) → queue an instance prop update mutation via `applyPropPathUpdate`.

- [ ] **Step 4: Run tests & typecheck**

Run: `npx vitest run src/code/generation/code-component-prop-path.test.ts ; npx tsc --noEmit`  
Expected: All PASS, 0 TypeScript errors.

- [ ] **Step 5: Commit**

```powershell
git add src/code/generation/code-component-prop-path.ts src/code/generation/code-component-prop-path.test.ts src/canvas-sandbox/protocol.ts src/canvas-sandbox/sandbox-code-host.ts src/canvas/canvas-bridge.ts src/code/mutation/mutation-queue.ts
git commit -m "feat(canvas): support double-click inline editing of data-prop text inside Code Components"
```

---

### Task 11: Optional Tailwind CSS Canvas Bridge & Agent Skills Upgrade (`revyme-director`, `revyme-code-components`, `revyme-mcp`)

**Files:**
- Create: `src/canvas/canvas-tailwind.ts`
- Modify: `src/canvas/node-ops.ts` (hook `detectTailwindProject` into `refreshCanvasClasses`)
- Modify: `.agents/skills/revyme-director/SKILL.md`
- Modify: `.agents/skills/revyme-director/references/subagent-prompts.md`
- Modify: `.agents/skills/revyme-code-components/SKILL.md`
- Modify: `.agents/skills/revyme-mcp/SKILL.md`
- Test: `src/canvas/canvas-tailwind.test.ts` (create)

**Interfaces:**
- Consumes: `setCanvasClassesCSS` (Task 4), `classes.*` / `cssRules.*` (Task 8), `observe.screenshot({ slices: true })` (Task 3), Hybrid Code Sections (Tasks 9–10).
- Produces:
  - `hasTailwindImport(globalsCSS: string): boolean` and `scopeTailwindCSS(compiledCSS: string): string`
  - Updated agent skills documenting CSS-class workflow, `cssRules.batchSet`, `fragments.insert({ jsx, css })`, Hybrid Code Sections (`@section true`, `data-prop`, slots), and mandatory sliced screenshot critique.

- [ ] **Step 1: Write failing test for Tailwind detection & `@scope` wrapping**

Create `src/canvas/canvas-tailwind.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { hasTailwindImport, scopeTailwindCSS } from './canvas-tailwind';

describe('canvas-tailwind', () => {
  it('detects Tailwind v4 @import and v3 @tailwind directives', () => {
    expect(hasTailwindImport('@import "tailwindcss";')).toBe(true);
    expect(hasTailwindImport('@tailwind utilities;')).toBe(true);
    expect(hasTailwindImport(':root { --bg: #fff; }')).toBe(false);
  });

  it('scopes compiled Tailwind utility CSS under [data-content-root]', () => {
    const scoped = scopeTailwindCSS('.p-6 { padding: 1.5rem; }\n.rounded-xl { border-radius: 0.75rem; }');
    expect(scoped).toContain('@scope ([data-content-root])');
    expect(scoped).toContain('.p-6');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/canvas/canvas-tailwind.test.ts`  
Expected: FAIL (`canvas-tailwind.ts` does not exist).

- [ ] **Step 3: Implement `canvas-tailwind.ts` and update Revyme agent skills**

1. Create `src/canvas/canvas-tailwind.ts`:
   - Export `hasTailwindImport(globalsCSS: string): boolean` matching `/@import\s+["']tailwindcss["']|@tailwind\s+(base|components|utilities)/`.
   - Export `scopeTailwindCSS(compiledCSS: string): string` wrapping compiled utility output in `@scope ([data-content-root]) { ... }` after stripping global `*` / `html` / `body` preflight resets.
2. Update `.agents/skills/revyme-director/SKILL.md`, `.agents/skills/revyme-director/references/subagent-prompts.md`, `.agents/skills/revyme-code-components/SKILL.md`, and `.agents/skills/revyme-mcp/SKILL.md`:
   - Document that `className`, CSS `transition`, `@keyframes`, descendant `:hover` (`.card:hover img`), and scoped CSS rules are natively supported and editable in `StylesTool` (`SelectorBar`).
   - Recommend `cssRules.batchSet` + `fragments.insert({ jsx, css })` for clean 1-shot design-system authoring.
   - Document the decision matrix: **Canvas JSX + CSS classes** for layout/editorial sections, **Design Components** for multi-variant reusable primitives, **Hybrid Code Components** (`@section true`, `@defaultWidth 100%`, `@defaultHeight auto`, `data-prop`, slots, live `next-intl` + `@/cms/*.json`) for rich interactive showcases.
   - Require `observe.screenshot({ slices: true })` (up to 6 1:1 viewport slices) during the Phase 2 Critic pass instead of relying solely on one compressed full-page PNG.

- [ ] **Step 4: Run tests & typecheck**

Run: `npx vitest run src/canvas/canvas-tailwind.test.ts ; npx tsc --noEmit`  
Expected: All PASS, 0 TypeScript errors.

- [ ] **Step 5: Commit**

```powershell
git add src/canvas/canvas-tailwind.ts src/canvas/canvas-tailwind.test.ts .agents/skills/revyme-director/SKILL.md .agents/skills/revyme-director/references/subagent-prompts.md .agents/skills/revyme-code-components/SKILL.md .agents/skills/revyme-mcp/SKILL.md
git commit -m "feat(ai-workflow): add Tailwind scoping helper and upgrade agent skills for CSS classes, Hybrid Code Sections, and sliced critique"
```

---

### Task 12: Final Full Verification & Regression Gate

**Files:**
- Verify only (no feature edits unless fixing regressions discovered by the gate)

- [ ] **Step 1: Run TypeScript full check**

Run: `npx tsc --noEmit`  
Expected: Exit code `0`, 0 errors.

- [ ] **Step 2: Run full Vitest regression suite**

Run: `npx vitest run`  
Expected: All test suites PASS with 0 regressions.

- [ ] **Step 3: Rebuild CLI and full workspace**

Run: `npm run build --workspace=@revyme/cli ; npm run build:all`  
Expected: Both builds exit `0`.

- [ ] **Step 4: Verify live MCP CLI smoke test**

Run:
```powershell
node packages/cli/dist/main.js meta.index --category styles
node packages/cli/dist/main.js meta.tools --names classes.add,cssRules.batchSet,observe.screenshot
```
Expected: All new operations (`classes.*`, `cssRules.*`, `observe.screenshot` with `slices`) appear with valid schemas.

- [ ] **Step 5: Push verified branch (only when requested by user)**

Report full verification summary (test counts, build status, commits created across Waves 1–5) to the user.
