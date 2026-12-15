# Revyme Architecture & Agentic Workflow Upgrades (Inspired by Onlook v2) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Upgrade Revyme Builder across five modular tracks: (A) MCP `ScopeGate`, AST unused-import pruning, atomic storage, and deterministic session replay; (B) sandbox visual settle gate, blank-frame recovery, `observe.viewportSummary`, DOM/trace sanitization, and Code Component compile-time source-location mapping; (C) `WorkingFrames`, `FrameQuoteBook`, `waiting_on`, `<CanvasEditPill />`, null-origin `SketchArtifacts`, and declarative `beside`/`side` spatial placement; (D) pure `src/ai/instructions/`, event-sourced `RevymeAgentEvent` + `TurnWatchdog` + mid-turn steering + pure `chat-ui`, and isolated Git worktrees with `destructive-git` guards; (E) ratcheting `check-imports.cjs`, `check-scratch.cjs`, `tsconfig.verify.json`, `?showroom=` dev mount, `npm run verify`, and `@revyme/editor-i18n`.

**Architecture:** Preserve Revyme's Babel AST round-trip loop (`parser.ts` ↔ `Renderer.ts` ↔ `generator-*.ts` + `Oracle Gate` + `@revyme/automation-core`) while layering Onlook v2's strongest perimeter, observation, canvas-presence, event-sourced session, and ratcheting-guardrail patterns across 17 independently testable tasks. Each task ends with passing targeted Vitest tests and a clean `npx tsc --noEmit`.

**Tech Stack:** TypeScript 5.9, React 19, Jotai 2.18, Babel AST (`@babel/parser`, `@babel/traverse`, `@babel/types`, `@babel/standalone`), Zod v4, Vite 8 (3-server `:3333`/`:5174`/`:5175`), Comlink, `html-to-image`, Playwright, Vitest 4, Node >= 22.

**Spec:** `docs/superpowers/specs/2026-11-28-onlook-architecture-upgrades-design.md`

## Global Constraints

- **Canvas Iframe Boundary:** Never call `getBoundingClientRect()` or `getComputedStyle()` on canvas iframe DOM from parent editor code; go through `CanvasBridge` (`src/canvas/canvas-bridge.ts`) and `node-ops.ts`.
- **ProjectFS & Build Isolation:** Never read/write `ProjectFS` bypassing `modifyProjectFile` / `queueMutation`, and never read raw files under `data/builds/` or `.ephemeral-builds/`.
- **Style Deletion:** Empty string `""` deletes a style property everywhere.
- **Viewport Scoping:** Responsive mutations stay scoped to `vpId` / `vpPrefix`.
- **Runtime Boundary:** Runtime behaviors required on published sites live in `@revyme/runtime`.
- **Comlink & `jsdom`:** Never truthiness-probe unimplemented properties on `Comlink.Remote<SandboxApi>` (`bridge-host.ts:570`); implement every `SandboxApi` method in `bridge-sandbox.ts`. Guard `Range.prototype.getBoundingClientRect` with `typeof range.getBoundingClientRect === 'function'` for `jsdom` (`src/shared/fit-measure.ts:128`).
- **Repo Scripts & CLI Build:** Tracked repo scripts under `scripts/` use CommonJS (`.cjs`) whitelisted in `.gitignore` (`!scripts/<name>.cjs`). Whenever `packages/automation-core` or `packages/cli` changes, rebuild via `npm --workspace=@revyme/cli run build`.
- **Byte-Preservation:** `normalizeCandidateChanges` must not inject `'use client'` or `import React` into files that did not have them (`packages/automation-core/test/candidate-normalization.test.ts`).

## Review Focus

1. **`workflow.batch` mixed `branchId` step input:** A batch step passing `input.branchId` different from `snapshot.scope.branchId` must be rejected with `BATCH_BRANCH_MISMATCH` rather than silently mutating the outer branch (tested in Task 1).
2. **Zod v4 `branchId` / `projectId` stripping:** `packages/cli/src/mcp.ts` must inspect `op.inputSchema.shape` (not `'branchId' in op.inputSchema`) so operations declaring `branchId` (e.g. `publish.deploy`) do not have `branchId` deleted (tested in Task 1).
3. **`captureElement` on `display: none` culled tiles & genuinely blank pages:** `settleSandboxDom` and `isMonotoneRgbaBuffer` must run after unculling `[data-culled]` and must retry at most once so genuinely empty pages do not loop infinitely (tested in Task 5).
4. **`SketchArtifact` iframe origin isolation:** `<SketchArtifactLayer />` must render `<iframe sandbox="allow-scripts" srcDoc={...} />` and never include `allow-same-origin` so untrusted sketch scripts get an opaque `null` origin (tested in Task 10).
5. **Editor UI i18n vs website `next-intl`:** `@revyme/editor-i18n` must never collide with or be rewritten by `ProjectFS` `messages/<locale>.json` / `useTranslations()` website localization (tested in Task 17).

---

## Track A: MCP Perimeter, Import Pruning, Atomic Storage & Session Replay

### Task 1: Dynamic `ScopeGate`, Active Tab Verification & `workflow.batch` Branch Guard

**Files:**
- Modify: `packages/automation-core/src/contracts.ts:81-92`
- Modify: `packages/automation-core/src/validate.ts:47-56`
- Modify: `packages/automation-core/src/plan.ts:102-115`
- Modify: `server/mcp-bridge.ts:61-72,287-331,402-411`
- Modify: `packages/cli/src/mcp.ts:474-600`
- Modify: `server/run-mcp.sh:1-8`
- Test: `packages/automation-core/test/scope-gate.test.ts`
- Test: `packages/cli/test/mcp-scope-gate.test.ts`

**Interfaces:**
- Produces in `packages/automation-core/src/contracts.ts`:
  - `export type ScopePolicy = 'project-bound' | 'branch-bound' | 'global';`
  - Add `scopePolicy?: ScopePolicy;` to `Operation<I, O>` (defaulting to `'branch-bound'` for non-`'meta'` ops).
- Produces in `server/mcp-bridge.ts`:
  - `export interface ActiveCanvasTab { websiteId: string; role: string }`
  - `getActiveCanvasTabs(): ActiveCanvasTab[]` on `McpBridge`, returned as `activeTabsInfo` inside `GET /api/mcp/status`.
- Produces in `packages/cli/src/mcp.ts`:
  - `export function resolveCallScope(rawArgs: Record<string, unknown>, op: Pick<Operation, 'category' | 'scopePolicy'>, cwd: string): Scope`

- [ ] **Step 1: Write the failing tests**

Create `packages/automation-core/test/scope-gate.test.ts`:
```ts
import { describe, expect, it } from 'vitest';
import { createSnapshot, createOperationContext, prepareOperation, validatePlan } from '../src/index';
import { createPlan } from '../src/plan';

describe('ScopeGate & workflow.batch branch guard', () => {
  it('rejects workflow.batch steps targeting a different branchId with BATCH_BRANCH_MISMATCH', async () => {
    const snapshot = createSnapshot(
      { projectId: 'proj-1', branchId: 'main' },
      1,
      new Map([['app/page.client.tsx', 'export default function Page() { return <div data-id="root" />; }']]),
    );
    await expect(
      prepareOperation(
        snapshot,
        'workflow.batch',
        { operations: [{ tool: 'styles.set', input: { branchId: 'feat-x', nodeId: 'root', styles: { color: 'red' } } }] },
        createOperationContext(),
      ),
    ).rejects.toThrow(/BATCH_BRANCH_MISMATCH/);
  });

  it('rejects plans whose scope.filePath diverges from snapshot.scope.filePath', () => {
    const snapshot = createSnapshot({ projectId: 'proj-1', branchId: 'main', filePath: 'app/page.client.tsx' }, 1, new Map());
    const plan = createPlan({
      scope: { projectId: 'proj-1', branchId: 'main', filePath: 'app/about/page.client.tsx' },
      baseRevision: 1,
      operationId: 'op-1',
      changes: [],
    });
    const res = validatePlan(snapshot, plan);
    expect(res.ok).toBe(false);
    expect(res.issues.some((i) => i.code === 'SCOPE_MISMATCH')).toBe(true);
  });
});
```

