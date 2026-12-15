# Revyme Architecture & Agentic Workflow Upgrades (Inspired by Onlook v2) — Design Specification

**Date:** 2026-11-28  
**Target Repository:** `/mnt/Data/revyme/revyme-builder-fork`  
**Reference Architecture:** Onlook v2 (`@studio/app`)

---

## 1. Intent & Why

Revyme Builder already provides an industry-leading **AST Round-Trip Visual IDE** (60fps direct canvas manipulation, interactive variants, Framer Motion physics, typed CMS, `next-intl` localization, and 280+ headless/MCP operations in `@revyme/automation-core`). However, live production sessions (`MCP_ERRORS_JOURNAL.md` `MCP-001`..`MCP-013`) and codebase audits across Revyme's 2,593 files exposed structural gaps where Onlook v2 excels:

1. **Perimeter & Storage Safety:** Cached startup `projectId` (`MCP-001`), missing nested `branchId` checks (`MCP-002`), Zod v4 `.shape` stripping bugs in `packages/cli/src/mcp.ts`, dangling `@revyme/runtime` imports (`MCP-003`), non-atomic `fs.writeFileSync` calls in `server/storage.ts`, and CLI agents spawned with `cwd: process.cwd()` (`server/mcp-bridge.ts:768`) inside the builder repository itself.
2. **Visual Observation Reliability:** Synchronous `renderComplete` firing before Code Components, fonts, and images settle (`MCP-004` blank screenshots), `viewport: 'active'` resolution bugs in `screenshot.ts`, heavy AST dumps lacking lightweight viewport/fold role visibility, unsanitized `data:` URIs/secrets in traces, and opaque black-box Code Component DOM in React 19 (which removed `_debugSource`).
3. **Canvas-Native Agent UX & Creative Freedom:** Lack of live per-frame agent presence (`WorkingFrames`, `waiting_on`, `FrameQuoteBook`), missing `Alt+Click` wiring, creative friction when every exploratory AI concept must immediately pass the strict `Oracle Gate` (`check-file.ts`) instead of sketching in an isolated `SketchArtifact`, and manual pixel math for variant/freeform placement.
4. **Session & Codebase Scalability:** Duplicated imperative streaming state across `AgentChat.tsx` (1,163 lines) and `external-run.ts`, scattered system instructions lacking a `SHARED_WRITER_DIRECTIVE` or offline manuals, missing `turn_changes` diffs on local CLI runs, upward layer violations (`code → canvas`, `code → editor`, `canvas → editor`) with no automated ratchet, root scratch pollution (`debug-trace.json`), and hardcoded English editor chrome.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- Eliminate cross-project/cross-branch MCP leaks, dangling runtime imports, blank screenshots, and builder-repo `cwd` hazards.
- Add canvas-native agent presence (`WorkingFrames`, `waiting_on`, `FrameQuoteBook`, `CanvasEditPill`), null-origin `SketchArtifacts` with one-click promotion to canonical Revyme TSX, and declarative `beside`/`side` spatial placement.
- Unify agent sessions on an append-only `RevymeAgentEvent` log with `foldAgentSession`, `TurnWatchdog`, mid-turn steering, pure `chat-ui` components, and pure `src/ai/instructions/`.
- Back local project branches with real isolated Git worktrees guarded by a shell/git destructive-command parser.
- Lock architectural boundaries permanently with ratcheting `scripts/check-imports.cjs`, `scripts/check-scratch.cjs`, `tsconfig.verify.json`, an isolated `?showroom=` dev mount, deterministic MCP session replay, and `@revyme/editor-i18n` (with `en`, `uk`, and `pseudo` locales).

### Non-Goals
- Replacing Revyme's Babel AST round-trip loop (`parser.ts` ↔ `Renderer.ts` ↔ `generator-*.ts` + `Oracle Gate`) for canonical pages and Design Components.
- Migrating Revyme from a web/multi-Vite architecture into an Electron-only desktop shell.
- Refactoring all 205 existing `console.*` calls or all 34 existing upward layer imports in one shot (ratcheting baselines freeze current counts and allow only downward movement).

### Anti-Goals (Failure Conditions Even If Tests Pass)
- Breaking byte-preservation on untouched headers during candidate normalization (`candidate-normalization.test.ts` must continue passing without injecting `'use client'` or `import React` on minimal files).
- Mounting `SketchArtifact` iframes with `allow-same-origin` (which would expose parent `localStorage` and `:3333` APIs to untrusted sketch scripts).
- Confusing `@revyme/editor-i18n` (editor chrome localization) with `next-intl` (user-authored website localization stored inside `ProjectFS`).

---

## 3. Constraints (From `AGENTS.md` & Codebase Audit)

