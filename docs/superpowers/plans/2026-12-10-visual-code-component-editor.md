# Visual Code Component Editor (Hybrid Live-React + AST Inspector) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development` (recommended) or `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
> **Parallel Orchestration Note:** This plan is specifically structured as a conflict-free 5-Wave DAG for parallel execution using cheaper/faster worker models (e.g. Flash / Haiku / Mini) supervised by a coordinator. Every task within the same Wave owns a **100% disjoint set of files** and depends ONLY on completed tasks from earlier Waves.

**Goal:** Allow users to double-click any AI- or human-authored Code Component with standard JSX structure and styles (e.g., interactive galleries, filters, tabs, cards, `HeroInteractiveShowcase`), inspect and edit static inline styles, CSS classes/states (`<style>`, `app/globals.css`, `clsx(...)`), CMS bindings, and safe structural order directly on the live canvas — without modifying JS logic and without adding any constraints to AI agents.

**Architecture:** Combine Revyme's two existing engines into a Hybrid Live-React + AST Inspector: (1) live execution in `canvas-sandbox` via `compileCodeComponent(..., { inspectMode: true })` with compile-time ephemeral `data-cc-id` stamping and a `BottomToolbar` `Interact` toggle (`Select` vs `Interact`), paired with (2) `parseJSXToNodes(..., { codeComponentInspect: true })` providing `dynamicStyleKeys` guards, `detectedDynamicClasses`, derived CMS data-flow tracing, and byte-range surgical mutations (`code-component-surgical-gen.ts`, `code-component-reorder-surgical.ts`, `code-component-cms-rebind.ts`) that never run full-file Babel `generate(ast)`.

**Tech Stack:** TypeScript, React 19, Jotai, Babel (`@babel/parser`, `@babel/traverse`, `@babel/types`, `@babel/standalone`), Comlink iframe bridge, Vitest, Playwright.

**Spec:** `docs/VISUAL_CODE_COMPONENT_EDITOR_ARCHITECTURE_UA.md`

---

## Global Constraints

1. **Zero-Constraint Agent Principle:** Do **NOT** modify `.agents/skills/**` or add restrictive rules to `src/code/oracle/**`. The builder adapts to idiomatic React/TSX as written.
2. **Revyme Five Invariants (`AGENTS.md`):**
   - Never touch canvas iframe DOM directly from the parent frame — always go through `src/canvas/node-ops.ts` and `src/canvas/canvas-bridge.ts`.
   - Every new RPC method added to `canvas-bridge.ts` / `node-ops.ts` MUST also be stubbed in `src/canvas-sandbox/stubs/canvas-bridge.ts` and `src/canvas-sandbox/stubs/node-ops.ts`.
   - Never read/write `ProjectFS` directly outside `modifyProjectFile` or `mutation-queue.ts`.
   - Empty string `''` means **delete this style property** everywhere (surgical inline splice, class rules, live patches).
   - Never touch `data/builds/` or untracked root files (`zgoda-batkiv-na-tatu.*`).
3. **Byte-Range Surgical Writes Only (0-Byte Logic Diff Invariant):** Generators for Code Components (`code-component-surgical-gen.ts`, `code-component-reorder-surgical.ts`, `code-component-cms-rebind.ts`) MUST mutate source via exact AST `[start, end]` byte-range string splicing — NEVER call Babel `generate(ast)` on the whole file. Every byte outside the edited tag/expression MUST remain identical.
4. **Dynamic Style Protection:** Any `style={{ ... }}` property whose value is not a static literal (`StringLiteral`, `NumericLiteral`, negative `UnaryExpression`, expressionless `TemplateLiteral`) MUST be classified into `dynamicStyleKeys` and skipped by surgical writers unless `forceDetachDynamic: true` is explicitly passed.
5. **Lazy `data-id` Injection:** Read-only inspection MUST NOT modify source files on disk. Ephemeral IDs (`__cc_<index>`) come from a single shared deterministic AST walker (`assignCodeComponentElementIds`). Real `data-id` attributes are inserted lazily on the single edited element only at commit time.
6. **`Alt+Click` Preservation & Iframe Pointer-Events Model:** In Revyme, `<iframe data-canvas-iframe>` has `pointerEvents: 'none'` (`src/canvas/Canvas.tsx:1416`). In **`Select` mode** (default), the iframe stays `pointerEvents: 'none'` so the parent `CanvasMouseController` owns selection, hover, and `Alt+Click` (agent-chat attach at `CanvasMouseController.ts:1639`) natively via `rectCache`. In **`Interact` mode** (toggled via the `Interact` button in `src/editor/BottomToolbar.tsx`), `Canvas.tsx` flips `iframe.style.pointerEvents = 'auto'` (same pattern as `SvgEditorOverlay.tsx:71` and `CanvasTextEditController.ts:780`) and suppresses `SelectionOverlay` so mouse/hover/click events reach the live React component directly. Leaving Visual Code Component Mode MUST reset `codeComponentInspectContextAtom` to `null` (which automatically restores `iframe.style.pointerEvents = 'none'`).
7. **Single-Owner DOM Rendering & Native `measure.ts` Parity:** When `isVisualCodeComponentModeAtom` is true, `Renderer.ts` (`renderNodes`) MUST NOT render static `CanvasNode` DOM children inside `[data-viewport="desktop"]` (avoiding double-rendering and DOM wipe collisions). Instead, `Renderer.ts` renders ONLY the `[data-viewport="desktop"]` artboard shell + scoped CSS, while `mountCodeComponentInspector` owns the live React DOM and syncs `[data-cc-id]` → `data-id` + `data-node-id` (primary clone = `${ccId}`, `.map()` clones = `${ccId}__${cloneIdx}` + `data-cms-ghost="true"`) and triggers `emitAllMeasures()` (`sandbox/measure.ts`) so `rectCache`, `computedCache`, `findNodeComputedStyle`, `SelectionOverlay`, and parent hit-testing work natively.
8. **No Auto-Healing Writes on File Switch (`active-file-store.ts:597`):** `switchActiveFile` MUST skip `healMissingInstanceDataIds` when `isCodeComponentSource(code)` is true — otherwise opening a Code Component mutates the file immediately and stamps `data-id` onto PascalCase icons/subcomponents.
9. **Windows PowerShell 5.1 & Verification Hygiene:** Separate shell commands with `;` (never `&&`). Add/keep `trace.action` / `trace.fn` calls on significant operations. Every task MUST pass its targeted `npx vitest run <test>` and `npx tsc --noEmit` before committing.

---

## Orchestrator Playbook (For Parallel Coordinator with Cheaper Models)

### Worker Briefing Template (Copy/Paste per Task)
When dispatching a cheaper model worker for `Task N`, include ONLY:
1. The **Global Constraints** section above.
2. The exact **Task N** block below (Files, Interfaces, Steps 1–5).
3. This execution rule: *"Stay strictly inside the Files listed in Task N. Do not refactor unrelated code. Follow TDD: write the failing test first, run it to confirm failure, implement minimal passing code, run targeted vitest + `npx tsc --noEmit`, then report files changed and test output."*

### Escalation Policy
- If a cheaper worker fails `npx tsc --noEmit` or its targeted Vitest twice on the same assertion, inspect the exact error and either pass a 3-line targeted hint or re-dispatch that single task to a stronger model. Do **not** unlock the next Wave until the current Wave's Merge Gate passes cleanly.

### Wave Execution DAG (Zero File Overlap Within Every Wave)

| Wave | Parallel Tracks | Owned Files (Strictly Disjoint) | Wave Merge Gate |
|---|---|---|---|
| **Wave 1** | **T1** Deterministic Element IDs<br>**T2** Visual Editability Classifier | T1: `src/code/components/code-component-element-ids.{ts,test.ts}`<br>T2: `src/code/components/visual-editability.{ts,test.ts}` | `npx vitest run src/code/components/code-component-element-ids.test.ts src/code/components/visual-editability.test.ts; npx tsc --noEmit` |
| **Wave 2** | **T3** Inspect Context Store<br>**T4** Surgical Style, Lazy `data-id` & `<style>` Fallback Gen<br>**T5** Parser Inspect Mode + Derived CMS Trace<br>**T6** Scope Safety & Surgical Reorder/Move<br>**T7** Surgical CMS Field Rebind<br>**T8** Runtime Babel Inspect Plugin | T3: `src/code/stores/code-component-inspect-store.{ts,test.ts}`<br>T4: `src/code/generation/code-component-surgical-gen.{ts,test.ts}`, `src/code/generation/class-style-gen.ts`<br>T5: `src/code/parsing/{parser.ts,project-parser.ts,parser-code-component-inspect.test.ts}`<br>T6: `src/code/generation/{code-component-structural-safety,code-component-reorder-surgical}.{ts,test.ts}`<br>T7: `src/code/generation/code-component-cms-rebind.{ts,test.ts}`<br>T8: `src/canvas/{code-component-runtime.ts,code-component-runtime-inspect.test.ts}` | Run all 6 new test files + `class-style-gen.test.ts` + `parser.test.ts` + `parser-classname.test.ts` + `npx tsc --noEmit` |
| **Wave 3** | **T9** Sandbox Inspector Host, `Renderer`/`CanvasRenderer` Shell Mode & Bridge RPC<br>**T10** `active-file-store`, Store, Viewport, Navigation & Mutation Queue Wiring | T9: `src/canvas-sandbox/{protocol.ts,sandbox-api.ts,sandbox-code-host.ts,sandbox-code-host.inspect.test.ts,bridge-sandbox.ts,bridge-host.ts,stubs/canvas-bridge.ts,stubs/node-ops.ts}`, `src/canvas/{canvas-bridge.ts,node-ops.ts,CanvasRenderer.ts,Renderer.ts}`<br>T10: `src/code/project/active-file-store.ts`, `src/code/stores/{store.ts,viewport-store.ts}`, `src/canvas/component-navigation.ts`, `src/code/mutation/mutation-queue.ts` (+ targeted tests) | Run T9 & T10 tests + `viewport-store-icon-set.test.ts` + `npx tsc --noEmit` |
| **Wave 4** | **T11** Canvas Inspector Host, `CanvasMouseController` Entry/Guards, Iframe `Interact` Pointer-Events & Clone Outlines<br>**T12** ControlProvider, ControlLabel Dynamic Guard & SelectorBar Dynamic Pills<br>**T13** BottomToolbar `Interact` Toggle & ComponentBreadcrumb Bar<br>**T14** LayersPanel Badges & Drop Guard | T11: `src/canvas/{CodeComponentHost.tsx,Canvas.tsx,mouse/CanvasMouseController.ts,selection/SelectionOverlay.tsx}` (+ test)<br>T12: `src/editor/controls/{ControlProvider.tsx,ControlLabel.tsx,ControlLabel.test.tsx}`, `src/editor/tools/StylesTool/{SelectorBar.tsx,SelectorBar.test.tsx}`<br>T13: `src/editor/BottomToolbar.tsx`, `src/canvas/ui/ComponentBreadcrumb.tsx` (+ tests)<br>T14: `src/editor/{LayersPanel.tsx,LayersPanel.test.ts}` | Run all UI & canvas tests for T11–T14 + `npx tsc --noEmit` |
| **Wave 5** | **T15** End-to-End Integration, Regression Suite & Build Gate | T15: `src/code/components/visual-code-component-e2e.test.ts` (create), full verification | `npx tsc --noEmit; npx vitest run; npm --workspace=@revyme/cli run build; npm run build:all` |

---

## Wave 1 — Foundation Leaf Modules (2 Parallel Tracks)

### Task 1: Shared Deterministic AST Element ID Mapper

**Files:**
- Create: `src/code/components/code-component-element-ids.ts`
- Test: `src/code/components/code-component-element-ids.test.ts`

**Interfaces:**
- Consumes: `parseJSX`, `traverse` from `@/code/parsing/ast-utils`; `jsxTagName` from `@/code/oracle/checks/shared`.
- Produces:
  ```ts
  export const CC_EPHEMERAL_PREFIX = '__cc_';
  export function isEphemeralCodeComponentId(id: string): boolean;
  export function isInspectableCodeJsxTag(tagName: string): boolean;
  export interface IndexedCodeElement {
    id: string;              // existing static data-id OR "__cc_<index>"
    ephemeralId: string;     // always "__cc_<index>"
    hasExplicitDataId: boolean;
    tagName: string;
    index: number;           // 0-based deterministic pre-order index
    node: t.JSXElement;
    sourceRange: {
      elStart: number;
      elEnd: number;
      openStart: number;
      openEnd: number;
      tagNameEnd: number;
    };
  }
  export function assignCodeComponentElementIds(ast: t.File): IndexedCodeElement[];
  export function findIndexedCodeElement(ast: t.File, idOrEphemeral: string): IndexedCodeElement | null;
  ```

- [ ] **Step 1: Write the failing test**