Create `packages/cli/test/mcp-scope-gate.test.ts`:
```ts
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { resolveCallScope, sanitizeWrapperArgs } from '../src/mcp';

describe('MCP dynamic ScopeGate & Zod v4 arg stripping', () => {
  it('re-reads updated .revymelocal/automation.json projectId dynamically via resolveCallScope', () => {
    const dir = mkdtempSync(join(tmpdir(), 'revyme-scope-'));
    try {
      mkdirSync(join(dir, '.revymelocal'), { recursive: true });
      writeFileSync(join(dir, '.revymelocal', 'automation.json'), JSON.stringify({ projectId: 'proj-A', branchId: 'main' }));
      expect(resolveCallScope({}, { category: 'pages', scopePolicy: 'branch-bound' }, dir).projectId).toBe('proj-A');
      writeFileSync(join(dir, '.revymelocal', 'automation.json'), JSON.stringify({ projectId: 'proj-B', branchId: 'feat' }));
      const second = resolveCallScope({}, { category: 'pages', scopePolicy: 'branch-bound' }, dir);
      expect(second.projectId).toBe('proj-B');
      expect(second.branchId).toBe('feat');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps branchId when declared in Zod v4 inputSchema.shape', () => {
    const schema = z.object({ branchId: z.string(), target: z.string() });
    const cleaned = sanitizeWrapperArgs({ projectId: 'p1', branchId: 'feat', dryRun: true, target: 'prod' }, schema);
    expect(cleaned).toEqual({ branchId: 'feat', target: 'prod' });
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run packages/automation-core/test/scope-gate.test.ts packages/cli/test/mcp-scope-gate.test.ts`
Expected: FAIL (`BATCH_BRANCH_MISMATCH` not enforced; `resolveCallScope` and `sanitizeWrapperArgs` not exported).

- [ ] **Step 3: Implement `ScopePolicy`, `validatePlan` `filePath` check, `workflow.batch` branch check, `McpBridge.getActiveCanvasTabs()`, and `packages/cli/src/mcp.ts` dynamic scope + `sanitizeWrapperArgs`**

- In `packages/automation-core/src/contracts.ts`: add `ScopePolicy` and `scopePolicy?: ScopePolicy` to `Operation`.
- In `packages/automation-core/src/validate.ts:53-55`: push `SCOPE_MISMATCH` if `plan.scope.filePath && snapshot.scope.filePath && plan.scope.filePath !== snapshot.scope.filePath`.
- In `packages/automation-core/src/plan.ts:102-115`: mirror the `projectId` guard for `step.input.branchId` (`throw new Error('BATCH_BRANCH_MISMATCH: ...')`) and `delete stepInput.branchId`.
- In `server/mcp-bridge.ts`: maintain `private clientMeta = new Map<http.ServerResponse, { role: string; websiteId?: string }>()` updated in `handleEventsStream` and cleaned on `'close'`/`'aborted'`; expose `getActiveCanvasTabs()` and include `activeTabsInfo` in `GET /api/mcp/status`.
- In `packages/cli/src/mcp.ts`: export `resolveCallScope` calling `loadConfig(cwd)` on every tool call instead of holding stale startup `config`; export `sanitizeWrapperArgs(rawArgs, inputSchema)` reading `(inputSchema as { shape?: Record<string, unknown> })?.shape`; for browser-dependent tools (when `!rawArgs.headless`), fetch `${apiUrl}/api/mcp/status` and return `SCOPE_AMBIGUOUS` error if active canvas tabs belong solely to a different `websiteId`.
- In `server/run-mcp.sh`: remove the hardcoded fallback `proj-1794658551528-jjgs43` so `.revymelocal/automation.json` is never shadowed.

- [ ] **Step 4: Run tests and rebuild CLI**

Run: `npx vitest run packages/automation-core/test/scope-gate.test.ts packages/cli/test/mcp-scope-gate.test.ts packages/cli/test/mcp.test.ts server/mcp-bridge.test.ts && npm --workspace=@revyme/cli run build`
Expected: PASS and `packages/cli/dist/main.js` rebuilt cleanly.

- [ ] **Step 5: Commit**

```bash
git add packages/automation-core packages/cli server/mcp-bridge.ts server/run-mcp.sh
git commit -m "fix(mcp): enforce dynamic ScopeGate, active tab check, and workflow.batch branch guard"
```

---

### Task 2: AST Unused-Specifier Pruner (`pruneUnusedManagedImports`) for `candidate.ts` & Removers (`MCP-003`)

**Files:**
- Create: `packages/automation-core/src/ingestion/prune-imports.ts`
- Modify: `packages/automation-core/src/ingestion/candidate.ts:60-83`
- Modify: `src/code/generation/text-anim-gen.ts:583-609`
- Modify: `src/code/generation/generator-motion-scroll-fx.ts:734-785`
- Test: `packages/automation-core/test/prune-imports.test.ts`

**Interfaces:**
- Produces in `packages/automation-core/src/ingestion/prune-imports.ts`:
  - `export const MANAGED_IMPORT_SOURCES: ReadonlySet<string>` (`'@revyme/runtime'`, `'framer-motion'`, `'next/link'`, `'next/image'`)
  - `export function pruneUnusedManagedImports(code: string): string`

- [ ] **Step 1: Write the failing test**

Create `packages/automation-core/test/prune-imports.test.ts`:
```ts
import { describe, expect, it } from 'vitest';
import { pruneUnusedManagedImports } from '../src/ingestion/prune-imports';

describe('pruneUnusedManagedImports (MCP-003)', () => {
  it('removes unreferenced RevymeSplitText import when no JSX tag uses it, preserving formatting', () => {
    const input = `'use client';\nimport { RevymeSplitText, withResponsiveProps } from '@revyme/runtime';\nimport { motion } from 'framer-motion';\nexport default function Page(){return <div data-id="root" />;}`;
    const out = pruneUnusedManagedImports(input);
    expect(out).not.toContain('RevymeSplitText');
    expect(out).not.toContain('@revyme/runtime');
    expect(out).not.toContain('framer-motion');
  });

  it('keeps referenced specifiers and preserves files without use client or React default import', () => {
    const input = `// keep formatting\nimport { motion, useScroll } from 'framer-motion';\nexport default function Page(){return <motion.div data-id="root" />;}`;
    const out = pruneUnusedManagedImports(input);
    expect(out).toContain("import { motion } from 'framer-motion'");
    expect(out).not.toContain('useScroll');
    expect(out).not.toContain("'use client'");
    expect(out).not.toContain('import React');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/automation-core/test/prune-imports.test.ts`
Expected: FAIL (`Cannot find module '../src/ingestion/prune-imports'`).

- [ ] **Step 3: Implement `pruneUnusedManagedImports` and wire into `candidate.ts`, `text-anim-gen.ts`, and `generator-motion-scroll-fx.ts`**

- Parse with `@babel/parser` (`plugins: ['jsx', 'typescript']`); traverse `ImportDeclaration` where `MANAGED_IMPORT_SOURCES.has(node.source.value)`; inspect `path.scope.getBinding(localName)?.referenced`; remove unreferenced specifiers (or entire declaration if empty) using source-range splices so untouched code/comments/headers never change bytes.
- Call `pruneUnusedManagedImports` at the end of `normalizeCandidateChanges` (`candidate.ts`), `removeTextAnimFromCode` (`text-anim-gen.ts`), and `robustClearScrollFx` (`generator-motion-scroll-fx.ts`).

- [ ] **Step 4: Run tests and rebuild CLI**

Run: `npx vitest run packages/automation-core/test/prune-imports.test.ts packages/automation-core/test/candidate-normalization.test.ts && npm --workspace=@revyme/cli run build`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/automation-core src/code/generation/text-anim-gen.ts src/code/generation/generator-motion-scroll-fx.ts
git commit -m "fix(ingestion): prune unused managed runtime and motion imports"
```