1. **Five Core Invariants (`AGENTS.md`):**
   - Never touch canvas iframe DOM directly from parent editor code; go through `CanvasBridge` (`src/canvas/canvas-bridge.ts`) and `node-ops.ts`.
   - Never read/write `ProjectFS` bypassing `modifyProjectFile` / `queueMutation`, and never read raw build artifacts.
   - Empty string `""` deletes a style property everywhere.
   - Responsive mutations stay scoped to `vpId` / `vpPrefix`.
   - Runtime behaviors required on published sites live in `@revyme/runtime`.
2. **Comlink & `jsdom` Constraints:**
   - Never truthiness-probe unimplemented properties on `Comlink.Remote<SandboxApi>` (`bridge-host.ts:570`); every `SandboxApi` method must be implemented in `bridge-sandbox.ts`.
   - Guard `Range.prototype.getBoundingClientRect` with `typeof range.getBoundingClientRect === 'function'` because `jsdom` does not implement it (`fit-measure.ts:128`).
3. **Repository Script & Build Conventions:**
   - Tracked repository scripts under `scripts/` use zero-transpile CommonJS (`.cjs`) explicitly whitelisted in `.gitignore` (`!scripts/<name>.cjs`).
   - Whenever `packages/automation-core` or `packages/cli` changes, rebuild the CLI bundle via `npm --workspace=@revyme/cli run build` (`packages/cli/dist/main.js`).

---

## 4. Approaches Considered

1. **Approach A — Full Onlook Transplant (Replace `Renderer.ts` + `Oracle` with `next dev` webviews everywhere):**
   - *Trade-off:* Drops AST maintenance but destroys Revyme's 60fps direct manipulation, visual variant state machines, and instant serverless browser editing. **Rejected.**
2. **Approach B — Big-Bang Monolithic Rewrite:**
   - *Trade-off:* Rewrites stores, chat, MCP, and lint rules in one coupled branch; high regression risk across 500+ test suites. **Rejected.**
3. **Approach C (Selected) — Modular Five-Track Hybrid Upgrade:**
   - Preserves Revyme's AST round-trip core while layering Onlook's strongest architectural patterns across **five independently shippable, self-testing tracks** (Track A: MCP/Scope/Storage/Replay → Track B: Sandbox Settle/Inspection/Sanitizer/Mapper → Track C: Canvas Presence/Sketch Artifacts/Spatial Placement → Track D: Instructions/Event-Sourced Agent/Git Worktrees → Track E: Ratcheting Guardrails/Showroom/Editor i18n).

---

## 5. Architecture Overview by Track

- **Track A (Tasks 1–4):** Enforces `ScopePolicy` + dynamic config reload + live tab `websiteId` verification across `mcp.ts`, `mcp-bridge.ts`, and `workflow.batch`; adds AST binding-based `pruneUnusedManagedImports`; upgrades `server/storage.ts` to `fs-atomic` (`pid + uuid` + `fsync` + `rename`) with `.ephemeral-builds` isolation; adds `replay.ts` in `@revyme/automation-core`.
- **Track B (Tasks 5–8):** Adds `visual-settle.ts` (`settleSandboxDom`, `isMonotoneRgbaBuffer` blank-frame retry, `CaptureSetupState`), fixes `screenshot.ts` `'active'` viewport & `fresh: true` epoch checks, implements `observe.viewportSummary` (ARIA role + fold placement + `Range` `pictureBox`), adds `evidence-sanitize.ts`, and adds compile-time JSX source-location stamping (`data-revyme-loc`) in `compileCodeComponent` for React 19 inner-element inspection.
- **Track C (Tasks 9–11):** Adds `WorkingFramesBook` + `FrameQuoteBook` + `waiting_on` + `<CanvasEditPill />` + `Alt+Click` handler; adds workspace-level null-origin `<SketchArtifactLayer />` + `artifacts.*` MCP ops (`expectedUpdatedAt` CAS + one-click `promoteToFragment`); adds `resolveBesidePlacement` (`beside`, `side`) for variants, viewports, and freeform `canvasNodes`.
- **Track D (Tasks 12–14):** Consolidates pure `src/ai/instructions/` (`SHARED_WRITER_DIRECTIVE`, offline manuals for `skills.ts`, CLI `turn_changes` diffing); introduces `RevymeAgentEvent` + `foldAgentSession` + `TurnWatchdog` + mid-turn steering + pure `src/editor/agent/chat-ui/`; adds `server/git/destructive-git.ts` + `worktree-manager.ts` and isolates spawned CLI agents away from `process.cwd()`.
- **Track E (Tasks 15–17):** Adds ratcheting `scripts/check-imports.cjs`, `scripts/check-scratch.cjs`, `tsconfig.verify.json`, `.scratch/debug/` trace output redirection, `?showroom=` fast dev mount in `src/main.tsx`, unified `npm run verify`, and `@revyme/editor-i18n` (`t()`, `sentenceParts()`, `check-strings.cjs`, `en`/`uk`/`pseudo`).