Create `src/code/components/code-component-element-ids.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { parseJSX } from '@/code/parsing/ast-utils';
import {
  assignCodeComponentElementIds,
  findIndexedCodeElement,
  isEphemeralCodeComponentId,
  isInspectableCodeJsxTag,
} from './code-component-element-ids';

describe('code-component-element-ids', () => {
  it('assigns deterministic pre-order IDs while skipping style/Fragment/AnimatePresence', () => {
    const code = `
      export default function Gallery({ items }: any) {
        return (
          <section data-id="gal-root">
            <style>{\`.card { padding: 12px; }\`}</style>
            <AnimatePresence>
              <div className="filters">
                <button>All</button>
              </div>
              {items.map((item: any) => (
                <motion.article key={item.id} className="card">
                  <h3>{item.title}</h3>
                </motion.article>
              ))}
            </AnimatePresence>
          </section>
        );
      }
    `;
    const ast = parseJSX(code)!;
    const list = assignCodeComponentElementIds(ast);

    expect(list.map((e) => [e.index, e.tagName, e.id, e.hasExplicitDataId])).toEqual([
      [0, 'section', 'gal-root', true],
      [1, 'div', '__cc_1', false],
      [2, 'button', '__cc_2', false],
      [3, 'motion.article', '__cc_3', false],
      [4, 'h3', '__cc_4', false],
    ]);

    expect(isEphemeralCodeComponentId('__cc_1')).toBe(true);
    expect(isEphemeralCodeComponentId('gal-root')).toBe(false);
    expect(isInspectableCodeJsxTag('style')).toBe(false);
    expect(isInspectableCodeJsxTag('AnimatePresence')).toBe(false);
    expect(isInspectableCodeJsxTag('motion.div')).toBe(true);
    expect(isInspectableCodeJsxTag('div')).toBe(true);
  });

  it('finds elements by either explicit data-id or ephemeral __cc_N and captures byte offsets', () => {
    const code = `export default function A(){ return <div data-id="box"><span>Hi</span></div>; }`;
    const ast = parseJSX(code)!;
    const box = findIndexedCodeElement(ast, 'box')!;
    const span = findIndexedCodeElement(ast, '__cc_1')!;
    expect(box.tagName).toBe('div');
    expect(span.tagName).toBe('span');
    expect(code.slice(span.sourceRange.openStart, span.sourceRange.openEnd)).toBe('<span>');
    expect(code.slice(span.sourceRange.elStart, span.sourceRange.elEnd)).toBe('<span>Hi</span>');
    expect(code.slice(span.sourceRange.openStart, span.sourceRange.tagNameEnd)).toBe('<span');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/code/components/code-component-element-ids.test.ts`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `src/code/components/code-component-element-ids.ts`**

Rules to implement cleanly:
- `SKIP_TAGS = new Set(['style', 'script', 'Fragment', 'React.Fragment', 'AnimatePresence', 'LayoutGroup', 'MotionConfig', 'Suspense', 'StrictMode'])`.
- `isInspectableCodeJsxTag(tagName)`: returns `false` if `SKIP_TAGS.has(tagName)`; returns `true` for lowercase HTML/SVG tags (`^[a-z]`), `motion.*` tags, and custom PascalCase tags ONLY if not in `SKIP_TAGS`? Wait: keep it exact:
  - HTML/SVG tags (`^[a-z]`) and `motion.*` tags → `true` (excluding `style`, `script`, `defs`, `linearGradient`, `radialGradient`, `stop`, `clipPath`, `mask`, `filter`, `fe*`).
  - PascalCase component tags (e.g. `Link`, `Image`, custom subcomponents) → `false` for `SKIP_TAGS`, `true` ONLY for known DOM-forwarding tags (`Link`, `Image`, `MotionLink`) so we don't stamp `data-cc-id` onto arbitrary React subcomponents that ignore unknown props.
- Walk AST via `traverse(ast, { JSXElement(path) { ... } })` (pre-order). Read static `data-id` (`JSXAttribute` with `StringLiteral` value). Increment counter `index` for every inspectable tag, record `id = staticDataId || `${CC_EPHEMERAL_PREFIX}${index}``, `ephemeralId = `${CC_EPHEMERAL_PREFIX}${index}``, and `sourceRange` from `node.start`, `node.end`, `openingElement.start`, `openingElement.end`, `openingElement.name.end`.
- `findIndexedCodeElement(ast, idOrEphemeral)` matches `e.id === idOrEphemeral || e.ephemeralId === idOrEphemeral`.

- [ ] **Step 4: Run test & typecheck**

Run: `npx vitest run src/code/components/code-component-element-ids.test.ts; npx tsc --noEmit`
Expected: PASS, 0 TS errors.

- [ ] **Step 5: Commit**

```powershell
git add src/code/components/code-component-element-ids.ts src/code/components/code-component-element-ids.test.ts; git commit -m "feat(code-components): add deterministic AST element ID mapper"
```

---

### Task 2: Code Component Visual Editability Classifier (`Level 0 / 1 / 2`)

**Files:**
- Create: `src/code/components/visual-editability.ts`
- Test: `src/code/components/visual-editability.test.ts`

**Interfaces:**
- Consumes: `parseJSX`, `traverse` from `@/code/parsing/ast-utils`; `jsxTagName` from `@/code/oracle/checks/shared`; `trace` from `@/shared/debug-trace`.
- Produces:
  ```ts
  export type VisualEditabilityLevel = 0 | 1 | 2;

  export interface CodeComponentVisualReport {
    level: VisualEditabilityLevel;
    reason: string;
    editableElementCount: number;
    hasCssClasses: boolean;
    hasCmsBindings: boolean;
    supportsStructuralReorder: boolean;
  }

  export function analyzeCodeComponentVisualMode(code: string): CodeComponentVisualReport;
  ```

- [ ] **Step 1: Write the failing test**

Create `src/code/components/visual-editability.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { analyzeCodeComponentVisualMode } from './visual-editability';

describe('analyzeCodeComponentVisualMode', () => {
  it('returns Level 0 for CDN URLs and syntax errors', () => {
    expect(analyzeCodeComponentVisualMode('https://cdn.example.com/comp.mjs').level).toBe(0);
    expect(analyzeCodeComponentVisualMode('export default function Broken( { return <div').level).toBe(0);
  });

  it('returns Level 0 for WebGL / Three.js / canvas-only components', () => {
    const webgl = `
      import * as THREE from 'three';
      export default function ShaderBg() {
        return <canvas style={{ width: '100%', height: '100%' }} />;
      }
    `;
    const r = analyzeCodeComponentVisualMode(webgl);
    expect(r.level).toBe(0);
    expect(r.reason).toMatch(/webgl|canvas|three/i);
  });

  it('returns Level 0 for imperative innerHTML / createElement-only components', () => {
    const imp = `
      export default function Raw() {
        return <div dangerouslySetInnerHTML={{ __html: '<p>x</p>' }} />;
      }
    `;
    expect(analyzeCodeComponentVisualMode(imp).level).toBe(0);
  });

  it('returns Level 1 when JSX exists but has no multi-child static container for safe reorder', () => {
    const singleChain = `
      export default function Badge({ open }: { open?: boolean }) {
        if (!open) return <div style={{ padding: '8px' }}>Closed</div>;
        return <div className="badge-wrap" style={{ padding: '12px' }}><span>Open</span></div>;
      }
    `;
    const r = analyzeCodeComponentVisualMode(singleChain);
    expect(r.level).toBe(1);
    expect(r.supportsStructuralReorder).toBe(false);
    expect(r.hasCssClasses).toBe(true);
  });

  it('returns Level 2 for an interactive CMS gallery with filters and cards', () => {
    const gallery = `
      import React, { useState, useMemo } from 'react';
      import works from '@/cms/works.json';
      export default function InteractiveGallery() {
        const [cat, setCat] = useState('all');
        const filtered = useMemo(() => cat === 'all' ? works : works.filter((w: any) => w.category === cat), [cat]);
        return (
          <section className="gal-section" style={{ padding: '64px 24px' }}>
            <div className="gal-filters" style={{ display: 'flex', gap: '8px' }}>
              <button onClick={() => setCat('all')}>All</button>
              <button onClick={() => setCat('web')}>Web</button>
            </div>
            <div className="gal-grid" style={{ display: 'grid', gap: '24px' }}>
              {filtered.map((item: any) => (
                <article key={item.id} className="gal-card" style={{ borderRadius: '16px' }}>
                  <img src={item.image} alt={item.title} />
                  <h3>{item.title}</h3>
                </article>
              ))}
            </div>
          </section>
        );
      }
    `;
    const r = analyzeCodeComponentVisualMode(gallery);
    expect(r.level).toBe(2);
    expect(r.hasCssClasses).toBe(true);
    expect(r.hasCmsBindings).toBe(true);
    expect(r.supportsStructuralReorder).toBe(true);
    expect(r.editableElementCount).toBeGreaterThanOrEqual(6);
  });

  it('classifies real workspace HeroInteractiveShowcase.tsx as Level 2', () => {
    const filePath = path.resolve(process.cwd(), 'components/HeroInteractiveShowcase.tsx');
    if (!fs.existsSync(filePath)) return;
    const code = fs.readFileSync(filePath, 'utf8');
    const r = analyzeCodeComponentVisualMode(code);
    expect(r.level).toBe(2);
    expect(r.editableElementCount).toBeGreaterThan(10);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/code/components/visual-editability.test.ts`
Expected: FAIL with module not found.

- [ ] **Step 3: Implement `src/code/components/visual-editability.ts`**

Exact classification rules:
1. Trim check + CDN URL check (`/^https?:\/\//.test(code.trim())`) → Level 0 (`'cdn-component'`).
2. `parseJSX(code)` → if null/throws, Level 0 (`'syntax-error'`).
3. Scan imports:
   - `hasWebGLImport`: imports `'three'`, `'@splinetool/runtime'`, `'@react-three/fiber'`, `'ogl'`.
   - `hasCmsBindings`: any import matching `/^@\/cms\/.+\.json$/`.
4. Traverse JSX elements across the file:
   - Count standard editable HTML/`motion.*` elements (excluding `<style>`, `<script>`, `<canvas>`, `<Fragment>`, `<AnimatePresence>`, `<LayoutGroup>`, `<MotionConfig>`).
   - Count `<canvas>` elements.
   - Track `hasCssClasses`: any `<style>` tag OR any `className` attribute.
   - Track `hasOnlyDangerousHtml`: true if every editable element carries `dangerouslySetInnerHTML` and there are `< 2` other editable elements.
   - Track `hasMultiChildStaticContainer`: any `JSXElement` that has `>= 2` direct child `JSXElement`s (excluding `<style>`/`<script>`).
   - Track `mainReturnCount`: count `ReturnStatement`s with JSX in the main component function (default export or function wrapped in `withResponsiveProps(...)`).
5. Decision:
   - If `editableElementCount === 0` → Level 0 (`hasWebGLImport || canvasCount > 0 ? 'canvas-or-webgl-only' : 'no-editable-jsx'`).
   - If `hasWebGLImport && editableElementCount <= 2` → Level 0 (`'webgl-wrapper-only'`).
   - If `hasOnlyDangerousHtml` → Level 0 (`'imperative-inner-html'`).
   - If `editableElementCount >= 2 && hasMultiChildStaticContainer && mainReturnCount <= 1` → Level 2 (`supportsStructuralReorder: true`).
   - Otherwise → Level 1 (`supportsStructuralReorder: false`, reason `'dynamic-or-single-branch-layout'`).
6. Emit `trace.fn('visual-editability:analyze', { level, editableElementCount, hasCssClasses, hasCmsBindings })`.

- [ ] **Step 4: Run test & typecheck**

Run: `npx vitest run src/code/components/visual-editability.test.ts; npx tsc --noEmit`
Expected: PASS, 0 TS errors.

- [ ] **Step 5: Commit**

```powershell
git add src/code/components/visual-editability.ts src/code/components/visual-editability.test.ts; git commit -m "feat(code-components): add 3-level visual editability classifier"
```

---

## Wave 2 — Core Stores, Parser, Surgical Generators & Runtime Plugin (6 Parallel Tracks)

> **Prerequisite:** Wave 1 Merge Gate passed (`T1` and `T2` committed). All 6 tasks below touch strictly disjoint files and run in parallel.

### Task 3: Code Component Inspect Context Store

**Files:**
- Create: `src/code/stores/code-component-inspect-store.ts`
- Test: `src/code/stores/code-component-inspect-store.test.ts`

**Interfaces:**
- Consumes: `CodeComponentVisualReport` from `@/code/components/visual-editability`; `activeFilePathAtom` from `@/code/project/active-file-store`.
- Produces:
  ```ts
  export type CodeComponentInteractionMode = 'select' | 'interact';

  export interface CodeComponentInspectContext {
    filePath: string;
    editability: CodeComponentVisualReport;
    previewProps: Record<string, any>;
    artboardWidth: number;
    artboardHeight: number | 'auto';
    interactionMode: CodeComponentInteractionMode;
    activeCloneIndex: number;
    /** Incremented by "Reset state" button to remount live React state cleanly */
    remountNonce: number;
    /** Optional propName -> cmsSlug map inferred from the clicked page instance */
    propCmsMap?: Record<string, string>;
  }

  export const codeComponentInspectContextAtom: PrimitiveAtom<CodeComponentInspectContext | null>;
  export const isVisualCodeComponentModeAtom: Atom<boolean>;
  export const codeComponentInteractionModeAtom: WritableAtom<CodeComponentInteractionMode, [CodeComponentInteractionMode], void>;
  export const codeComponentLinkedCloneRectsAtom: PrimitiveAtom<Map<string, DOMRect[]>>;
  ```

- [ ] **Step 1: Write the failing test**

Create `src/code/stores/code-component-inspect-store.test.ts`:

```ts
import { describe, it, expect, beforeEach } from 'vitest';
import { createStore } from 'jotai';
import { activeFilePathAtom } from '@/code/project/active-file-store';
import {
  codeComponentInspectContextAtom,
  isVisualCodeComponentModeAtom,
  codeComponentInteractionModeAtom,
  codeComponentLinkedCloneRectsAtom,
} from './code-component-inspect-store';

describe('code-component-inspect-store', () => {
  let store: ReturnType<typeof createStore>;

  beforeEach(() => {
    store = createStore();
  });

  it('reports visual mode active only when activeFilePath matches inspect context', () => {
    expect(store.get(isVisualCodeComponentModeAtom)).toBe(false);
    store.set(activeFilePathAtom, 'components/Gallery.tsx');
    store.set(codeComponentInspectContextAtom, {
      filePath: 'components/Gallery.tsx',
      editability: { level: 2, reason: 'ok', editableElementCount: 5, hasCssClasses: true, hasCmsBindings: true, supportsStructuralReorder: true },
      previewProps: { title: 'Works' },
      artboardWidth: 1200,
      artboardHeight: 'auto',
      interactionMode: 'select',
      activeCloneIndex: 0,
      remountNonce: 0,
    });
    expect(store.get(isVisualCodeComponentModeAtom)).toBe(true);

    store.set(activeFilePathAtom, 'app/page.client.tsx');
    expect(store.get(isVisualCodeComponentModeAtom)).toBe(false);
  });

  it('toggles interactionMode safely and defaults to select when inactive', () => {
    expect(store.get(codeComponentInteractionModeAtom)).toBe('select');
    store.set(codeComponentInspectContextAtom, {
      filePath: 'components/Gallery.tsx',
      editability: { level: 2, reason: 'ok', editableElementCount: 3, hasCssClasses: false, hasCmsBindings: false, supportsStructuralReorder: true },
      previewProps: {},
      artboardWidth: 1200,
      artboardHeight: 'auto',
      interactionMode: 'select',
      activeCloneIndex: 0,
      remountNonce: 0,
    });
    store.set(codeComponentInteractionModeAtom, 'interact');
    expect(store.get(codeComponentInteractionModeAtom)).toBe('interact');
    expect(store.get(codeComponentInspectContextAtom)?.interactionMode).toBe('interact');
    expect(store.get(codeComponentLinkedCloneRectsAtom).size).toBe(0);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/code/stores/code-component-inspect-store.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/code/stores/code-component-inspect-store.ts`**

Implement the 4 atoms cleanly using Jotai `atom`, plus `trace.action` on `codeComponentInteractionModeAtom` writes.

- [ ] **Step 4: Run test & typecheck**

Run: `npx vitest run src/code/stores/code-component-inspect-store.test.ts; npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add src/code/stores/code-component-inspect-store.ts src/code/stores/code-component-inspect-store.test.ts; git commit -m "feat(stores): add code-component visual inspect context store"
```

---

### Task 4: Surgical Style, Lazy `data-id` Generator & Root `<style>` Fallback (Byte-Range Splice)

**Files:**
- Create: `src/code/generation/code-component-surgical-gen.ts`
- Modify: `src/code/generation/class-style-gen.ts:276-291` (`createPageStyleBlockInCode` AST fallback when root has no `data-id` and no inline `style={{}}`)
- Test: `src/code/generation/code-component-surgical-gen.test.ts`

**Interfaces:**
- Consumes: `parseJSX` from `@/code/parsing/ast-utils`; `findIndexedCodeElement`, `isEphemeralCodeComponentId` from `@/code/components/code-component-element-ids`; `generateNodeId` from `@/shared/id-utils`; `trace` from `@/shared/debug-trace`.
- Produces:
  ```ts
  export interface SurgicalStyleOptions {
    forceDetachDynamic?: boolean;
  }

  export interface SurgicalMutationResult {
    code: string;
    /** Stable data-id after lazy injection (equals input nodeId if already explicit) */
    resolvedNodeId: string;
    /** True if an ephemeral __cc_N id was promoted to a real data-id */
    mintedDataId: boolean;
    /** Keys skipped because their existing AST value was a dynamic expression */
    skippedDynamicKeys: string[];
  }

  export function ensureNodeDataIdSurgical(
    code: string,
    nodeId: string,
  ): { code: string; resolvedNodeId: string; mintedDataId: boolean };

  export function updateCodeComponentStyleSurgical(
    code: string,
    nodeId: string,
    styleChanges: Record<string, string>,
    options?: SurgicalStyleOptions,
  ): SurgicalMutationResult;
  ```

- [ ] **Step 1: Write the failing test**

Create `src/code/generation/code-component-surgical-gen.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import {
  ensureNodeDataIdSurgical,
  updateCodeComponentStyleSurgical,
} from './code-component-surgical-gen';

const SAMPLE = `'use client';
import React, { useState } from 'react';

// Important header comment — must survive byte-for-byte!
export default function Gallery({ style }: { style?: React.CSSProperties }) {
  const [active, setActive] = useState(false);
  const cardStyle = { boxShadow: '0 4px 12px rgba(0,0,0,0.1)' };

  return (
    <section
      data-id="gal-root"
      style={{
        padding: '24px',
        backgroundColor: active ? '#000' : '#fff',
        ...style,
      }}
    >
      <div className="bar">
        <button style={cardStyle}>Filter</button>
      </div>
    </section>
  );
}
`;

describe('code-component-surgical-gen', () => {
  it('updates static inline styles, inserts new keys before ...spread, deletes empty-string keys, and skips dynamic keys', () => {
    const res = updateCodeComponentStyleSurgical(SAMPLE, 'gal-root', {
      padding: '48px',
      borderRadius: '16px',
      backgroundColor: '#ff0000', // dynamic ternary -> MUST be skipped!
    });

    expect(res.resolvedNodeId).toBe('gal-root');
    expect(res.mintedDataId).toBe(false);
    expect(res.skippedDynamicKeys).toEqual(['backgroundColor']);
    expect(res.code).toContain("padding: '48px'");
    expect(res.code).toContain("borderRadius: '16px'");
    expect(res.code).toContain("backgroundColor: active ? '#000' : '#fff'");
    // New key inserted BEFORE ...style spread
    expect(res.code.indexOf("borderRadius: '16px'")).toBeLessThan(res.code.indexOf('...style'));
    // Header & hooks untouched byte-for-byte
    const beforeReturnOrig = SAMPLE.slice(0, SAMPLE.indexOf('return ('));
    const beforeReturnNext = res.code.slice(0, res.code.indexOf('return ('));
    expect(beforeReturnNext).toBe(beforeReturnOrig);

    // Empty string removes static key
    const cleared = updateCodeComponentStyleSurgical(res.code, 'gal-root', { padding: '' });
    expect(cleared.code).not.toContain("padding: '48px'");
    expect(cleared.code).toContain("backgroundColor: active ? '#000' : '#fff'");
  });

  it('lazily injects data-id when editing an element with ephemeral __cc_N and adds style={{}} if missing', () => {
    const res = updateCodeComponentStyleSurgical(SAMPLE, '__cc_1', { gap: '12px' });
    expect(res.mintedDataId).toBe(true);
    expect(res.resolvedNodeId).not.toMatch(/^__cc_/);
    expect(res.code).toContain(`data-id="${res.resolvedNodeId}"`);
    expect(res.code).toContain("style={{ gap: '12px' }}");
    // Only the edited tag got data-id; button still has none
    expect((res.code.match(/data-id="/g) || []).length).toBe(2);
  });

  it('safely wraps style={cardStyle} into style={{ ...cardStyle, key: val }} on edit', () => {
    const res = updateCodeComponentStyleSurgical(SAMPLE, '__cc_2', { padding: '10px 16px' });
    expect(res.mintedDataId).toBe(true);
    expect(res.code).toContain("style={{ ...cardStyle, padding: '10px 16px' }}");
  });

  it('ensureNodeDataIdSurgical is idempotent for explicit data-id', () => {
    const r = ensureNodeDataIdSurgical(SAMPLE, 'gal-root');
    expect(r.code).toBe(SAMPLE);
    expect(r.mintedDataId).toBe(false);
  });

  it('updatePageStyleClassRuleInCode inserts <style> inside root tag even when root has no data-id or inline style', async () => {
    const { updatePageStyleClassRuleInCode } = await import('./class-style-gen');
    const bare = `export default function Bare() {\n  return (\n    <section className="gal-root">\n      <div className="card">Hi</div>\n    </section>\n  );\n}\n`;
    const next = updatePageStyleClassRuleInCode(bare, '.card', { padding: '20px' });
    expect(next).toContain('<style>{`');
    expect(next).toContain('.card {');
    expect(next).toContain('padding: 20px;');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/code/generation/code-component-surgical-gen.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/code/generation/code-component-surgical-gen.ts`**

Implementation guidelines (strictly byte-range splice — NO Babel `generate(ast)`):
- Helper `isStaticStyleAstValue(node: t.Node): boolean`: returns `true` for `StringLiteral`, `NumericLiteral`, negative `UnaryExpression` over `NumericLiteral`, or `TemplateLiteral` with `expressions.length === 0`.
- Helper `formatStyleKey(key: string)`: quotes keys containing `-` (e.g. `'--accent'`), leaves valid identifiers bare.
- Helper `formatStyleValue(val: string)`: uses double quotes if `val.includes("'")`, else single quotes (escaping embedded backslashes/quotes safely).
- In `updateCodeComponentStyleSurgical`:
  1. First call `ensureNodeDataIdSurgical(code, nodeId)` if `isEphemeralCodeComponentId(nodeId)` (or apply both splices in descending offset order on a single AST parse!). Re-parsing once after `ensureNodeDataIdSurgical` is also fine and cleaner since `openingElement` offsets stay 100% accurate.
  2. Find the `style` `JSXAttribute` on `el.openingElement.attributes`.
  3. **Case A (no `style` attr):** filter out `value === ''`, build ` style={{ ... }}`, splice right before `/>` or `>` of `openingElement` (at `opening.selfClosing ? opening.end - 2 : opening.end - 1`).
  4. **Case B (`style={expr}` where `expr` is NOT `ObjectExpression`):** filter out `value === ''`; if non-empty, replace `[expr.start, expr.end]` with `{ ...${code.slice(expr.start, expr.end)}, ${entries} }`.
  5. **Case C (`style={{ ... }}` `ObjectExpression`):** collect byte edits (`{ start, end, text }`) on the existing `ObjectProperty` nodes:
     - Existing property with non-static value and `!options?.forceDetachDynamic`: push key to `skippedDynamicKeys` and skip.
     - Existing property with `value === ''`: remove property + trailing comma/whitespace (or leading comma if last property).
     - Existing property with non-empty value: replace `[prop.value.start, prop.value.end]` with `formatStyleValue(value)`.
     - New keys (not present in `expr.properties` and `value !== ''`): insert right before first `SpreadElement` (`spread.start`) with trailing `, `, or right before closing `}` (`expr.end - 1`) with leading `, ` if `expr.properties.length > 0` and no trailing comma exists before `}`.
  6. Sort edits descending by `start` and apply sequentially to `code`.
- **Also update `createPageStyleBlockInCode` in `src/code/generation/class-style-gen.ts:276-291`:** if neither `data-id="` nor `}}>\n` is found after `return`, parse AST via `parseJSX(code)` and use `findIndexedCodeElement(ast, '__cc_0')?.sourceRange.openEnd` (when the root element is not self-closing) to splice `\n  <style>{\`\n${css}\`}</style>` right after the root opening tag.

- [ ] **Step 4: Run test & typecheck**

Run: `npx vitest run src/code/generation/code-component-surgical-gen.test.ts src/code/generation/class-style-gen.test.ts; npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add src/code/generation/code-component-surgical-gen.ts src/code/generation/code-component-surgical-gen.test.ts src/code/generation/class-style-gen.ts; git commit -m "feat(generation): add surgical byte-range style, lazy data-id, and root <style> fallback for code components"
```

---

### Task 5: Parser Code Component Inspect Mode, Dynamic Styles/Classes & Derived CMS Data-Flow Trace

**Files:**
- Modify: `src/code/parsing/parser.ts:137-260,1335-1370,1845-1955,2685-2770,2930-2980,4870-4965`
- Modify: `src/code/parsing/project-parser.ts:115-150`
- Test: `src/code/parsing/parser-code-component-inspect.test.ts` (create)

**Interfaces:**
- Consumes: `assignCodeComponentElementIds` from `@/code/components/code-component-element-ids`.
- Produces:
  - Extended `CanvasNode` fields:
    ```ts
    dynamicStyleKeys?: Record<string, string>;
    hasDynamicStyleObject?: boolean;
    dynamicStyleObjectExpr?: string;
    detectedDynamicClasses?: string[];
    ephemeralAstId?: string;
    sourceRange?: { elStart: number; elEnd: number; openStart: number; openEnd: number; tagNameEnd: number };
    codeEditCaps?: {
      canEditStaticStyles: boolean;
      canEditClasses: 'full' | 'rules-only' | 'none';
      canReorderInParent: boolean;
      structuralContext: 'static' | 'map-root' | 'map-descendant' | 'conditional' | 'helper-component';
    };
    ```
  - New options param on `parseJSXToNodes(code, propOverrides?, options?: ParseJSXOptions)` and `parseProjectFile(..., options?: ParseJSXOptions)`:
    ```ts
    export interface ParseJSXOptions {
      codeComponentInspect?: boolean;
      propCmsMap?: Record<string, string>;
    }
    ```

- [ ] **Step 1: Write the failing test**

Create `src/code/parsing/parser-code-component-inspect.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { parseJSXToNodes } from './parser';

describe('parseJSXToNodes codeComponentInspect mode', () => {
  it('separates static styles from dynamicStyleKeys and detects style={varRef}', () => {
    const code = `
      export default function Hero({ active }: { active?: boolean }) {
        const btnStyle = { opacity: 0.9 };
        return (
          <section
            data-id="hero"
            style={{
              padding: '40px',
              backgroundColor: active ? '#111' : '#fff',
              background: \`linear-gradient(\${active ? '#000' : '#222'}, #333)\`,
            }}
          >
            <button style={btnStyle}>Go</button>
          </section>
        );
      }
    `;
    const nodes = parseJSXToNodes(code, undefined, { codeComponentInspect: true });
    const hero = nodes.get('hero')!;
    expect(hero.styles.padding).toBe('40px');
    expect(hero.styles.backgroundColor).toBeUndefined();
    expect(hero.dynamicStyleKeys).toEqual({
      backgroundColor: "active ? '#111' : '#fff'",
      background: "`linear-gradient(${active ? '#000' : '#222'}, #333)`",
    });

    const btn = nodes.get('__cc_1')!;
    expect(btn).toBeDefined();
    expect(btn.ephemeralAstId).toBe('__cc_1');
    expect(btn.hasDynamicStyleObject).toBe(true);
    expect(btn.dynamicStyleObjectExpr).toBe('btnStyle');
  });

  it('extracts static class names from clsx(...) and ternaries into detectedDynamicClasses', () => {
    const code = `
      import clsx from 'clsx';
      export default function Tabs({ active }: { active: string }) {
        return (
          <div data-id="tabs">
            <button className={clsx('tab-btn', active === 'web' && 'is-active', \`tab-\${active}\`)}>Web</button>
          </div>
        );
      }
    `;
    const nodes = parseJSXToNodes(code, undefined, { codeComponentInspect: true });
    const btn = nodes.get('__cc_1')!;
    expect(btn.classNameExpression).toContain('clsx');
    expect(btn.detectedDynamicClasses).toEqual(['tab-btn', 'is-active']);
    expect(btn.codeEditCaps?.canEditClasses).toBe('rules-only');
  });

  it('traces derived CMS variables through useMemo/filter without false-positiving category arrays', () => {
    const code = `
      import React, { useState, useMemo } from 'react';
      import works from '@/cms/works.json';
      export default function Gallery() {
        const [cat, setCat] = useState('all');
        const categories = Array.from(new Set(works.map((w: any) => w.category)));
        const filteredWorks = useMemo(
          () => (cat === 'all' ? works : works.filter((w: any) => w.category === cat)),
          [cat]
        );
        return (
          <section data-id="gal">
            <div data-id="filters">
              {categories.map((c: string) => <button key={c}>{c}</button>)}
            </div>
            <div data-id="grid">
              {filteredWorks.map((item: any) => (
                <article key={item.id} data-id="card">
                  <h3 data-id="card-title">{item.title}</h3>
                </article>
              ))}
            </div>
          </section>
        );
      }
    `;
    const nodes = parseJSXToNodes(code, undefined, { codeComponentInspect: true });
    expect(nodes.get('filters')?.collectionList).toBeUndefined();
    expect(nodes.get('grid')?.collectionList?.source).toBe('works');
    expect(nodes.get('grid')?.collectionList?.itemVar).toBe('item');
    expect(nodes.get('card')?.isCollectionTemplate).toBe(true);
    expect(nodes.get('card-title')?.binding).toBe('title');
  });

  it('supports propCmsMap for prop-driven CMS components', () => {
    const code = `
      export default function List({ items }: { items: any[] }) {
        return (
          <div data-id="list">
            {items.map((row: any) => <p key={row.id} data-id="row-title">{row.title}</p>)}
          </div>
        );
      }
    `;
    const nodes = parseJSXToNodes(code, undefined, {
      codeComponentInspect: true,
      propCmsMap: { items: 'posts' },
    });
    expect(nodes.get('list')?.collectionList?.source).toBe('posts');
    expect(nodes.get('row-title')?.binding).toBe('title');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/code/parsing/parser-code-component-inspect.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement parser changes in `src/code/parsing/parser.ts` and `src/code/parsing/project-parser.ts`**

Exact targeted changes:
1. Add the new optional fields to `interface CanvasNode` and export `ParseJSXOptions`.
2. In `parseJSXToNodes(code, propOverrides, options)`:
   - When `options?.codeComponentInspect`:
     - Build `indexedByAstNode = new Map<t.JSXElement, IndexedCodeElement>()` from `assignCodeComponentElementIds(ast)`.
     - Seed `cmsImports` with `options.propCmsMap` entries if provided.
     - Run `traceDerivedCmsVars(ast, cmsImports)` (up to 3 fixed-point passes over `VariableDeclarator`):
       - Recognizes direct aliases (`const b = works`), array spread (`[...works]`), `.filter()`/`.sort()`/`.slice()`, `useState(works)`, `useMemo(() => ..., [...])`, and ternaries (`cond ? works : works.filter(...)`).
       - Explicitly **rejects** expressions containing `.map(...)` on the CMS source (because `.map()` projects rows into scalars/strings like `categories`, NOT collection rows!).
   - In the `.map()` CallExpression visitor (`parser.ts:2960`): skip the blind `if (!cmsSlug && cmsImports.size === 1)` fallback when `options?.codeComponentInspect` is true.
   - In `extractClassNameAttr(attrs, code)`: when expression is dynamic (`clsx(...)`, `ConditionalExpression`, `LogicalExpression`, `TemplateLiteral`, `ArrayExpression`), run helper `extractStaticClassesFromExpr(expr)` that collects valid CSS class tokens (`^[a-zA-Z_-][a-zA-Z0-9_-]*$`) from string literals and static template quasis (skipping the `.test` of `ConditionalExpression` and `.left` of `BinaryExpression` so `'web'` in `active === 'web' && 'is-active'` is NEVER misclassified as a CSS class!).
   - In `extractStyles(attrs, ctx, code)`: when `ctx.codeComponentInspect` is true, capture `dynamicStyleKeys`, `hasDynamicStyleObject`, `dynamicStyleObjectExpr` instead of emitting `var:` / `token:` / `condvar:` for non-CMS dynamic expressions.
   - When creating `CanvasNode` for an element present in `indexedByAstNode`: use `indexed.id` as node `id` (avoiding random `auto_N`), attach `ephemeralAstId`, `sourceRange`, `dynamicStyleKeys`, `hasDynamicStyleObject`, `dynamicStyleObjectExpr`, `detectedDynamicClasses`, and `codeEditCaps`.
3. In `src/code/parsing/project-parser.ts:115-150`: forward optional `options?: ParseJSXOptions` through `parseProjectFile` into `parseJSXToNodes(code, propOverrides, options)`.

- [ ] **Step 4: Run tests & typecheck**

Run: `npx vitest run src/code/parsing/parser-code-component-inspect.test.ts src/code/parsing/parser-classname.test.ts src/code/parsing/parser.test.ts; npx tsc --noEmit`
Expected: PASS, 0 regressions.

- [ ] **Step 5: Commit**

```powershell
git add src/code/parsing/parser.ts src/code/parsing/project-parser.ts src/code/parsing/parser-code-component-inspect.test.ts; git commit -m "feat(parser): add codeComponentInspect mode, dynamicStyleKeys, clsx class extraction, and derived CMS tracing"
```

---

### Task 6: Structural Move Scope Safety & Surgical Reorder/Move Generator

**Files:**
- Create: `src/code/generation/code-component-structural-safety.ts`
- Create: `src/code/generation/code-component-reorder-surgical.ts`
- Test: `src/code/generation/code-component-structural-safety.test.ts`
- Test: `src/code/generation/code-component-reorder-surgical.test.ts`

**Interfaces:**
- Consumes: `parseJSX`, `traverse` from `@/code/parsing/ast-utils`; `findIndexedCodeElement` from `@/code/components/code-component-element-ids`; `trace` from `@/shared/debug-trace`.
- Produces:
  ```ts
  export interface MoveSafetyResult {
    allowed: boolean;
    reason?: string;
    blockingVars?: string[];
  }

  export function checkStructuralMoveSafety(
    code: string,
    sourceNodeId: string,
    targetParentId: string,
  ): MoveSafetyResult;

  export function reorderCodeComponentNodeSurgical(
    code: string,
    nodeId: string,
    targetParentId: string,
    newIndex: number,
  ): { code: string; moved: boolean; reason?: string };
  ```

- [ ] **Step 1: Write the failing tests**

Create `src/code/generation/code-component-structural-safety.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { checkStructuralMoveSafety } from './code-component-structural-safety';

const CODE = `
export default function Gallery({ items }: { items: any[] }) {
  return (
    <section data-id="root">
      <div data-id="header">
        <h2 data-id="heading">Portfolio</h2>
        <p data-id="sub">Selected works</p>
      </div>
      <div data-id="grid">
        {items.map((item, idx) => (
          <article key={item.id} data-id="card">
            <img data-id="card-img" src={item.image} />
            <h3 data-id="card-title">{item.title}</h3>
            <span data-id="static-badge">NEW</span>
          </article>
        ))}
      </div>
    </section>
  );
}
`;

describe('checkStructuralMoveSafety', () => {
  it('allows reordering static siblings inside the same parent', () => {
    expect(checkStructuralMoveSafety(CODE, 'sub', 'header').allowed).toBe(true);
    expect(checkStructuralMoveSafety(CODE, 'card-title', 'card').allowed).toBe(true);
  });

  it('blocks moving a node that references loop variable item outside its .map() callback', () => {
    const res = checkStructuralMoveSafety(CODE, 'card-title', 'header');
    expect(res.allowed).toBe(false);
    expect(res.blockingVars).toContain('item');
  });

  it('allows moving a purely static child out of .map() if it references no loop vars', () => {
    const res = checkStructuralMoveSafety(CODE, 'static-badge', 'header');
    expect(res.allowed).toBe(true);
  });

  it('blocks moving the component root or moving a parent into its own descendant', () => {
    expect(checkStructuralMoveSafety(CODE, 'root', 'header').allowed).toBe(false);
    expect(checkStructuralMoveSafety(CODE, 'header', 'heading').allowed).toBe(false);
  });
});
```

Create `src/code/generation/code-component-reorder-surgical.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { reorderCodeComponentNodeSurgical } from './code-component-reorder-surgical';

const CODE = `'use client';
// Keep me byte-for-byte
export default function Gallery({ items }: { items: any[] }) {
  const count = items.length;
  return (
    <section data-id="root">
      <div data-id="header">
        <h2 data-id="heading">Portfolio</h2>
        <p data-id="sub">Selected works</p>
      </div>
      <div data-id="grid">
        {items.map((item) => (
          <article key={item.id} data-id="card">
            <img data-id="card-img" src={item.image} />
            <h3 data-id="card-title">{item.title}</h3>
          </article>
        ))}
      </div>
    </section>
  );
}
`;

describe('reorderCodeComponentNodeSurgical', () => {
  it('reorders siblings via byte-range splice without altering JS logic above return', () => {
    const res = reorderCodeComponentNodeSurgical(CODE, 'card-title', 'card', 0);
    expect(res.moved).toBe(true);
    expect(res.code.indexOf('data-id="card-title"')).toBeLessThan(res.code.indexOf('data-id="card-img"'));
    // Everything before `return (` untouched byte-for-byte
    expect(res.code.slice(0, res.code.indexOf('return (')))
      .toBe(CODE.slice(0, CODE.indexOf('return (')));
  });

  it('refuses unsafe cross-scope move and returns original code untouched', () => {
    const res = reorderCodeComponentNodeSurgical(CODE, 'card-title', 'header', 0);
    expect(res.moved).toBe(false);
    expect(res.code).toBe(CODE);
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/code/generation/code-component-structural-safety.test.ts src/code/generation/code-component-reorder-surgical.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement both files**

Key implementation details:
- `checkStructuralMoveSafety`:
  1. Parse AST, resolve `sourcePath` and `targetPath` via `traverse` matching `findIndexedCodeElement`.
  2. Reject if `!sourcePath || !targetPath`, if `sourcePath === targetPath`, if `targetPath` is a descendant of `sourcePath`, or if `sourcePath` has no parent `JSXElement` (root).
  3. Find ancestor function/arrow-function scopes enclosing `sourcePath` that do NOT enclose `targetPath`. Collect all parameter binding names (`Identifier`, destructured `ObjectPattern`/`ArrayPattern` identifiers) from those function scopes plus any `VariableDeclarator` inside their block bodies.
  4. Walk `sourcePath` collecting referenced `Identifier` names (skipping non-computed `MemberExpression.property`, `ObjectProperty.key`, `JSXIdentifier`).
  5. If intersection is non-empty → `{ allowed: false, reason: \`Uses scoped variable(s): \${blocking.join(', ')}\`, blockingVars: blocking }`.
  6. Also ensure the two nodes live inside the same enclosing top-level component function (not across separate helper components).
- `reorderCodeComponentNodeSurgical`:
  1. Call `checkStructuralMoveSafety` first; bail with `{ code, moved: false, reason }` if disallowed.
  2. Determine the logical movable slot AST node (either `sourceEl` or its wrapping single-branch `JSXExpressionContainer` `{cond && <sourceEl/>}`).
  3. Collect direct logical child slots of `targetParent` (all `JSXElement` children + `JSXExpressionContainer` children containing a JSXElement, skipping `<style>`/`<script>`).
  4. Compute exact byte range `[slotStart, slotEnd]` including leading line indentation (`\n` + spaces) of the removed slot, extract the raw snippet, remove it, and splice it at the byte offset corresponding to `newIndex` inside `targetParent` (re-indenting if moving across nesting depths, preserving exact internal bytes of the moved JSX!).
  5. Verify the resulting string still parses via `parseJSX(nextCode)` — if parse ever fails, return original `code` with `moved: false` (never emit broken syntax).

- [ ] **Step 4: Run tests & typecheck**

Run: `npx vitest run src/code/generation/code-component-structural-safety.test.ts src/code/generation/code-component-reorder-surgical.test.ts; npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add src/code/generation/code-component-structural-safety.ts src/code/generation/code-component-structural-safety.test.ts src/code/generation/code-component-reorder-surgical.ts src/code/generation/code-component-reorder-surgical.test.ts; git commit -m "feat(generation): add scope safety guard and surgical reorder for code components"
```

---

### Task 7: Surgical CMS Field Rebind Generator

**Files:**
- Create: `src/code/generation/code-component-cms-rebind.ts`
- Test: `src/code/generation/code-component-cms-rebind.test.ts`

**Interfaces:**
- Consumes: `parseJSX` from `@/code/parsing/ast-utils`; `findIndexedCodeElement` from `@/code/components/code-component-element-ids`; `trace` from `@/shared/debug-trace`.
- Produces:
  ```ts
  export type CmsRebindTarget =
    | { kind: 'text' }
    | { kind: 'attr'; attrName: string }
    | { kind: 'style'; styleProp: string };

  export function rebindCodeComponentCmsFieldSurgical(
    code: string,
    nodeId: string,
    itemVar: string,
    target: CmsRebindTarget,
    newFieldId: string,
  ): { code: string; changed: boolean };
  ```

- [ ] **Step 1: Write the failing test**

Create `src/code/generation/code-component-cms-rebind.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import { rebindCodeComponentCmsFieldSurgical } from './code-component-cms-rebind';

const CODE = `
import works from '@/cms/works.json';
export default function Gallery() {
  return (
    <div data-id="grid">
      {works.map((item: any) => (
        <article key={item.id} data-id="card" style={{ backgroundColor: item.bgColor, padding: '16px' }}>
          <img data-id="img" src={item.cover} alt={item.title} />
          <h3 data-id="title">{item.title}</h3>
        </article>
      ))}
    </div>
  );
}
`;

describe('rebindCodeComponentCmsFieldSurgical', () => {
  it('rebinds text {item.title} -> {item.subtitle} via byte splice', () => {
    const res = rebindCodeComponentCmsFieldSurgical(CODE, 'title', 'item', { kind: 'text' }, 'subtitle');
    expect(res.changed).toBe(true);
    expect(res.code).toContain('<h3 data-id="title">{item.subtitle}</h3>');
    expect(res.code).toContain('src={item.cover}');
  });

  it('rebinds attr src={item.cover} -> src={item.thumbnail}', () => {
    const res = rebindCodeComponentCmsFieldSurgical(CODE, 'img', 'item', { kind: 'attr', attrName: 'src' }, 'thumbnail');
    expect(res.changed).toBe(true);
    expect(res.code).toContain('src={item.thumbnail}');
    expect(res.code).toContain('alt={item.title}');
  });

  it('rebinds style backgroundColor: item.bgColor -> item.accentColor', () => {
    const res = rebindCodeComponentCmsFieldSurgical(CODE, 'card', 'item', { kind: 'style', styleProp: 'backgroundColor' }, 'accentColor');
    expect(res.changed).toBe(true);
    expect(res.code).toContain("backgroundColor: item.accentColor, padding: '16px'");
  });

  it('returns changed: false if field is not a clean itemVar.field MemberExpression', () => {
    const complex = `export default function G({ items }: any) { return <div>{items.map((item: any) => <h3 data-id="t">{item.title.toUpperCase()}</h3>)}</div>; }`;
    const res = rebindCodeComponentCmsFieldSurgical(complex, 't', 'item', { kind: 'text' }, 'subtitle');
    expect(res.changed).toBe(false);
    expect(res.code).toBe(complex);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/code/generation/code-component-cms-rebind.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/code/generation/code-component-cms-rebind.ts`**

Validate `newFieldId` against `/^[a-zA-Z_$][a-zA-Z0-9_$]*$/` (or bracket notation if hyphenated). Locate `MemberExpression` where `object.type === 'Identifier' && object.name === itemVar && !computed && property.type === 'Identifier'` inside the requested target (`text` child `JSXExpressionContainer`, `attr` `JSXAttribute`, or `style` `ObjectProperty`). Replace ONLY `[memberExpr.property.start, memberExpr.property.end]` with `newFieldId`.

- [ ] **Step 4: Run test & typecheck**

Run: `npx vitest run src/code/generation/code-component-cms-rebind.test.ts; npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add src/code/generation/code-component-cms-rebind.ts src/code/generation/code-component-cms-rebind.test.ts; git commit -m "feat(generation): add surgical CMS field rebind for code components"
```

---

### Task 8: Runtime Babel Compile-Time `data-cc-id` Instrumentation

**Files:**
- Modify: `src/canvas/code-component-runtime.ts:670-770`
- Test: `src/canvas/code-component-runtime-inspect.test.ts` (create)

**Interfaces:**
- Consumes: `assignCodeComponentElementIds` from `@/code/components/code-component-element-ids`; `parseJSX` from `@/code/parsing/ast-utils`.
- Produces:
  - Extended `CompileOptions` on `compileCodeComponent(code, componentName, options?: { previewMode?: boolean; inspectMode?: boolean })`.
  - When `inspectMode: true`, compiled output stamps `data-cc-id="<id>"` (where `<id>` matches `assignCodeComponentElementIds` 1-to-1) on every inspectable JSX element in memory (and caches separately from non-inspect compilation!).

- [ ] **Step 1: Write the failing test**

Create `src/canvas/code-component-runtime-inspect.test.ts`:

```ts
import { describe, it, expect } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { compileCodeComponent } from './code-component-runtime';

describe('compileCodeComponent inspectMode', () => {
  it('stamps deterministic data-cc-id attributes matching AST pre-order without touching source', () => {
    const code = `
      import React from 'react';
      export default function Gallery() {
        const items = ['A', 'B'];
        return (
          <section data-id="gal-root">
            <div className="bar">
              <button>All</button>
            </div>
            <div className="grid">
              {items.map((x) => <article key={x}><h3>{x}</h3></article>)}
            </div>
          </section>
        );
      }
    `;
    const Comp = compileCodeComponent(code, 'Gallery', { inspectMode: true });
    expect(Comp).toBeTruthy();
    const html = renderToStaticMarkup(React.createElement(Comp!));
    expect(html).toContain('data-cc-id="gal-root"');
    expect(html).toContain('data-cc-id="__cc_1"');
    expect(html).toContain('data-cc-id="__cc_2"');
    expect(html).toContain('data-cc-id="__cc_3"');
    expect(html).toContain('data-cc-id="__cc_4"');
    expect(html).toContain('data-cc-id="__cc_5"');
  });

  it('does NOT stamp data-cc-id when inspectMode is false/omitted', () => {
    const code = `import React from 'react'; export default function Box() { return <div>Hi</div>; }`;
    const Comp = compileCodeComponent(code, 'Box');
    const html = renderToStaticMarkup(React.createElement(Comp!));
    expect(html).not.toContain('data-cc-id');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/canvas/code-component-runtime-inspect.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `inspectMode` instrumentation in `src/canvas/code-component-runtime.ts`**

Implementation details:
1. Add `inspectMode?: boolean` to `compileCodeComponent`'s options type and include `:inspect` in the compilation cache key so normal canvas renders and inspector renders never collide.
2. Add pure helper `instrumentCodeForVisualInspect(code: string): string`:
   - Parses `code` via `parseJSX(code)` and calls `assignCodeComponentElementIds(ast)`.
   - Inserts ` data-cc-id="${item.id}"` at `item.sourceRange.tagNameEnd` in descending byte order (pure string splice BEFORE Babel `@babel/standalone` `transform()` — zero Babel plugin compatibility headaches and 100% guaranteed 1:1 ID parity with `parser.ts`!).
3. When `options?.inspectMode` is true, pass `instrumentCodeForVisualInspect(code)` into the existing transform pipeline.

- [ ] **Step 4: Run tests & typecheck**

Run: `npx vitest run src/canvas/code-component-runtime-inspect.test.ts; npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add src/canvas/code-component-runtime.ts src/canvas/code-component-runtime-inspect.test.ts; git commit -m "feat(runtime): add inspectMode data-cc-id instrumentation to compileCodeComponent"
```

---

## Wave 3 — Sandbox Inspector Bridge & Core App Wiring (2 Parallel Tracks)

> **Prerequisite:** Wave 2 Merge Gate passed (`T3`–`T8` committed, `npx tsc --noEmit` green). `T9` and `T10` own completely disjoint files and run in parallel.

### Task 9: Sandbox Inspector Host, `Renderer`/`CanvasRenderer` Shell Mode, Native `measure.ts` Sync & Live Style Patch RPC

**Files:**
- Modify: `src/canvas-sandbox/protocol.ts:105-155`
- Modify: `src/canvas-sandbox/sandbox-api.ts:385-415`
- Modify: `src/canvas-sandbox/sandbox-code-host.ts:515-620`
- Modify: `src/canvas-sandbox/bridge-sandbox.ts:204-360`
- Modify: `src/canvas-sandbox/bridge-host.ts:480-560`
- Modify: `src/canvas-sandbox/stubs/canvas-bridge.ts`
- Modify: `src/canvas-sandbox/stubs/node-ops.ts`
- Modify: `src/canvas/canvas-bridge.ts:155-225`
- Modify: `src/canvas/node-ops.ts`
- Modify: `src/canvas/CanvasRenderer.ts:280-375`
- Modify: `src/canvas/Renderer.ts:1090-1105,1425-1525`
- Test: `src/canvas-sandbox/sandbox-code-host.inspect.test.ts` (create)

**Interfaces:**
- Consumes: `compileCodeComponent(..., { inspectMode: true })` from `@/canvas/code-component-runtime` (Task 8); `emitAllMeasures` from `@/canvas-sandbox/sandbox/measure`.
- Produces:
  - Optional `codeComponentInspect?: boolean` field on `RenderInput` (`CanvasRenderer.ts` / `sandbox-api.ts` / `bridge.render`). When true, `Renderer.ts` renders ONLY the `[data-viewport="desktop"]` artboard container + scoped globals/page CSS and skips static `CanvasNode` DOM children inside it, preserving `<div data-cc-inspector-mount>`. Also exempts `[data-cc-interact="true"] *` from the canvas animation/transition kill rule (`Renderer.ts:1092`).
  - New `SandboxEvent` union variant in `protocol.ts`:
    ```ts
    | { type: 'codeComponentLinkedClones'; clones: Array<[string, DOMRectInit[]]> }
    ```
    *(Note: primary rects, computed styles, corners, and parent hit-testing flow natively through `emitAllMeasures()` because `mountCodeComponentInspector` stamps `data-id` + `data-node-id` onto `[data-cc-id]` DOM nodes — NO duplicate rect system needed!)*
  - New `SandboxApi` + `CanvasBridge` RPC methods (with matching no-op stubs in `src/canvas-sandbox/stubs/{canvas-bridge,node-ops}.ts`):
    ```ts
    mountCodeComponentInspector(
      code: string,
      props: Record<string, any>,
      vpWidth: number,
      interactionMode: 'select' | 'interact',
      remountNonce?: number,
      activeCloneIndex?: number,
    ): void | Promise<void>;
    unmountCodeComponentInspector(): void | Promise<void>;
    setCodeComponentInteractMode(mode: 'select' | 'interact'): void | Promise<void>;
    patchCodeComponentLiveStyles(ccId: string, styles: Record<string, string>): void | Promise<void>;
    clearCodeComponentLiveStyles(): void | Promise<void>;
    ```

- [ ] **Step 1: Write the failing test**

Create `src/canvas-sandbox/sandbox-code-host.inspect.test.ts`:

```ts
// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import {
  mountCodeComponentInspector,
  unmountCodeComponentInspector,
  setCodeComponentInteractMode,
  patchCodeComponentLiveStyles,
  clearCodeComponentLiveStyles,
} from './sandbox-code-host';

const GALLERY = `
import React, { useState } from 'react';
export default function Gallery() {
  const [cat, setCat] = useState('all');
  const items = cat === 'all' ? ['A', 'B'] : ['A'];
  return (
    <section data-id="gal-root">
      <button data-id="btn-filter" onClick={() => setCat('one')}>Filter ({cat})</button>
      <div data-id="grid">
        {items.map((x) => <article key={x} data-id="card">{x}</article>)}
      </div>
    </section>
  );
}
`;

describe('sandbox-code-host visual inspector mode', () => {
  afterEach(() => {
    unmountCodeComponentInspector();
    document.body.innerHTML = '';
  });

  it('mounts live component, syncs [data-cc-id] to native data-node-id / ghost attrs, and updates state on click', async () => {
    const root = document.createElement('div');
    root.setAttribute('data-content-root', '');
    const vp = document.createElement('div');
    vp.setAttribute('data-viewport', 'desktop');
    root.appendChild(vp);
    document.body.appendChild(root);

    mountCodeComponentInspector(root, GALLERY, {}, 1200, 'select', 0);
    await new Promise((r) => setTimeout(r, 20));

    const cards = root.querySelectorAll('[data-cc-id="card"]');
    expect(cards.length).toBe(2);
    // Primary clone gets native data-node-id for sandbox/measure.ts + rectCache + computedCache
    expect(cards[0].getAttribute('data-id')).toBe('card');
    expect(cards[0].getAttribute('data-node-id')).toBe('card');
    expect(cards[0].getAttribute('data-cms-ghost')).toBeNull();
    // Second .map() clone gets suffixed data-node-id + ghost marker
    expect(cards[1].getAttribute('data-id')).toBe('card');
    expect(cards[1].getAttribute('data-node-id')).toBe('card__1');
    expect(cards[1].getAttribute('data-cms-ghost')).toBe('true');

    // Toggling interact sets data-cc-interact="true" on viewport shell (enabling CSS transitions)
    setCodeComponentInteractMode('interact');
    expect(vp.getAttribute('data-cc-interact')).toBe('true');

    const btn = root.querySelector('[data-cc-id="btn-filter"]') as HTMLButtonElement;
    btn.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(btn.textContent).toBe('Filter (one)');
    expect(root.querySelectorAll('[data-cc-id="card"]').length).toBe(1);
  });

  it('applies 60fps live styles across all .map() clones via [data-cc-id] style tag and clears cleanly', async () => {
    const root = document.createElement('div');
    root.setAttribute('data-content-root', '');
    const vp = document.createElement('div');
    vp.setAttribute('data-viewport', 'desktop');
    root.appendChild(vp);
    document.body.appendChild(root);

    mountCodeComponentInspector(root, GALLERY, {}, 1200, 'select', 0);
    await new Promise((r) => setTimeout(r, 20));

    patchCodeComponentLiveStyles('card', { borderRadius: '24px', padding: '16px' });
    const styleEl = document.querySelector('style[data-cc-live-style]') as HTMLStyleElement;
    expect(styleEl?.textContent).toContain('[data-cc-id="card"]');
    expect(styleEl?.textContent).toContain('border-radius: 24px !important;');

    clearCodeComponentLiveStyles();
    expect(styleEl?.textContent).toBe('');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/canvas-sandbox/sandbox-code-host.inspect.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement shell mode, inspector host, native `measure.ts` sync & bridge RPC wiring**

1. **`src/canvas/Renderer.ts` + `src/canvas/CanvasRenderer.ts`:**
   - Add `codeComponentInspect?: boolean` to `RenderInput` and forward through `bridge.render(...)`.
   - In `Renderer.ts` (`renderNodes`, around lines 1425–1525): when `codeComponentInspect` is true, render/update `[data-viewport="desktop"]` (`width: ${vp.width}px`, `height: auto`, `container-type: inline-size`) and inject scoped `globalsCss` + component `<style>` CSS as usual, then **return early before rendering static `CanvasNode` children** so `<div data-cc-inspector-mount>` is never double-rendered or wiped.
   - At `Renderer.ts:1092`: extend the animation-disable rule to `[data-content-root]:not(:has([data-cc-interact="true"])) *` (or `[data-content-root] :not([data-cc-interact="true"] *)`) so CSS transitions play naturally during `Interact` mode.
2. **`src/canvas-sandbox/sandbox-code-host.ts`:**
   - Implement `mountCodeComponentInspector(contentRoot, code, props, vpWidth, interactionMode, remountNonce, activeCloneIndex)`:
     - Creates/reuses `<div data-cc-inspector-mount>` inside `[data-viewport="desktop"]` (`width: 100%`).
     - Compiles via `compileCodeComponent(code, 'InspectorComponent', { inspectMode: true, previewMode: true })` (passing `previewMode: true` so interactive hooks & `useStaticCanvas()` behave live).
     - Runs `syncInspectorDomIds(mountEl, activeCloneIndex)` after React commit and inside a rAF-debounced `MutationObserver` / `ResizeObserver`:
       - Groups all `[data-cc-id]` elements in DOM order by `ccId`.
       - For each group: stamps `data-id="${ccId}"` on every element; stamps `data-node-id="${ccId}"` (and removes `data-cms-ghost`) on the primary clone (`Math.min(activeCloneIndex, group.length - 1)`), and stamps `data-node-id="${ccId}__${idx}"` + `data-cms-ghost="true"` + `data-cc-clone="${idx}"` on sibling `.map()` clones.
       - Calls existing `emitAllMeasures()` (`sandbox/measure.ts:189`) so `rectCache`, `computedCache`, `cornersCache`, and parent hit-testing update natively!
       - Emits `codeComponentLinkedClones` with the bounding rects of sibling `.map()` clones (`group.length > 1`) for dashed outline rendering.
   - `setCodeComponentInteractMode(mode)` sets/removes `data-cc-interact="true"` on `[data-viewport="desktop"]`. *(Note: iframe `pointerEvents` is toggled parent-side in `Canvas.tsx` Task 11, matching Revyme's parent-owned pointer model!)*
   - `patchCodeComponentLiveStyles(ccId, styles)` writes `[data-cc-id="${CSS.escape(ccId)}"] { ... !important }` into `<style data-cc-live-style>` (omitting keys with `''`), and `clearCodeComponentLiveStyles()` empties it.
3. **Wire across `protocol.ts`, `sandbox-api.ts`, `bridge-sandbox.ts`, `bridge-host.ts`, `canvas-bridge.ts`, `node-ops.ts`, and `stubs/{canvas-bridge,node-ops}.ts`:**
   - Expose all 5 RPC methods on `SandboxApi` and `CanvasBridge` with matching no-op stubs in `src/canvas-sandbox/stubs/{canvas-bridge,node-ops}.ts`.
   - In `bridge-host.ts`: forward `codeComponentLinkedClones` to a registered callback (`onCodeComponentLinkedClones`).

- [ ] **Step 4: Run tests & typecheck**

Run: `npx vitest run src/canvas-sandbox/sandbox-code-host.inspect.test.ts src/canvas-sandbox/sandbox-code-host.test.ts src/canvas/Renderer.test.ts; npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add src/canvas-sandbox/protocol.ts src/canvas-sandbox/sandbox-api.ts src/canvas-sandbox/sandbox-code-host.ts src/canvas-sandbox/sandbox-code-host.inspect.test.ts src/canvas-sandbox/bridge-sandbox.ts src/canvas-sandbox/bridge-host.ts src/canvas-sandbox/stubs/canvas-bridge.ts src/canvas-sandbox/stubs/node-ops.ts src/canvas/canvas-bridge.ts src/canvas/node-ops.ts src/canvas/CanvasRenderer.ts src/canvas/Renderer.ts; git commit -m "feat(sandbox): add live code component inspector mount, Renderer shell mode, native measure sync, and live style patch RPC"
```

---

### Task 10: Core App Wiring — `active-file-store` Heal Guard, Store Parsing, Viewports, Double-Click Navigation & Surgical Mutation Queue

**Files:**
- Modify: `src/code/project/active-file-store.ts:590-605` (skip `healMissingInstanceDataIds` for Code Components!)
- Modify: `src/code/stores/store.ts:250-285`
- Modify: `src/code/stores/viewport-store.ts:255-285`
- Modify: `src/canvas/component-navigation.ts:140-168,440-485`
- Modify: `src/code/mutation/mutation-queue.ts:265-325,2670-2730` (plus `case 'reorder'`, `case 'move'`, `case 'setNodeClasses'`, and unsupported-mutation guard for Code Components)
- Test: `src/code/mutation/mutation-queue-code-component.test.ts` (create)
- Test: `src/canvas/component-navigation.visual-code.test.ts` (create)

**Interfaces:**
- Consumes: `analyzeCodeComponentVisualMode` (T2), `codeComponentInspectContextAtom` (T3), `updateCodeComponentStyleSurgical` / `ensureNodeDataIdSurgical` (T4), `parseJSXToNodes(..., { codeComponentInspect, propCmsMap })` (T5), `reorderCodeComponentNodeSurgical` (T6), `rebindCodeComponentCmsFieldSurgical` (T7), `extractCodeComponentProps` (`CodeComponentHost.tsx`), `parseComponentControlsMeta` (`controls-parser.ts`), `extractControlDefaults` (`ComponentEditorOverlay.tsx`).
- Produces:
  - New `Mutation` variant in `src/code/mutation/mutation-queue.ts`:
    ```ts
    | { type: 'rebindCodeComponentCmsField'; nodeId: string; itemVar: string; target: CmsRebindTarget; newFieldId: string }
    ```
  - Optional `instancePreviewProps?: Record<string, any>`, `instanceWidth?: number`, `propCmsMap?: Record<string, string>`, `forceCodeEditor?: boolean` on `EnterComponentOptions` in `src/canvas/component-navigation.ts`.

- [ ] **Step 1: Write the failing tests**

Create `src/canvas/component-navigation.visual-code.test.ts`:

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { getDefaultStore } from 'jotai';
import { projectFS } from '@/code/project/project-fs';
import { codeComponentInspectContextAtom } from '@/code/stores/code-component-inspect-store';
import { enterComponentFile } from './component-navigation';

describe('enterComponentFile visual code component routing', () => {
  beforeEach(() => {
    getDefaultStore().set(codeComponentInspectContextAtom, null);
  });

  it('routes Level 0 (WebGL) code components to revealComponentTool / openCodeEditor', () => {
    projectFS.writeFile('components/Shader.tsx', `
      /** @controls { "speed": { "type": "number", "default": 1 } } */
      import * as THREE from 'three';
      export default function Shader() { return <canvas />; }
    `);
    const revealComponentTool = vi.fn();
    const setActiveFile = vi.fn();
    enterComponentFile(
      { fromFilePath: 'app/page.client.tsx', componentFilePath: 'components/Shader.tsx' },
      {
        setActiveFile, setBreadcrumb: vi.fn(), setSelectedIds: vi.fn(),
        setUpdatingFromCanvas: vi.fn(), setInteractingViewport: vi.fn(),
        getNodes: () => new Map(), revealComponentTool,
      },
    );
    expect(revealComponentTool).toHaveBeenCalledTimes(1);
    expect(setActiveFile).not.toHaveBeenCalled();
  });

  it('enters Visual Code Component Mode for Level 2 gallery and stores preview props', () => {
    projectFS.writeFile('components/Gallery.tsx', `
      /** @controls { "title": { "type": "text", "default": "Works" } } */
      export default function Gallery({ title = 'Works' }) {
        return <section><header><h2>{title}</h2></header><div className="grid"><article>Card</article></div></section>;
      }
    `);
    const revealComponentTool = vi.fn();
    const setActiveFile = vi.fn();
    enterComponentFile(
      {
        fromFilePath: 'app/page.client.tsx',
        componentFilePath: 'components/Gallery.tsx',
        instancePreviewProps: { title: 'My Portfolio' },
        instanceWidth: 1120,
      },
      {
        setActiveFile, setBreadcrumb: vi.fn(), setSelectedIds: vi.fn(),
        setUpdatingFromCanvas: vi.fn(), setInteractingViewport: vi.fn(),
        getNodes: () => new Map(), revealComponentTool,
      },
    );
    expect(revealComponentTool).not.toHaveBeenCalled();
    const ctx = getDefaultStore().get(codeComponentInspectContextAtom);
    expect(ctx?.filePath).toBe('components/Gallery.tsx');
    expect(ctx?.editability.level).toBe(2);
    expect(ctx?.previewProps.title).toBe('My Portfolio');
    expect(ctx?.artboardWidth).toBe(1120);
    expect(ctx?.interactionMode).toBe('select');
  });
});
```

Create `src/code/mutation/mutation-queue-code-component.test.ts` testing that when active file is a Code Component (`/** @controls { ... } */`), `updateStyles` routes to `updateCodeComponentStyleSurgical` (preserving JS logic + skipping dynamic keys + lazily minting `data-id`), `type: 'reorder'` and `type: 'move'` route to `reorderCodeComponentNodeSurgical`, `rebindCodeComponentCmsField` routes to `rebindCodeComponentCmsFieldSurgical`, unsupported destructive mutations (`addNode`, `addCanvasNode`, `removeNode`, `updateChildrenHTML`) are safely no-opped, and `switchActiveFile` does NOT run `healMissingInstanceDataIds` on Code Components.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/canvas/component-navigation.visual-code.test.ts src/code/mutation/mutation-queue-code-component.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement the 5 wiring points**

1. **`src/code/project/active-file-store.ts:595-600`:**
   - Guard `modifyProjectFile(to, (code) => isCodeComponentSource(code) ? code : healMissingInstanceDataIds(code).code)` so opening a Code Component never stamps `data-id` onto PascalCase icons/subcomponents or dirties the file on disk!
2. **`src/canvas/component-navigation.ts:142-165,442-466`:**
   - In `computeFileEntryBounds` (line 144): when `variants.length === 0 && hasComponentControls(code)`, read `codeComponentInspectContextAtom.artboardWidth` (fallback `@defaultWidth` or `1200`) and return `{ left: 0, top: 0, width: w, height: Math.round(w * 0.625), estimated: true }` so entry pre-zoom frames cleanly without a 1s blank timeout.
   - Inside `if (compCode && hasComponentControls(compCode))`:
     - If `!options.forceCodeEditor`: run `const report = analyzeCodeComponentVisualMode(compCode)`.
     - If `report.level >= 1`: build `previewProps` (merging `@controls` defaults with `options.instancePreviewProps`), resolve `artboardWidth` (`options.instanceWidth ?? numericDefaultWidth ?? 1200`), set `codeComponentInspectContextAtom`, and **fall through** into the standard component master navigation (`switchActiveFile`, breadcrumb push, `leftPanelAtom = 'layers'`)!
     - If `report.level === 0` or `options.forceCodeEditor`: keep the exact existing `revealComponentTool` / `openCodeEditor` short-circuit.
3. **`src/code/stores/viewport-store.ts:258-271`:**
   - Inside `if (isComponentFilePath(filePath))`: when `variants.length === 0` and `hasComponentControls(code)`, read `codeComponentInspectContextAtom` and return single primary viewport `[{ id: 'desktop', label: 'Component', width: ctx?.artboardWidth ?? 1200, isPrimary: true, order: 0, x: 0, y: 0 }]`.
4. **`src/code/stores/store.ts:255-272`:**
   - When `isComponentFilePath(filePath)` and `hasComponentControls(code)`, pass `{ codeComponentInspect: true, propCmsMap: inspectCtx?.propCmsMap }` to `parseProjectFile` / `parseJSXToNodes`.
5. **`src/code/mutation/mutation-queue.ts`:**
   - Add `rebindCodeComponentCmsField` to `Mutation` union.
   - When `isCodeComponentSource(code)` is true:
     - `case 'updateStyles'`: run `updateCodeComponentStyleSurgical(code, m.nodeId, m.styles)`. If `res.mintedDataId` is true, update `selectedIdsAtom` replacing `m.nodeId` with `res.resolvedNodeId` so selection never drops after lazy `data-id` promotion!
     - `case 'setNodeClasses'`: call `ensureNodeDataIdSurgical` first if ephemeral (updating `selectedIdsAtom` if minted), then `setNodeClassNameInCode`.
     - `case 'reorder'`: call `reorderCodeComponentNodeSurgical(code, m.nodeId, m.parentId, m.index)` (if `moved === false`, trace warning and leave `code` unchanged).
     - `case 'move'`: if `m.newParentId` is non-null, call `reorderCodeComponentNodeSurgical(code, m.nodeId, m.newParentId, m.index ?? 0)`; otherwise no-op (never hoist a Code Component child to module-level `canvasNodes`).
     - `case 'rebindCodeComponentCmsField'`: call `rebindCodeComponentCmsFieldSurgical`.
     - **Defensive no-op guard for Code Components:** for `'addNode'`, `'addCanvasNode'`, `'removeNode'`, `'updateChildrenHTML'`, `'updateContainerStyle'`, trace `mutation-queue:code-component-unsupported` and return `code` unchanged so stray canvas shortcuts (`Delete`, drag-out, etc.) never corrupt React logic.

- [ ] **Step 4: Run tests & typecheck**

Run: `npx vitest run src/canvas/component-navigation.visual-code.test.ts src/code/mutation/mutation-queue-code-component.test.ts src/code/stores/viewport-store-icon-set.test.ts; npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add src/code/project/active-file-store.ts src/code/stores/store.ts src/code/stores/viewport-store.ts src/canvas/component-navigation.ts src/code/mutation/mutation-queue.ts src/canvas/component-navigation.visual-code.test.ts src/code/mutation/mutation-queue-code-component.test.ts; git commit -m "feat(core): wire visual code component heal guard, navigation, viewport, parser mode, and surgical mutation queue"
```

---

## Wave 4 — Canvas Host, Overlays & Editor UI (4 Parallel Tracks)

> **Prerequisite:** Wave 3 Merge Gate passed (`T9` and `T10` committed, `npx tsc --noEmit` green). All 4 tasks below touch strictly disjoint UI/Canvas files and run in parallel.

### Task 11: Canvas Inspector Host, `CanvasMouseController` Entry & Drag/Text Guards, Iframe `Interact` Pointer-Events & Linked `.map()` Clone Outlines

**Files:**
- Modify: `src/canvas/CodeComponentHost.tsx:395-670`
- Modify: `src/canvas/Canvas.tsx:1395-1435` (toggle `iframeRef.current.style.pointerEvents = 'auto'` when `isVisualCodeComponentMode && interactionMode === 'interact'`, always restoring `'none'` on exit; pass `codeComponentInspect: isVisualCodeComponentMode` to `CanvasRenderer`)
- Modify: `src/canvas/mouse/CanvasMouseController.ts:1150-1240` (pass `instancePreviewProps`, `instanceWidth`, `propCmsMap` to `enterComponentFile` on double-click; block free-position canvas drags and non-literal text-edit double-clicks while `isVisualCodeComponentModeAtom` is true)
- Modify: `src/canvas/selection/SelectionOverlay.tsx` (suppress handles in `Interact` mode; render dashed outlines from `codeComponentLinkedCloneRectsAtom` for `.map()` clones)
- Test: `src/canvas/CodeComponentHost.inspect.test.tsx` (create)

**Interfaces:**
- Consumes: `codeComponentInspectContextAtom`, `isVisualCodeComponentModeAtom`, `codeComponentInteractionModeAtom`, `codeComponentLinkedCloneRectsAtom` (T3); `mountCodeComponentInspector`, `unmountCodeComponentInspector`, `setCodeComponentInteractMode` on `CanvasBridge` (T9); `extractCodeComponentProps` (`CodeComponentHost.tsx`).
- Produces: Live inspector mount lifecycle + undo/redo ephemeral ID selection reconciliation (`__cc_N` ↔ minted `data-id`) inside `CodeComponentHost`, parent iframe `pointerEvents` toggle in `Canvas.tsx`, safe double-click/drag guards in `CanvasMouseController.ts`, and dashed clone outlines in `SelectionOverlay.tsx`.

- [ ] **Step 1: Write the failing test**

Create `src/canvas/CodeComponentHost.inspect.test.tsx` mocking `getCanvasBridge()` and verifying:
1. When `isVisualCodeComponentModeAtom` becomes `true`, `CodeComponentHost` calls `bridge.mountCodeComponentInspector(activeCode, ctx.previewProps, ctx.artboardWidth, ctx.interactionMode, ctx.remountNonce, ctx.activeCloneIndex)`.
2. Changing `codeComponentInteractionModeAtom` calls `bridge.setCodeComponentInteractMode('interact')` without remounting React state.
3. Undo after lazy `data-id` promotion remaps vanished `selectedId` back to matching `node.ephemeralAstId` so the Styles panel never goes blank.
4. Leaving Visual Code Component Mode calls `bridge.unmountCodeComponentInspector()`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/canvas/CodeComponentHost.inspect.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement Canvas Host, Iframe `Interact` Pointer-Events, `CanvasMouseController` Guards & SelectionOverlay Clone Outlines**

1. **In `src/canvas/Canvas.tsx`:**
   - Pass `codeComponentInspect: isVisualCodeComponentMode` into `CanvasRenderer`'s `RenderInput`.
   - Add an effect watching `isVisualCodeComponentMode && interactionMode === 'interact'`: set `iframeRef.current.style.pointerEvents = active ? 'auto' : 'none'` (and cleanup `() => { if (iframeRef.current) iframeRef.current.style.pointerEvents = 'none'; }`), mirroring `SvgEditorOverlay.tsx:71` and `CanvasTextEditController.ts:780`.
2. **In `src/canvas/mouse/CanvasMouseController.ts`:**
   - At line `1164` (`enterComponentFile`): when `redirectedNode2.isCodeComponent`, extract `instancePreviewProps = extractCodeComponentProps(redirectedNode2)`, measure current rect width (`findNodeRect(redirectedNode2.id, clickedVpId)?.width`), derive `propCmsMap` from `redirectedNode2.propBindings` if present, and pass them to `enterComponentFile(...)`.
   - When `this.store.get(isVisualCodeComponentModeAtom)` is true:
     - **Preserve `Alt+Click`:** normal parent `Alt+Click` (line 1639) works automatically in `Select` mode via `rectCache`!
     - **Block destructive canvas free-drag:** do not start `DragCoordinator` free-position drags on internal Code Component nodes (structural reorder lives safely in `LayersPanel` gated by `checkStructuralMoveSafety`).
     - **Guard double-click inline text editing:** if `!node.textIsLiteral || node.textExpression`, do NOT invoke `CanvasTextEditController` (CMS-bound text still opens CMS overlay as on line 1211).
3. **In `src/canvas/CodeComponentHost.tsx`:**
   - Subscribe to `isVisualCodeComponentModeAtom`, `codeComponentInspectContextAtom`, `stableCodeAtom`, and `nodesAtom`:
     - Mount/update inspector via `bridge.mountCodeComponentInspector(...)` when active.
     - Sync `interactionMode` changes via `bridge.setCodeComponentInteractMode(mode)` without tearing down state.
     - Register `bridge.onCodeComponentLinkedClones`: update `codeComponentLinkedCloneRectsAtom`.
     - **Undo/Redo selection persistence:** track last `{ id, ephemeralAstId }` of selected node; if `nodesAtom` updates and `selectedId` disappears while a node with matching `ephemeralAstId` exists (undo of lazy `data-id`), remap `selectedIdsAtom` to that node's ID automatically!
     - Cleanup with `bridge.unmountCodeComponentInspector()` on unmount or mode exit.
4. **In `src/canvas/selection/SelectionOverlay.tsx`:**
   - When `isVisualCodeComponentMode && interactionMode === 'interact'`, return `null` so overlays don't block live interaction.
   - When `isVisualCodeComponentMode && interactionMode === 'select'` and `selectedId` has entries in `codeComponentLinkedCloneRectsAtom`, render subtle dashed outlines (`border: 1px dashed var(--accent)`, `opacity: 0.45`, `pointerEvents: 'none'`) for sibling `.map()` clones.

- [ ] **Step 4: Run tests & typecheck**

Run: `npx vitest run src/canvas/CodeComponentHost.inspect.test.tsx src/canvas/CodeComponentHost.test.ts src/canvas/mouse/CanvasMouseController.test.ts; npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add src/canvas/CodeComponentHost.tsx src/canvas/Canvas.tsx src/canvas/mouse/CanvasMouseController.ts src/canvas/selection/SelectionOverlay.tsx src/canvas/CodeComponentHost.inspect.test.tsx; git commit -m "feat(canvas): mount live code component inspector, toggle iframe Interact events, guard canvas drag/text-edit, and render clone outlines"
```

---

### Task 12: Styles Panel Dynamic Property Guard, `SelectorBar` Dynamic Class Pills & CMS Rebind Wiring

**Files:**
- Modify: `src/editor/controls/ControlProvider.tsx:120-210,820-875`
- Modify: `src/editor/controls/ControlLabel.tsx`
- Modify: `src/editor/tools/StylesTool/SelectorBar.tsx:690-740`
- Test: `src/editor/controls/ControlLabel.test.tsx` (extend)
- Test: `src/editor/tools/StylesTool/SelectorBar.test.tsx` (extend)

**Interfaces:**
- Consumes: `isVisualCodeComponentModeAtom` (T3), `CanvasNode.dynamicStyleKeys` / `detectedDynamicClasses` (T5), `rebindCodeComponentCmsField` mutation (T7, T10), `bridge.patchCodeComponentLiveStyles` / `bridge.clearCodeComponentLiveStyles` (T9), `componentEditorFileAtom` (`component-editor-store.ts`).
- Produces:
  - `dynamicStyleKeys?: Record<string, string>` on `ControlContextValue` in `ControlProvider.tsx`.
  - Visual `⚡ Dynamic` lock badge on `ControlLabel` when `property` is in `dynamicStyleKeys` (with tooltip showing raw JS expression + click action "Open in Code").
  - Read-only `⟨⟩` class pills in `SelectorBar` for `node.detectedDynamicClasses` whose CSS rules are editable in `<style>` / `app/globals.css` (without `×` JSX-removal button).

- [ ] **Step 1: Write failing tests in `ControlLabel.test.tsx` and `SelectorBar.test.tsx`**

Add test cases verifying:
1. `ControlLabel` renders a `Dynamic` badge (`data-dynamic-style="true"`) with tooltip containing the raw expression when `dynamicStyleKeys[property]` is present.
2. `ControlProvider.updateStyle` ignores writes to keys present in `node.dynamicStyleKeys` while `isVisualCodeComponentModeAtom` is true.
3. `SelectorBar` renders clickable class pills for `node.detectedDynamicClasses` (`['tab-btn', 'is-active']`) with code indicator (`data-dynamic-class="true"`) and NO remove (`×`) button, and clicking a pill switches `styleTargetAtom` to `{ kind: 'class', classes: ['is-active'], ... }`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/editor/controls/ControlLabel.test.tsx src/editor/tools/StylesTool/SelectorBar.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement UI & ControlProvider updates**

1. **`src/editor/controls/ControlProvider.tsx`:**
   - Expose `dynamicStyleKeys: node?.dynamicStyleKeys` and `isVisualCodeComponentMode` in context.
   - In `updateStyle` / `updateMultipleStyles`: when `isVisualCodeComponentMode && styleTarget.kind === 'inline'`, filter out any key present in `node?.dynamicStyleKeys` (defensive UI guard matching T4's generator guard).
   - In `updateStyleLive`: when `isVisualCodeComponentMode && styleTarget.kind === 'inline'`, call `bridge.patchCodeComponentLiveStyles(selectedId, { [key]: value })` so all `.map()` clones update at 60fps; clear live overlay on commit via `bridge.clearCodeComponentLiveStyles()`.
   - In CMS field bind callback (`cmsScope.bindField`): when `isVisualCodeComponentMode`, dispatch `queueMutation({ type: 'rebindCodeComponentCmsField', nodeId, itemVar, target, newFieldId })`.
2. **`src/editor/controls/ControlLabel.tsx`:**
   - Read `dynamicExpr = property ? control.dynamicStyleKeys?.[property] : undefined`.
   - When `dynamicExpr` is truthy: render compact `⚡` pill (`data-dynamic-style="true"`, `title={\`Dynamic expression: \${dynamicExpr} — click to open code\`}`), clicking opens `componentEditorFileAtom` on active file.
3. **`src/editor/tools/StylesTool/SelectorBar.tsx:700-730`:**
   - Replace the bare opaque `node.classNameExpression` badge with interactive pills for each class in `node.detectedDynamicClasses ?? []`:
     - Clicking selects `{ kind: 'class', classes: [cls], filePath: activeFilePath }` (`Shift`/`Alt` combo-click supported!).
     - Render `⟨⟩` code icon (`data-dynamic-class="true"`) and omit the `×` remove button; keep a small tooltip showing the full `node.classNameExpression`.

- [ ] **Step 4: Run tests & typecheck**

Run: `npx vitest run src/editor/controls/ControlLabel.test.tsx src/editor/tools/StylesTool/SelectorBar.test.tsx; npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add src/editor/controls/ControlProvider.tsx src/editor/controls/ControlLabel.tsx src/editor/controls/ControlLabel.test.tsx src/editor/tools/StylesTool/SelectorBar.tsx src/editor/tools/StylesTool/SelectorBar.test.tsx; git commit -m "feat(styles-panel): guard dynamic style keys, show clsx class pills, and route code component live/CMS edits"
```

---

### Task 13: BottomToolbar `Interact` Toggle & ComponentBreadcrumb `Visual | Code` + Width Controls

**Files:**
- Modify: `src/editor/BottomToolbar.tsx:735-788`
- Modify: `src/canvas/ui/ComponentBreadcrumb.tsx`
- Test: `src/editor/BottomToolbar.interact.test.tsx` (create)
- Test: `src/canvas/ui/ComponentBreadcrumb.visual-code.test.tsx` (create)

**Interfaces:**
- Consumes: `isVisualCodeComponentModeAtom`, `codeComponentInspectContextAtom`, `codeComponentInteractionModeAtom` (T3); `componentEditorFileAtom` (`component-editor-store.ts`).
- Produces:
  - Floating bottom island **`Interact`** toggle (`ToolButton`, `data-testid="bottom-interact-toggle"`) in `src/editor/BottomToolbar.tsx` right next to `ThemeSwitcher` / `SaveButton` (visible only when `isVisualCodeComponentModeAtom` is true; completely avoids conflicting with `Alt+Click` agent-chat attachment!).
  - **`[ Visual | Code ]`** segmented switch, **artboard width selector** (`Instance`, `1280px`, `810px`, `390px`), **Reset State** button (`remountNonce + 1`), and **Level 1 badge** (*"Styles only"*) in `src/canvas/ui/ComponentBreadcrumb.tsx`.

- [ ] **Step 1: Write the failing tests**

Create `src/editor/BottomToolbar.interact.test.tsx`:

```tsx
// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { render, fireEvent } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { activeFilePathAtom } from '@/code/project/active-file-store';
import {
  codeComponentInspectContextAtom,
  codeComponentInteractionModeAtom,
} from '@/code/stores/code-component-inspect-store';
import BottomToolbar from './BottomToolbar';

describe('BottomToolbar Interact toggle', () => {
  it('is hidden on regular pages and toggles Select <-> Interact in Visual Code Component Mode', () => {
    const store = createStore();
    store.set(activeFilePathAtom, 'app/page.client.tsx');
    const { queryByTestId, rerender } = render(
      <Provider store={store}><BottomToolbar /></Provider>,
    );
    expect(queryByTestId('bottom-interact-toggle')).toBeNull();

    store.set(activeFilePathAtom, 'components/Gallery.tsx');
    store.set(codeComponentInspectContextAtom, {
      filePath: 'components/Gallery.tsx',
      editability: { level: 2, reason: 'ok', editableElementCount: 6, hasCssClasses: true, hasCmsBindings: true, supportsStructuralReorder: true },
      previewProps: {},
      artboardWidth: 1200,
      artboardHeight: 'auto',
      interactionMode: 'select',
      activeCloneIndex: 0,
      remountNonce: 0,
    });
    rerender(<Provider store={store}><BottomToolbar /></Provider>);

    const toggle = queryByTestId('bottom-interact-toggle')!;
    expect(toggle).toBeTruthy();
    expect(store.get(codeComponentInteractionModeAtom)).toBe('select');

    fireEvent.click(toggle);
    expect(store.get(codeComponentInteractionModeAtom)).toBe('interact');

    fireEvent.click(toggle);
    expect(store.get(codeComponentInteractionModeAtom)).toBe('select');
  });
});
```

Create `src/canvas/ui/ComponentBreadcrumb.visual-code.test.tsx` verifying:
1. Clicking `Code` button sets `componentEditorFileAtom` to active file path.
2. Changing width preset updates `codeComponentInspectContextAtom.artboardWidth` (`810`, `390`, `1280`).
3. Clicking `Reset State` increments `remountNonce`.
4. Level 1 editability renders the *"Styles only"* indicator pill.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/editor/BottomToolbar.interact.test.tsx src/canvas/ui/ComponentBreadcrumb.visual-code.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement `BottomToolbar.tsx` and `ComponentBreadcrumb.tsx` additions**

1. **`src/editor/BottomToolbar.tsx` (right before the Save & History separator around line 775):**
   - Subscribe to `isVisualCodeComponentModeAtom` and `codeComponentInteractionModeAtom`.
   - When `isVisualCodeComponentMode` is true, render `<Separator />` and `<ToolButton active={interactionMode === 'interact'} onClick={...} title={interactionMode === 'interact' ? 'Exit Interactive Mode (back to Select)' : 'Interact with Component (click filters, tabs, menus)'} data-testid="bottom-interact-toggle">` with a crisp pointer/hand icon + optional short `"Interact"` label when active.
   - Emit `trace.action('bottom-toolbar:toggle-interact', { nextMode })`.
2. **`src/canvas/ui/ComponentBreadcrumb.tsx`:**
   - When `isVisualCodeComponentMode` is true, render right next to the breadcrumb trail:
     - Segmented `[ Visual | Code ]` toggle (`Code` opens `componentEditorFileAtom(activeFilePath)`).
     - Artboard width dropdown (`Instance`, `Desktop 1280`, `Tablet 810`, `Mobile 390`) updating `codeComponentInspectContextAtom.artboardWidth`.
     - Compact `Reset` icon button incrementing `remountNonce`.
     - When `editability.level === 1`, render subtle badge `"Styles only"`.
   - **Exit cleanup:** in `switchWithZoom` (when navigating back to the page or another file), reset `codeComponentInspectContextAtom` to `null` so `Interact` mode never leaks onto regular pages!

- [ ] **Step 4: Run tests & typecheck**

Run: `npx vitest run src/editor/BottomToolbar.interact.test.tsx src/canvas/ui/ComponentBreadcrumb.visual-code.test.tsx; npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add src/editor/BottomToolbar.tsx src/editor/BottomToolbar.interact.test.tsx src/canvas/ui/ComponentBreadcrumb.tsx src/canvas/ui/ComponentBreadcrumb.visual-code.test.tsx; git commit -m "feat(ui): add BottomToolbar Interact toggle and ComponentBreadcrumb Visual/Code switcher"
```

---

### Task 14: LayersPanel Structural Badges & Scope-Safe Drop Guard

**Files:**
- Modify: `src/editor/LayersPanel.tsx`
- Test: `src/editor/LayersPanel.test.ts` (extend)

**Interfaces:**
- Consumes: `isVisualCodeComponentModeAtom`, `codeComponentInspectContextAtom` (T3); `CanvasNode.codeEditCaps` / `collectionList` (T5); `checkStructuralMoveSafety` (T6); `stableCodeAtom` (`store.ts`).
- Produces: Loop (`↻` + CMS slug) / conditional (`⑂`) visual badges in `LayersPanel.tsx` and drag-drop scope guard blocking unsafe moves in Level 1 or across `.map()` scopes.

- [ ] **Step 1: Write failing tests in `src/editor/LayersPanel.test.ts`**

Add unit tests for the exported pure helper `canDropLayerInCodeComponent(code, editabilityLevel, sourceId, targetParentId)`:
1. Returns `{ allowed: false, reason: 'Styles-only mode' }` when `editabilityLevel === 1`.
2. Returns `{ allowed: false, blockingVars: ['item'] }` when dragging a `item.title` node out of `.map()`.
3. Returns `{ allowed: true }` when reordering siblings inside the same card or header.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/editor/LayersPanel.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `LayersPanel.tsx` enhancements**

1. Export pure helper `canDropLayerInCodeComponent(...)` delegating to `checkStructuralMoveSafety` (T6) when `editabilityLevel === 2`, and rejecting immediately when `editabilityLevel < 2`.
2. In `LayersPanel` drag-over / drop handlers: when `isVisualCodeComponentMode` is true, gate drop targets with `canDropLayerInCodeComponent(...)` and surface the refusal reason as a tooltip/title on the blocked row.
3. Render compact badges next to layer rows in Visual Code Component Mode:
   - `↻` + `node.collectionList.source` pill on CMS `.map()` containers;
   - `⑂` badge on `node.codeEditCaps?.structuralContext === 'conditional'`.

- [ ] **Step 4: Run test & typecheck**

Run: `npx vitest run src/editor/LayersPanel.test.ts; npx tsc --noEmit`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add src/editor/LayersPanel.tsx src/editor/LayersPanel.test.ts; git commit -m "feat(layers): add code component loop/conditional badges and scope-safe drop guard"
```

---

## Wave 5 — End-to-End Integration & Final Build Gate (1 Track)

> **Prerequisite:** Wave 4 Merge Gate passed (`T11`–`T14` committed, `npx tsc --noEmit` green).

### Task 15: Full Round-Trip Integration Suite & Production Build Verification

**Files:**
- Create: `src/code/components/visual-code-component-e2e.test.ts`

**Interfaces:**
- Consumes: Complete pipeline across `visual-editability.ts`, `parser.ts`, `code-component-runtime.ts`, `code-component-surgical-gen.ts`, `code-component-reorder-surgical.ts`, `code-component-cms-rebind.ts`, `class-style-gen.ts`.

- [ ] **Step 1: Write comprehensive round-trip integration test**

Create `src/code/components/visual-code-component-e2e.test.ts` covering an entire realistic AI-authored interactive CMS gallery (hooks, `useMemo` filter, `clsx('filter-btn', active && 'is-active')`, `<style>` rules, dynamic ternary inline styles, static inline styles, missing `data-id`s):
1. `analyzeCodeComponentVisualMode(code)` → `level === 2`, `hasCmsBindings === true`, `hasCssClasses === true`.
2. `parseJSXToNodes(code, undefined, { codeComponentInspect: true })` → verifies static styles vs `dynamicStyleKeys`, `detectedDynamicClasses: ['filter-btn', 'is-active']`, `filteredWorks.map(...)` → CMS `works`, while `categories.map(...)` is NOT CMS.
3. `compileCodeComponent(code, 'InteractiveGallery', { inspectMode: true })` → renders valid React markup with `data-cc-id` matching parser IDs 1-to-1.
4. `updateCodeComponentStyleSurgical` on an element without `data-id` → lazily mints `data-id`, updates static `borderRadius`, skips dynamic `backgroundColor`, preserves 100% of hooks & comments byte-for-byte.
5. `updateClassRuleInCode` on `.filter-btn.is-active` inside the component's `<style>` block → updates active button style without touching JSX.
6. `rebindCodeComponentCmsFieldSurgical` → rebinds `{item.title}` → `{item.headline}` safely.
7. `reorderCodeComponentNodeSurgical` → reorders image & title inside card (allowed), rejects moving title out of `.map()` into filter bar (blocked, code unchanged).
8. Final edited code compiles cleanly via `compileCodeComponent(finalCode, 'InteractiveGallery')` and renders with all visual edits applied and zero runtime errors!

- [ ] **Step 2: Run full verification gate (Windows PowerShell 5.1 syntax)**

Run:
```powershell
npx vitest run src/code/components/visual-code-component-e2e.test.ts; npx tsc --noEmit
```
Expected: PASS, 0 TS errors.

- [ ] **Step 3: Run full regression suite and refresh builds**

Run:
```powershell
npx vitest run; npm --workspace=@revyme/cli run build; npm run build:all
```
Expected: All Vitest suites pass, `@revyme/cli` bundle builds cleanly, and `dist/` + `dist/sandbox/` + `dist/preview-sandbox/` build cleanly.

- [ ] **Step 4: Commit final integration test**

```powershell
git add src/code/components/visual-code-component-e2e.test.ts; git commit -m "test(code-components): add full round-trip integration suite for Visual Code Component Editor"
```

---

## Plan Self-Review Checklist (Verified Against Spec)

1. **Spec Coverage Check (`docs/VISUAL_CODE_COMPONENT_EDITOR_ARCHITECTURE_UA.md`):**
   - Zero-Constraint Agent (no skill/Oracle rules) → Enforced in Global Constraint #1.
   - 3-Level Classifier (`Level 0 / 1 / 2`) → Task 2 + Task 10 routing.
   - Deterministic ephemeral `__cc_N` IDs & lazy `data-id` injection → Task 1, Task 4, Task 5, Task 8, Task 10.
   - `dynamicStyleKeys` protection + `style={varRef}` wrapping → Task 4, Task 5, Task 12.
   - `detectedDynamicClasses` (`clsx(...)`) in `SelectorBar` + `<style>` / `globals.css` rules → Task 5, Task 12.
   - Derived CMS `useMemo`/`filter` data-flow trace + `propCmsMap` + surgical field rebind → Task 5, Task 7, Task 10, Task 12.
   - Live React inspector mount + `.map()` linked clone outlines + 60fps `patchCodeComponentLiveStyles` → Task 8, Task 9, Task 11, Task 12.
   - **`BottomToolbar` `Interact` toggle (preserving `Alt+Click` for agent chat)** → Task 9, Task 11, Task 13.
   - `ComponentBreadcrumb` `[Visual | Code]`, width presets, Reset State, Level 1 badge → Task 13.
   - Scope-safe structural reorder/move + Layers badges/drop guard → Task 6, Task 10, Task 14.
   - End-to-end verification + full build gate → Task 15.
2. **Parallel Safety Check:** Every task within Waves 1, 2, 3, and 4 owns a 100% disjoint file list; all cross-task imports flow strictly from earlier Waves (`Wave k` only imports `Wave < k`).
3. **Type Consistency Check:** All exported names (`assignCodeComponentElementIds`, `analyzeCodeComponentVisualMode`, `codeComponentInspectContextAtom`, `isVisualCodeComponentModeAtom`, `codeComponentInteractionModeAtom`, `updateCodeComponentStyleSurgical`, `checkStructuralMoveSafety`, `reorderCodeComponentNodeSurgical`, `rebindCodeComponentCmsFieldSurgical`, `mountCodeComponentInspector`, `setCodeComponentInteractMode`, `patchCodeComponentLiveStyles`) match verbatim across producer and consumer tasks.