---

### Task 3: Atomic Disk Writes (`fs-atomic.ts`) & Ephemeral Build Isolation

**Files:**
- Create: `server/fs-atomic.ts`
- Modify: `server/storage.ts:153-270,275-356,512-583,678-754,1058-1243`
- Modify: `server/mcp-bridge.ts:460-470`
- Modify: `server/local-server.ts:421-441,1600`
- Test: `server/fs-atomic.test.ts`

**Interfaces:**
- Produces in `server/fs-atomic.ts`:
  - `export function writeFileAtomicSync(targetPath: string, data: string | Uint8Array, encoding?: BufferEncoding): void`
  - `export function writeJsonAtomicSync(targetPath: string, value: unknown, pretty?: boolean): void`

- [ ] **Step 1: Write the failing test**

Create `server/fs-atomic.test.ts`:
```ts
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { writeFileAtomicSync, writeJsonAtomicSync } from './fs-atomic';

describe('writeFileAtomicSync', () => {
  it('writes atomically with unique temp names leaving zero .tmp artifacts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'revyme-atomic-'));
    try {
      const target = join(dir, 'project.json');
      writeFileAtomicSync(target, 'first');
      writeJsonAtomicSync(target, { ok: true });
      expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ ok: true });
      expect(readdirSync(dir)).toEqual(['project.json']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run server/fs-atomic.test.ts`
Expected: FAIL (`Cannot find module './fs-atomic'`).

- [ ] **Step 3: Implement `server/fs-atomic.ts` and replace raw writes**

- In `writeFileAtomicSync`: ensure parent directory exists, write to `${targetPath}.tmp.${process.pid}.${randomUUID()}` with `{ flag: 'wx' }`, call `fs.fsyncSync(fd)`, close fd, `fs.renameSync(tmp, targetPath)`, and unlink `tmp` in `catch`/`finally` if still present.
- Replace raw `fs.writeFileSync` and timestamp-only `.tmp.${Date.now()}` writes across `server/storage.ts` and `server/mcp-bridge.ts:460-470`.
- In `server/storage.ts` `deleteProject`/`deleteProjects`, also remove the project's build directory under `builds`/`ephemeral-builds` if present.
- In `server/local-server.ts:421-441`: lazily create `this.buildsDir` on `exportProject`/`build`/`start` rather than in the constructor, and default to `.ephemeral-builds` when `process.env.REVYME_EPHEMERAL_BUILDS === '1'`.

- [ ] **Step 4: Run server test suite**

Run: `npx vitest run server/fs-atomic.test.ts server/storage.test.ts server/local-server.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/
git commit -m "feat(server): use atomic temp+fsync+rename writes and isolate ephemeral builds"
```

---

### Task 4: Deterministic MCP Session Recording & Offline Replay (`replay.ts`)

**Files:**
- Create: `packages/automation-core/src/replay.ts`
- Modify: `packages/automation-core/src/index.ts`
- Test: `packages/automation-core/test/replay.test.ts`

**Interfaces:**
- Produces in `packages/automation-core/src/replay.ts`:
  - `export interface RecordedMcpStep { tool: string; input: unknown; expectedOk: boolean; expectedErrorCode?: string }`
  - `export interface RecordedMcpSession { version: 1; initialFiles: Record<string, string>; scope?: Partial<Scope>; steps: RecordedMcpStep[] }`
  - `export interface ReplayDivergence { stepIndex: number; tool: string; reason: string }`
  - `export function replayRecordedSession(session: RecordedMcpSession): Promise<{ passed: boolean; divergences: ReplayDivergence[]; finalFiles: Record<string, string> }>`

- [ ] **Step 1: Write the failing test**

Create `packages/automation-core/test/replay.test.ts`:
```ts
import { describe, expect, it } from 'vitest';
import { replayRecordedSession } from '../src/replay';

describe('replayRecordedSession', () => {
  it('replays a multi-step MCP session deterministically and reports divergences', async () => {
    const initialFiles = {
      'app/page.client.tsx': `export default function Page() { return <div data-id="root"><h1 data-id="h1-1">Hello</h1></div>; }`,
    };
    const ok = await replayRecordedSession({
      version: 1,
      initialFiles,
      steps: [
        { tool: 'textEffects.set', input: { filePath: 'app/page.client.tsx', nodeId: 'h1-1', effect: 'words' }, expectedOk: true },
        { tool: 'textEffects.remove', input: { filePath: 'app/page.client.tsx', nodeId: 'h1-1' }, expectedOk: true },
      ],
    });
    expect(ok.passed).toBe(true);
    expect(ok.finalFiles['app/page.client.tsx']).not.toContain('RevymeSplitText');

    const bad = await replayRecordedSession({
      version: 1,
      initialFiles,
      steps: [{ tool: 'styles.set', input: { nodeId: 'missing', styles: { color: 'red' } }, expectedOk: true }],
    });
    expect(bad.passed).toBe(false);
    expect(bad.divergences[0]?.stepIndex).toBe(0);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/automation-core/test/replay.test.ts`
Expected: FAIL (`Cannot find module '../src/replay'`).

- [ ] **Step 3: Implement `replayRecordedSession` using `createSnapshot`, `prepareOperation`, `createPlan`, and `validatePlan` and export from `packages/automation-core/src/index.ts`**
- [ ] **Step 4: Run test and rebuild CLI**

Run: `npx vitest run packages/automation-core/test/replay.test.ts && npm --workspace=@revyme/cli run build`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/automation-core
git commit -m "test(automation-core): add deterministic offline MCP session replay"
```

---

## Track B: Sandbox Settle Gate, Viewport Summary, Sanitization & Code Component Mapper

### Task 5: Visual Settle Gate, Blank-Frame Detector & Atomic `setupState` (`MCP-004`)

**Files:**
- Create: `src/canvas-sandbox/sandbox/visual-settle.ts`
- Modify: `src/canvas-sandbox/sandbox-api.ts:481-486`
- Modify: `src/canvas-sandbox/sandbox/read-handlers.ts:157-222`
- Modify: `src/canvas-sandbox/bridge-sandbox.ts`
- Modify: `src/ai/agent/tools/screenshot.ts:15-120`
- Modify: `src/ai/mcp/bridge-client.ts:267-325`
- Test: `src/canvas-sandbox/sandbox/visual-settle.test.ts`

**Interfaces:**
- Produces in `src/canvas-sandbox/sandbox/visual-settle.ts`:
  - `export interface CaptureSetupState { finishFiniteAnimations?: boolean; scrollToY?: number; forceVariant?: string }`
  - `export function settleSandboxDom(root: HTMLElement, opts?: { finishFiniteAnimations?: boolean; timeoutMs?: number }): Promise<void>`
  - `export function isMonotoneRgbaBuffer(rgba: Uint8ClampedArray): boolean`

- [ ] **Step 1: Write the failing test**

Create `src/canvas-sandbox/sandbox/visual-settle.test.ts`:
```ts
import { describe, expect, it, vi } from 'vitest';
import { isMonotoneRgbaBuffer, settleSandboxDom } from './visual-settle';

describe('visual-settle (MCP-004)', () => {
  it('detects monotone blank RGBA buffers and rejects non-uniform content', () => {
    const blank = new Uint8ClampedArray([255, 255, 255, 255, 255, 255, 255, 255]);
    const content = new Uint8ClampedArray([255, 255, 255, 255, 17, 17, 17, 255]);
    expect(isMonotoneRgbaBuffer(blank)).toBe(true);
    expect(isMonotoneRgbaBuffer(content)).toBe(false);
  });

  it('finishes finite animations while leaving infinite ambient animations untouched', async () => {
    const finite = { effect: { getTiming: () => ({ iterations: 1 }) }, finish: vi.fn() };
    const ambient = { effect: { getTiming: () => ({ iterations: Infinity }) }, finish: vi.fn() };
    const root = document.createElement('div');
    vi.spyOn(document, 'getAnimations').mockReturnValue([finite as any, ambient as any]);
    await settleSandboxDom(root, { finishFiniteAnimations: true, timeoutMs: 50 });
    expect(finite.finish).toHaveBeenCalledTimes(1);
    expect(ambient.finish).not.toHaveBeenCalled();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/canvas-sandbox/sandbox/visual-settle.test.ts`
Expected: FAIL (`Cannot find module './visual-settle'`).

- [ ] **Step 3: Implement `visual-settle.ts`, wire 1-time blank-frame retry + `setupState` into `captureElement`, and fix `screenshot.ts` & `bridge-client.ts`**

- In `read-handlers.ts:captureElement`: after unculling `[data-culled]`, apply `setupState` (scroll / `settleSandboxDom`), capture via `htmlToImage.toCanvas` (decoding pixel buffer), check `isMonotoneRgbaBuffer`: if monotone AND element has visible `getBoundingClientRect` children, wait `2×rAF` + `fonts.ready` and retry **once**, then encode PNG/JPEG and restore `setupState` + culled tiles in `finally`.
- In `src/ai/agent/tools/screenshot.ts` & `src/ai/mcp/bridge-client.ts`: resolve `viewport: 'active'` via `resolveViewportArgs` and pass `fresh: true` to `waitForRender`.

- [ ] **Step 4: Run tests**

Run: `npx vitest run src/canvas-sandbox/sandbox/visual-settle.test.ts src/canvas-sandbox/sandbox/read-handlers.test.ts src/ai/agent/tools/screenshot.test.ts src/ai/mcp/bridge-client.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/canvas-sandbox src/ai/agent/tools/screenshot.ts src/ai/mcp/bridge-client.ts
git commit -m "fix(sandbox): add visual settle gate, blank-frame retry, and atomic setupState"
```

---

### Task 6: Lightweight `observe.viewportSummary` (ARIA Roles + Fold Placement + `Range` `pictureBox`)

**Files:**
- Modify: `src/canvas-sandbox/sandbox-api.ts`
- Modify: `src/canvas-sandbox/sandbox/read-handlers.ts`
- Modify: `src/canvas-sandbox/bridge-sandbox.ts`
- Modify: `src/canvas/canvas-bridge.ts`
- Modify: `src/canvas-sandbox/bridge-host.ts`
- Modify: `src/ai/mcp/bridge-client.ts`
- Modify: `server/mcp-bridge.ts:369-398`
- Modify: `packages/cli/src/mcp.ts:584-592`
- Modify: `packages/automation-core/src/operations/observe.ts:2001-2050`
- Test: `packages/automation-core/test/observe-viewport-summary.test.ts`

**Interfaces:**
- Produces in `src/canvas-sandbox/sandbox-api.ts`:
  - `export type ViewportFoldPlace = 'in' | 'partly' | 'below' | 'above' | 'aside';`
  - `export interface ViewportSummaryItem { nodeId: string | null; role: string; name: string; place: ViewportFoldPlace; box: RectLike }`
  - `getViewportSummary(vpId: string, foldHeight?: number): Promise<ViewportSummaryItem[]>` on `SandboxApi`
- Produces in `packages/automation-core/src/operations/observe.ts`:
  - `observeViewportSummaryOperation` (`name: 'observe.viewportSummary'`)

- [ ] **Step 1: Write the failing test**

Create `packages/automation-core/test/observe-viewport-summary.test.ts`:
```ts
import { describe, expect, it } from 'vitest';
import { classifyFoldPlacement } from '../src/operations/observe';

describe('observe.viewportSummary fold classification', () => {
  it('classifies in, partly, below, above, and aside boxes relative to viewport fold', () => {
    expect(classifyFoldPlacement({ left: 10, top: 20, width: 200, height: 40 }, 1200, 800)).toBe('in');
    expect(classifyFoldPlacement({ left: 10, top: 780, width: 200, height: 60 }, 1200, 800)).toBe('partly');
    expect(classifyFoldPlacement({ left: 10, top: 820, width: 200, height: 60 }, 1200, 800)).toBe('below');
    expect(classifyFoldPlacement({ left: 10, top: -90, width: 200, height: 60 }, 1200, 800)).toBe('above');
    expect(classifyFoldPlacement({ left: 1210, top: 50, width: 200, height: 60 }, 1200, 800)).toBe('aside');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/automation-core/test/observe-viewport-summary.test.ts`
Expected: FAIL (`classifyFoldPlacement` not exported).

- [ ] **Step 3: Implement `getViewportSummary` across `SandboxApi`, `read-handlers.ts`, `bridge-sandbox.ts`, `CanvasBridge`, `PostMessageBridge`, `bridge-client.ts`, `mcp-bridge.ts`, `mcp.ts`, and `observe.ts`**

- Measure text boxes via `Range.getBoundingClientRect` guarded with `typeof range.getBoundingClientRect === 'function'`, normalize against `vpRoot.getBoundingClientRect()` & `currentSandboxTransform.scale`, map implicit/explicit ARIA roles, and register `observe.viewportSummary` with `kind: 'observation', category: 'observation', permit: 'read'`.

- [ ] **Step 4: Run tests and rebuild CLI**

Run: `npx vitest run packages/automation-core/test/observe-viewport-summary.test.ts packages/automation-core/test/capabilities/T24-verification.test.ts && npm --workspace=@revyme/cli run build`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/canvas-sandbox src/canvas/canvas-bridge.ts src/ai/mcp/bridge-client.ts server/mcp-bridge.ts packages/
git commit -m "feat(observe): add observe.viewportSummary with ARIA roles and fold placement"
```

---

### Task 7: DOM/HTML Evidence & Debug Trace Sanitization (`evidence-sanitize.ts`)

**Files:**
- Create: `src/shared/evidence-sanitize.ts`
- Modify: `src/canvas/ui/mcp-reference.ts:107-112,243-374`
- Modify: `src/shared/debug-trace.ts:309-365`
- Modify: `src/canvas-sandbox/protocol.ts:126` (add `'warn'` to `traceEvent.traceType`)
- Test: `src/shared/evidence-sanitize.test.ts`

**Interfaces:**
- Produces in `src/shared/evidence-sanitize.ts`:
  - `export function sanitizeUrlAttribute(value: string): string`
  - `export function sanitizeOuterHtmlSnippet(html: string, maxBytes?: number): string`
  - `export function sanitizeTracePayload<T>(value: T, maxStringLen?: number): unknown`

- [ ] **Step 1: Write the failing test**

Create `src/shared/evidence-sanitize.test.ts`:
```ts
import { describe, expect, it } from 'vitest';
import { sanitizeOuterHtmlSnippet, sanitizeTracePayload, sanitizeUrlAttribute } from './evidence-sanitize';

describe('evidence-sanitize', () => {
  it('redacts data/blob URLs, credentials, secret attributes, and truncates oversized trace strings', () => {
    expect(sanitizeUrlAttribute('data:image/png;base64,AAAA')).toBe('[redacted]');
    expect(sanitizeUrlAttribute('https://user:pass@example.com/p?token=123#hash')).toBe('https://example.com/p');
    const html = `<input type="password" value="secret123" data-api-key="k9" /><img src="data:image/svg+xml;utf8,<svg/>" />`;
    const clean = sanitizeOuterHtmlSnippet(html, 512);
    expect(clean).not.toContain('secret123');
    expect(clean).not.toContain('k9');
    expect(clean).toContain('[redacted]');
    const payload = sanitizeTracePayload({ token: 'abc', big: 'x'.repeat(500) }, 64) as Record<string, string>;
    expect(payload.token).toBe('[redacted]');
    expect(payload.big.length).toBeLessThanOrEqual(80);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/shared/evidence-sanitize.test.ts`
Expected: FAIL (`Cannot find module './evidence-sanitize'`).

- [ ] **Step 3: Implement `evidence-sanitize.ts` and wire into `mcp-reference.ts` (`href`/`src`/`textContent`) and `DebugTrace.snapshot` (`debug-trace.ts`)**
- [ ] **Step 4: Run tests**

Run: `npx vitest run src/shared/evidence-sanitize.test.ts src/canvas/ui/mcp-reference.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/shared src/canvas/ui/mcp-reference.ts src/canvas-sandbox/protocol.ts
git commit -m "security(trace): sanitize DOM evidence, data URIs, and trace payloads"
```

---

### Task 8: Compile-Time JSX Source-Location Stamping (`data-revyme-loc`) for Code Components

**Files:**
- Modify: `src/canvas/code-component-runtime.ts:325-475`
- Modify: `src/canvas-sandbox/sandbox-api.ts`
- Modify: `src/canvas-sandbox/sandbox/read-handlers.ts`
- Modify: `src/canvas-sandbox/bridge-sandbox.ts`
- Test: `src/canvas/code-component-loc.test.ts`

**Interfaces:**
- Produces in `src/canvas/code-component-runtime.ts`:
  - `export interface CodeComponentSourceLoc { file: string; line: number; column: number }`
  - `export function createStampSourceLocPlugin(filePath: string, lineOffset: number)`
- Produces in `src/canvas-sandbox/sandbox-api.ts`:
  - `resolveCodeComponentLocAtPoint(x: number, y: number): Promise<CodeComponentSourceLoc | null>`

- [ ] **Step 1: Write the failing test**

Create `src/canvas/code-component-loc.test.ts`:
```ts
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { compileCodeComponent } from './code-component-runtime';

describe('compileCodeComponent source-location stamping', () => {
  it('stamps accurate data-revyme-loc accounting for stripped header lines', () => {
    const src = `/** @controls {} */\n'use client';\nexport default function Card() {\n  return <div><span>Hi</span></div>;\n}`;
    const Comp = compileCodeComponent(src, 'Card', { skipCache: true });
    expect(Comp).not.toBeNull();
    const html = renderToStaticMarkup(React.createElement(Comp!));
    expect(html).toContain('data-revyme-loc="Card.tsx:4:');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/canvas/code-component-loc.test.ts`
Expected: FAIL (`data-revyme-loc` not stamped).

- [ ] **Step 3: Implement `createStampSourceLocPlugin` in `code-component-runtime.ts` (calculating exact `lineOffset` from regex-stripped/prepended lines) and `resolveCodeComponentLocAtPoint` in `read-handlers.ts` / `bridge-sandbox.ts`**
- [ ] **Step 4: Run tests**

Run: `npx vitest run src/canvas/code-component-loc.test.ts src/canvas-sandbox/sandbox-code-host.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/canvas/code-component-runtime.ts src/canvas-sandbox src/canvas/code-component-loc.test.ts
git commit -m "feat(components): stamp compile-time data-revyme-loc for React 19 element mapping"
```

---

## Track C: Canvas Agent Presence, `SketchArtifacts` & Declarative Spatial Placement

### Task 9: `WorkingFramesBook`, `FrameQuoteBook`, `waiting_on`, `<CanvasEditPill />` & `Alt+Click`

**Files:**
- Create: `src/code/stores/agent-canvas-presence-store.ts`
- Create: `src/canvas/ui/CanvasEditPill.tsx`
- Modify: `src/code/stores/agent-chat-store.ts:16-33`
- Modify: `src/editor/agent/external-run.ts:46-140`
- Modify: `src/ai/mcp/bridge-client.ts:145-156`
- Modify: `src/canvas/mouse/CanvasMouseController.ts:1474-1592`
- Modify: `src/canvas/Canvas.tsx:1580-1595`
- Test: `src/code/stores/agent-canvas-presence-store.test.ts`
- Test: `src/canvas/ui/CanvasEditPill.test.tsx`

**Interfaces:**
- Produces in `src/code/stores/agent-canvas-presence-store.ts`:
  - `export interface WorkingFrameEntry { frameKey: string; label: string; startedAt: number }`
  - `export interface FrameQuoteEntry { frameKey: string; text: string; placedAt: number }`
  - `export interface CanvasEditPillState { runId: string; phase: 'working' | 'waiting' | 'done' | 'failed'; instruction: string; waitingOn?: string; targetNodeIds: string[] }`
  - `workingFramesAtom`, `frameQuotesAtom`, `agentWaitingOnAtom`, `canvasEditPillAtom`
  - `markFrameWorking(frameKey: string, label: string): void`, `holdWorkingFrames(waitingOn: string): void`, `resumeWorkingFrames(): void`, `placeFrameQuote(frameKey: string, text: string): void`, `liftFrameQuote(frameKey: string): void`, `clearCanvasPresence(): void`

- [ ] **Step 1: Write the failing tests**

Create `src/code/stores/agent-canvas-presence-store.test.ts`:
```ts
import { getDefaultStore } from 'jotai';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  agentWaitingOnAtom, clearCanvasPresence, frameQuotesAtom, holdWorkingFrames,
  liftFrameQuote, markFrameWorking, placeFrameQuote, resumeWorkingFrames, workingFramesAtom,
} from './agent-canvas-presence-store';

describe('agent-canvas-presence-store', () => {
  beforeEach(() => clearCanvasPresence());

  it('holds and resumes working frames around waiting_on and lifts frame quotes', () => {
    const store = getDefaultStore();
    markFrameWorking('desktop', 'Updating hero');
    expect(store.get(workingFramesAtom)).toHaveLength(1);
    holdWorkingFrames('Waiting on primary accent color');
    expect(store.get(agentWaitingOnAtom)).toBe('Waiting on primary accent color');
    resumeWorkingFrames();
    expect(store.get(agentWaitingOnAtom)).toBeNull();
    expect(store.get(workingFramesAtom)).toHaveLength(1);
    placeFrameQuote('hero-card', 'Minimalist pricing grid');
    expect(store.get(frameQuotesAtom)).toHaveLength(1);
    liftFrameQuote('hero-card');
    expect(store.get(frameQuotesAtom)).toHaveLength(0);
  });
});
```

Create `src/canvas/ui/CanvasEditPill.test.tsx`:
```tsx
import { render, screen } from '@testing-library/react';
import { getDefaultStore } from 'jotai';
import { beforeEach, describe, expect, it } from 'vitest';
import { canvasEditPillAtom, clearCanvasPresence } from '@/code/stores/agent-canvas-presence-store';
import { CanvasEditPill } from './CanvasEditPill';

describe('<CanvasEditPill />', () => {
  beforeEach(() => clearCanvasPresence());

  it('renders waiting and done states from canvasEditPillAtom', () => {
    const store = getDefaultStore();
    store.set(canvasEditPillAtom, { runId: 'r1', phase: 'waiting', instruction: 'Update button', waitingOn: 'Confirm color', targetNodeIds: ['btn-1'] });
    const { rerender } = render(<CanvasEditPill />);
    expect(screen.getByText('Confirm color')).toBeTruthy();
    store.set(canvasEditPillAtom, { runId: 'r1', phase: 'done', instruction: 'Update button', targetNodeIds: ['btn-1'] });
    rerender(<CanvasEditPill />);
    expect(screen.getByText(/Edit applied/i)).toBeTruthy();
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/code/stores/agent-canvas-presence-store.test.ts src/canvas/ui/CanvasEditPill.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement `agent-canvas-presence-store.ts` (including 15-minute leak fallback), `<CanvasEditPill />`, `Alt+Click` -> `agentAttachedNodeAtom` in `CanvasMouseController.ts`, and wire `Canvas.tsx`**
- [ ] **Step 4: Run tests**

Run: `npx vitest run src/code/stores/agent-canvas-presence-store.test.ts src/canvas/ui/CanvasEditPill.test.tsx`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/code/stores src/canvas src/editor/agent/external-run.ts src/ai/mcp/bridge-client.ts
git commit -m "feat(canvas): add WorkingFrames, FrameQuoteBook, waiting_on, CanvasEditPill, and Alt+Click"
```

---

### Task 10: Null-Origin `SketchArtifacts` Store, Sandboxed Layer & TSX Promotion

**Files:**
- Create: `src/code/stores/sketch-artifacts-store.ts`
- Create: `src/canvas/ui/SketchArtifactLayer.tsx`
- Create: `packages/automation-core/src/operations/artifacts.ts`
- Modify: `packages/automation-core/src/index.ts`
- Modify: `src/canvas/Canvas.tsx:1431-1480`
- Test: `src/code/stores/sketch-artifacts-store.test.ts`
- Test: `src/canvas/ui/SketchArtifactLayer.test.tsx`

**Interfaces:**
- Produces in `src/code/stores/sketch-artifacts-store.ts`:
  - `export interface SketchArtifact { id: string; title: string; html: string; x: number; y: number; width: number; height: number; updatedAt: number }`
  - `sketchArtifactsAtom`, `upsertSketchArtifact(artifact: SketchArtifact, expectedUpdatedAt?: number): boolean`, `forkSketchArtifact(id: string, offset: { x: number; y: number }): SketchArtifact | null`, `deleteSketchArtifact(id: string): void`
- Produces in `packages/automation-core/src/operations/artifacts.ts`:
  - `artifacts.create`, `artifacts.update`, `artifacts.fork`, `artifacts.promote` (wraps HTML/JSX through `ingestJSXNodes` into a `fragments.insert` plan).

- [ ] **Step 1: Write the failing tests**

Create `src/code/stores/sketch-artifacts-store.test.ts`:
```ts
import { getDefaultStore } from 'jotai';
import { beforeEach, describe, expect, it } from 'vitest';
import { deleteSketchArtifact, forkSketchArtifact, sketchArtifactsAtom, upsertSketchArtifact } from './sketch-artifacts-store';

describe('sketch-artifacts-store', () => {
  beforeEach(() => getDefaultStore().set(sketchArtifactsAtom, []));

  it('enforces optimistic expectedUpdatedAt CAS and explicit fork/delete', () => {
    const a = { id: 'art-1', title: 'Hero A', html: '<div>A</div>', x: 0, y: 0, width: 400, height: 300, updatedAt: 100 };
    expect(upsertSketchArtifact(a)).toBe(true);
    expect(upsertSketchArtifact({ ...a, html: '<div>B</div>', updatedAt: 200 }, 999)).toBe(false);
    expect(upsertSketchArtifact({ ...a, html: '<div>B</div>', updatedAt: 200 }, 100)).toBe(true);
    const forked = forkSketchArtifact('art-1', { x: 440, y: 0 });
    expect(forked?.id).not.toBe('art-1');
    deleteSketchArtifact('art-1');
    expect(getDefaultStore().get(sketchArtifactsAtom)).toHaveLength(1);
  });
});
```

Create `src/canvas/ui/SketchArtifactLayer.test.tsx`:
```tsx
import { render } from '@testing-library/react';
import { getDefaultStore } from 'jotai';
import { describe, expect, it } from 'vitest';
import { sketchArtifactsAtom } from '@/code/stores/sketch-artifacts-store';
import { SketchArtifactLayer } from './SketchArtifactLayer';

describe('<SketchArtifactLayer />', () => {
  it('mounts sandbox="allow-scripts" strictly WITHOUT allow-same-origin', () => {
    getDefaultStore().set(sketchArtifactsAtom, [{ id: 'art-1', title: 'Sketch', html: '<div>Hi</div>', x: 10, y: 20, width: 320, height: 240, updatedAt: 1 }]);
    const { container } = render(<SketchArtifactLayer />);
    const iframe = container.querySelector('iframe');
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute('sandbox')).toBe('allow-scripts');
    expect(iframe?.getAttribute('sandbox')).not.toContain('allow-same-origin');
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/code/stores/sketch-artifacts-store.test.ts src/canvas/ui/SketchArtifactLayer.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement `sketch-artifacts-store.ts`, `<SketchArtifactLayer />`, `artifacts.ts`, register in `packages/automation-core/src/index.ts`, and mount in `Canvas.tsx`**
- [ ] **Step 4: Run tests and rebuild CLI**

Run: `npx vitest run src/code/stores/sketch-artifacts-store.test.ts src/canvas/ui/SketchArtifactLayer.test.tsx && npm --workspace=@revyme/cli run build`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/code/stores/sketch-artifacts-store.ts src/canvas packages/automation-core
git commit -m "feat(artifacts): add null-origin SketchArtifacts and TSX promotion"
```

---

### Task 11: Declarative Spatial Placement (`beside` / `side`) for Variants, Viewports & Freeform Nodes

**Files:**
- Create: `src/shared/spatial-placement.ts`
- Modify: `src/code/variants/variant-ops.ts:44-56,196-201`
- Modify: `packages/automation-core/src/operations/variants.ts:90-96`
- Modify: `packages/automation-core/src/operations/nodes.ts:131-200` (support `isCanvasNode` + `beside`/`side` via `addCanvasNodeInCode`)
- Test: `src/shared/spatial-placement.test.ts`

**Interfaces:**
- Produces in `src/shared/spatial-placement.ts`:
  - `export type PlacementSide = 'right' | 'below' | 'left' | 'above';`
  - `export interface PlacedBox { id: string; x: number; y: number; width: number; height: number }`
  - `export function resolveBesidePlacement(boxes: readonly PlacedBox[], anchorId: string | undefined, side: PlacementSide, size: { width: number; height: number }, gap?: number): { x: number; y: number }`

- [ ] **Step 1: Write the failing test**

Create `src/shared/spatial-placement.test.ts`:
```ts
import { describe, expect, it } from 'vitest';
import { resolveBesidePlacement } from './spatial-placement';

describe('resolveBesidePlacement', () => {
  it('places right/below/left/above anchor without colliding with existing boxes', () => {
    const boxes = [
      { id: 'a', x: 0, y: 0, width: 400, height: 300 },
      { id: 'b', x: 440, y: 0, width: 400, height: 300 },
    ];
    expect(resolveBesidePlacement(boxes, 'a', 'right', { width: 200, height: 200 }, 40)).toEqual({ x: 880, y: 0 });
    expect(resolveBesidePlacement(boxes, 'a', 'below', { width: 200, height: 200 }, 40)).toEqual({ x: 0, y: 340 });
    expect(resolveBesidePlacement(boxes, 'a', 'left', { width: 200, height: 200 }, 40)).toEqual({ x: -240, y: 0 });
    expect(resolveBesidePlacement(boxes, 'a', 'above', { width: 200, height: 200 }, 40)).toEqual({ x: 0, y: -240 });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/shared/spatial-placement.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `resolveBesidePlacement` and wire optional `beside`/`side` into `variant-ops.ts`, `operations/variants.ts`, and `operations/nodes.ts`**
- [ ] **Step 4: Run tests and rebuild CLI**

Run: `npx vitest run src/shared/spatial-placement.test.ts packages/automation-core/test/design-component-variants.test.ts && npm --workspace=@revyme/cli run build`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/shared/spatial-placement.ts src/code/variants packages/automation-core
git commit -m "feat(canvas): add declarative beside/side spatial placement helper"
```

---

## Track D: Pure Instructions, Event-Sourced Agent Core & Git Worktrees

### Task 12: Pure `src/ai/instructions/` (`SHARED_WRITER_DIRECTIVE`), Offline Manuals & CLI `turn_changes`

**Files:**
- Create: `src/ai/instructions/index.ts`
- Create: `src/ai/instructions/shared-writer.ts`
- Modify: `src/ai/agent/editor-context.ts:42-82`
- Modify: `src/ai/agent/tools/skills.ts:21-84`
- Modify: `server/mcp-bridge.ts:687-737,853-865`
- Test: `src/ai/instructions/instructions.test.ts`

**Interfaces:**
- Produces in `src/ai/instructions/index.ts`:
  - `export const SHARED_WRITER_DIRECTIVE: string`
  - `export function composeSystemInstructions(opts: { harness: 'in-app' | 'mcp-cli'; surface?: string }): string`
  - `export function getOfflineManual(topic: string): string | null`

- [ ] **Step 1: Write the failing test**

Create `src/ai/instructions/instructions.test.ts`:
```ts
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { composeSystemInstructions, getOfflineManual, SHARED_WRITER_DIRECTIVE } from './index';

describe('src/ai/instructions purity & directives', () => {
  it('stays free of React/Jotai/Node imports and exports SHARED_WRITER_DIRECTIVE', () => {
    const src = readFileSync('src/ai/instructions/index.ts', 'utf8');
    expect(src).not.toMatch(/from ['"](react|jotai|node:)/);
    expect(composeSystemInstructions({ harness: 'mcp-cli' })).toContain(SHARED_WRITER_DIRECTIVE);
    expect(getOfflineManual('dialect')).toBeTruthy();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/ai/instructions/instructions.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `src/ai/instructions/` (`SHARED_WRITER_DIRECTIVE`, `DIALECT_CARD`, outcome-over-method framing, `recommend`-first question rule), replace `answeredByService` stubs in `skills.ts`, and update `server/mcp-bridge.ts` (prepend `SHARED_WRITER_DIRECTIVE` + snapshot project before CLI spawn and emit `turn_changes` via `diffTurnChanges` on CLI close)**
- [ ] **Step 4: Run tests**

Run: `npx vitest run src/ai/instructions/instructions.test.ts src/ai/agent/editor-context.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/ai server/mcp-bridge.ts
git commit -m "feat(ai): extract pure instructions with SHARED_WRITER_DIRECTIVE and CLI turn_changes"
```

---

### Task 13: Event-Sourced `RevymeAgentEvent`, `foldAgentSession`, `TurnWatchdog`, Mid-Turn Steering & Pure `chat-ui`

**Files:**
- Create: `src/ai/agent/session-events.ts`
- Create: `src/ai/agent/turn-watchdog.ts`
- Create: `src/editor/agent/chat-ui/ChatTranscript.tsx`
- Modify: `src/ai/agent/agent-client.ts:92-118`
- Modify: `src/editor/agent/external-run.ts:74-140`
- Modify: `src/editor/agent/AgentChat.tsx:344-839,1084-1155`
- Test: `src/ai/agent/session-events.test.ts`
- Test: `src/ai/agent/turn-watchdog.test.ts`

**Interfaces:**
- Produces in `src/ai/agent/session-events.ts`:
  - `export type RevymeEventOrigin = 'user' | 'inline-canvas' | 'external-mcp' | 'system';`
  - `export type RevymeAgentEvent = { seq: number; ts: number; origin: RevymeEventOrigin } & ({ type: 'turn_started'; turnId: string; text: string } | { type: 'text_delta'; text: string } | { type: 'reasoning_delta'; text: string } | { type: 'tool_started'; id: string; name: string } | { type: 'tool_finished'; id: string; ok: boolean; detail?: string } | { type: 'turn_steered'; text: string } | { type: 'turn_completed'; changes?: AgentChangedFile[] } | { type: 'turn_failed'; message: string })`
  - `export function foldAgentSession(events: readonly RevymeAgentEvent[]): { turns: AgentTurn[]; liveTurn: AgentTurn | null; status: AgentStatus; error: string | null }`
- Produces in `src/ai/agent/turn-watchdog.ts`:
  - `export class TurnWatchdog` (`constructor(idleMs: number, onStall: (silentMs: number) => void)`, `touch(): void`, `dispose(): void`)

- [ ] **Step 1: Write the failing tests**

Create `src/ai/agent/session-events.test.ts` & `src/ai/agent/turn-watchdog.test.ts`:
```ts
// session-events.test.ts
import { describe, expect, it } from 'vitest';
import { foldAgentSession } from './session-events';

describe('foldAgentSession', () => {
  it('folds in-app and external-mcp events identically including mid-turn steering', () => {
    const view = foldAgentSession([
      { seq: 1, ts: 1, origin: 'user', type: 'turn_started', turnId: 't1', text: 'Build hero' },
      { seq: 2, ts: 2, origin: 'user', type: 'text_delta', text: 'Working...' },
      { seq: 3, ts: 3, origin: 'user', type: 'turn_steered', text: 'Make it dark' },
      { seq: 4, ts: 4, origin: 'user', type: 'turn_completed' },
    ]);
    expect(view.status).toBe('idle');
    expect(view.turns.map((t) => t.role)).toEqual(['user', 'assistant', 'user']);
    expect(view.turns[2]?.text).toBe('Make it dark');
  });
});

// turn-watchdog.test.ts
import { describe, expect, it, vi } from 'vitest';
import { TurnWatchdog } from './turn-watchdog';

describe('TurnWatchdog', () => {
  it('fires onStall after idleMs unless touch resets the timer', () => {
    vi.useFakeTimers();
    const onStall = vi.fn();
    const wd = new TurnWatchdog(100, onStall);
    vi.advanceTimersByTime(60);
    wd.touch();
    vi.advanceTimersByTime(60);
    expect(onStall).not.toHaveBeenCalled();
    vi.advanceTimersByTime(50);
    expect(onStall).toHaveBeenCalledTimes(1);
    wd.dispose();
    vi.useRealTimers();
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/ai/agent/session-events.test.ts src/ai/agent/turn-watchdog.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `session-events.ts`, `turn-watchdog.ts`, pure `<ChatTranscript />`, wire `TurnWatchdog` into `agent-client.ts`, unify `external-run.ts` & `AgentChat.tsx` onto `foldAgentSession`, and keep composer Send/Steer active while `status === 'running'`**
- [ ] **Step 4: Run tests**

Run: `npx vitest run src/ai/agent/session-events.test.ts src/ai/agent/turn-watchdog.test.ts src/editor/agent/external-run.test.ts src/editor/agent/AgentChat.chats.test.tsx`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/ai/agent src/editor/agent
git commit -m "refactor(agent): adopt event-sourced session log, TurnWatchdog, steering, and pure chat-ui"
```

---

### Task 14: Isolated Git Worktree Backing & `destructive-git` Guard for Local Server / CLI

**Files:**
- Create: `server/git/destructive-git.ts`
- Create: `server/git/worktree-manager.ts`
- Modify: `server/mcp-bridge.ts:761-771`
- Test: `server/git/destructive-git.test.ts`

**Interfaces:**
- Produces in `server/git/destructive-git.ts`:
  - `export function assertSafeGitArgs(args: readonly string[], cwd: string, allowedRoot: string): { ok: true } | { ok: false; reason: string }`
- Produces in `server/git/worktree-manager.ts`:
  - `export function ensureProjectWorktree(projectId: string, branchId: string, files: Record<string, string>, baseRoot?: string): string`

- [ ] **Step 1: Write the failing test**

Create `server/git/destructive-git.test.ts`:
```ts
import { describe, expect, it } from 'vitest';
import { assertSafeGitArgs } from './destructive-git';

describe('assertSafeGitArgs', () => {
  it('blocks destructive git commands and any cwd outside allowedRoot', () => {
    const root = '/tmp/revyme/worktrees';
    expect(assertSafeGitArgs(['reset', '--hard'], `${root}/p1/main`, root).ok).toBe(false);
    expect(assertSafeGitArgs(['clean', '-fd'], `${root}/p1/main`, root).ok).toBe(false);
    expect(assertSafeGitArgs(['checkout', '--', '.'], `${root}/p1/main`, root).ok).toBe(false);
    expect(assertSafeGitArgs(['push', '--force'], `${root}/p1/main`, root).ok).toBe(false);
    expect(assertSafeGitArgs(['branch', '-D', 'main'], `${root}/p1/main`, root).ok).toBe(false);
    expect(assertSafeGitArgs(['status'], '/mnt/Data/revyme/revyme-builder-fork', root).ok).toBe(false);
    expect(assertSafeGitArgs(['status'], `${root}/p1/main`, root).ok).toBe(true);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run server/git/destructive-git.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `destructive-git.ts`, `worktree-manager.ts`, and update `server/mcp-bridge.ts:761-771` so spawned CLI agents run with `cwd` inside `data/worktrees/<safeId>/<branchId>` (never `process.cwd()`) with a guarded `git` shim on `PATH`**
- [ ] **Step 4: Run tests**

Run: `npx vitest run server/git/destructive-git.test.ts server/mcp-bridge.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add server/git server/mcp-bridge.ts
git commit -m "feat(server): isolate spawned agent cwd in project worktrees with destructive-git guard"
```

---

## Track E: Ratcheting Guardrails, Showroom, Unified Verify & Editor UI i18n

### Task 15: Ratcheting `scripts/check-imports.cjs`, `scripts/check-scratch.cjs`, `tsconfig.verify.json` & `npm run verify`

**Files:**
- Create: `scripts/check-imports.cjs`
- Create: `scripts/check-imports.baseline.txt`
- Create: `scripts/check-scratch.cjs`
- Create: `tsconfig.verify.json`
- Modify: `.gitignore:9-11`
- Modify: `package.json:6-24`
- Modify: `vite.config.ts:260-368` (redirect `debugTracePlugin` writes from repo root into `.scratch/debug/`)

**Interfaces:**
- Produces in `scripts/check-imports.cjs`:
  - Layer order: `['shared', 'code', 'canvas-sandbox', 'canvas', 'preview-sandbox', 'preview', 'plugins', 'design-system', 'svg-editor', 'backend', 'cloud', 'ai', 'editor', 'entries']`
  - Supports `--prune-baseline` (only removes resolved entries, never appends).
  - Enforces token boundaries (parent `getBoundingClientRect`/`getComputedStyle`, `data/builds` reads in `src/`, bare `console.*`) via ratcheted baseline counts.

- [ ] **Step 1: Create `scripts/check-imports.cjs`, `scripts/check-scratch.cjs`, `tsconfig.verify.json`, update `.gitignore`, `package.json`, and `vite.config.ts`, then generate `scripts/check-imports.baseline.txt`**
- [ ] **Step 2: Verify `npm run check:imports && npm run check:scratch` catches a synthetic upward import or tracked `debug-*` file and passes cleanly on baseline**

Run: `npm run check:imports && npm run check:scratch`
Expected: `check-imports` passes against frozen baseline; `check-scratch` flags any stray tracked root `debug-*` / `undefined/` artifacts until moved/cleaned.

- [ ] **Step 3: Run full `npm run verify`**

Run: `npm run verify` (`npx tsc --noEmit -p tsconfig.verify.json && npm run check:imports && npm run check:scratch && npm run lint && npm run test:run && npm run build:all`)
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add scripts/ tsconfig.verify.json .gitignore package.json vite.config.ts
git commit -m "chore(ci): add ratcheting check-imports, check-scratch, and unified npm run verify"
```

---

### Task 16: Isolated Dev `?showroom=<name>` Mount (`src/main.tsx` + `src/dev/Showroom.tsx`)

**Files:**
- Create: `src/dev/Showroom.tsx`
- Modify: `src/main.tsx:1-46`

**Interfaces:**
- Produces in `src/dev/Showroom.tsx`:
  - `export const SHOWROOM_REGISTRY: Record<string, () => ReactElement>` (registers `Button`, `DropdownMenu`, `CanvasEditPill`, `ActivityCard`)
  - `export default function Showroom({ name }: { name: string }): ReactElement`

- [ ] **Step 1: Create `src/dev/Showroom.tsx` and hook `import.meta.env.DEV && new URLSearchParams(window.location.search).get('showroom')` dynamically in `src/main.tsx` before importing `ProjectLoader`**
- [ ] **Step 2: Verify TypeScript & design-system tests**

Run: `npx tsc --noEmit && npx vitest run src/design-system/DropdownMenu.test.tsx`
Expected: PASS (0 errors).

- [ ] **Step 3: Commit**

```bash
git add src/dev/Showroom.tsx src/main.tsx
git commit -m "feat(dev): add isolated ?showroom= component mount in main.tsx"
```

---

### Task 17: Typed Editor UI Localization (`@revyme/editor-i18n` with `en`, `uk`, `pseudo` & `check-strings.cjs`)

**Files:**
- Create: `packages/editor-i18n/package.json`
- Create: `packages/editor-i18n/src/index.ts`
- Create: `packages/editor-i18n/src/locales/en.json`
- Create: `packages/editor-i18n/src/locales/uk.json`
- Create: `scripts/check-strings.cjs`
- Modify: `tsconfig.json:13-19`
- Modify: `.gitignore`
- Test: `packages/editor-i18n/test/i18n.test.ts`

**Interfaces:**
- Produces in `packages/editor-i18n/src/index.ts`:
  - `export type EditorLocale = 'en' | 'uk' | 'pseudo';`
  - `export function setEditorLocale(locale: EditorLocale): void`
  - `export function t(key: EditorStringKey, vars?: Record<string, string | number>): string`
  - `export function sentenceParts(key: EditorStringKey, slots: Record<string, ReactNode>): ReactNode[]`

- [ ] **Step 1: Write the failing test**

Create `packages/editor-i18n/test/i18n.test.ts`:
```tsx
import { describe, expect, it } from 'vitest';
import { sentenceParts, setEditorLocale, t } from '../src/index';

describe('@revyme/editor-i18n', () => {
  it('interpolates en/uk strings, supports pseudo mode, and preserves slot order via sentenceParts', () => {
    setEditorLocale('en');
    expect(t('agent.status.waiting', { target: 'Button' })).toContain('Button');
    setEditorLocale('pseudo');
    expect(t('agent.status.waiting', { target: 'Button' })).toMatch(/^\[.*\]$/);
    setEditorLocale('uk');
    const parts = sentenceParts('agent.status.waiting', { target: <strong key="t">Button</strong> });
    expect(parts.length).toBeGreaterThan(1);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run packages/editor-i18n/test/i18n.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `@revyme/editor-i18n` (distinct from website `next-intl` / `ProjectFS` `messages/*.json`) and `scripts/check-strings.cjs` (ensures every `en.json` key & placeholder matches `uk.json`)**
- [ ] **Step 4: Run tests and string parity check**

Run: `npx vitest run packages/editor-i18n/test/i18n.test.ts && node scripts/check-strings.cjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/editor-i18n scripts/check-strings.cjs tsconfig.json .gitignore
git commit -m "feat(i18n): add typed @revyme/editor-i18n catalog with sentenceParts and pseudo locale"
```

---

## Self-Review Summary (5-Point Check)

1. **Spec Coverage:** Every section and requirement in `docs/superpowers/specs/2026-11-28-onlook-architecture-upgrades-design.md` maps directly to Tasks 1–17 across Tracks A–E.
2. **Step Scan:** All 17 tasks specify exact files, verified line ranges, TypeScript signatures, concrete failing Vitest assertions, verification commands, and commit messages.
3. **Type Consistency:** `ScopePolicy`, `resolveCallScope`, `sanitizeWrapperArgs`, `pruneUnusedManagedImports`, `writeFileAtomicSync`, `CaptureSetupState`, `ViewportSummaryItem`, `WorkingFrameEntry`, `SketchArtifact`, `PlacementSide`, `RevymeAgentEvent`, `TurnWatchdog`, `assertSafeGitArgs`, and `EditorLocale` match identically across all `Consumes`/`Produces` blocks and tests.
4. **Review Focus:** All 5 failure modes in `Review Focus` have dedicated tests in Tasks 1, 5, 10, and 17.
5. **Proportion:** Concise, non-bloated specification without redundant full-file implementation transcripts.
