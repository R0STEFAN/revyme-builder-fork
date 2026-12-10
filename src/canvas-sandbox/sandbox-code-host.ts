// sandbox-code-host.ts — Code component host for the sandbox iframe.
// Compiles and mounts Code components on canvas elements inside the iframe.
// Uses the same compilation pipeline as the parent's code-component-runtime.ts.
//
// Two source paths the parent can send via the bridge:
//   - TSX source string  → Babel-compile in-iframe via `compileCodeComponent`
//   - CDN URL (https://) → native dynamic `import(url)` inside the iframe,
//     with a small in-iframe cache so the same URL only loads once. Mirrors
//     the parent's `cdn-component-cache.ts` but lives in the sandbox so the
//     loaded React component shares the iframe's React instance (postMessage
//     can't ship live components across the boundary). The bundle's nested
//     URL imports resolve recursively via the browser's native ESM loader —
//     same model as the reference's `a hosted CDN` recursion.

import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MotionConfig } from 'framer-motion';
import { compileCodeComponent } from '@/canvas/code-component-runtime';
import { buildSlotChildren } from '@/canvas/slot-children';
import { emitRectAndCornersForElement, scheduleRemeasureAllRects } from './sandbox/rect-emit';
import { emitAllMeasures } from './sandbox/measure';
import { emit } from './sandbox/sandbox-state';
import { isSandboxDragSettling } from './sandbox-dnd-host';
import { trace } from '@/shared/debug-trace';
import { coerceScalar } from '@/code/values/value-eval';
import { elementSvgScope } from '@/shared/svg-id-scope';
import { isFitSize } from '@/shared/constants';
import { parseCodeComponentLayoutMeta } from '@/code/components/controls-parser';
import { toKebab } from '@/shared/css-utils';

/**
 * Build the inner React element for a mounted code component, threading any
 * connected SLOT children (shipped from the parent as a `__slotChildren`
 * prop) through as real React `children`. Without this, slot-bearing
 * components (LensBox, …) render empty on the canvas even though the
 * connected canvas node exists. See `slot-children.ts`.
 */
function makeInner(
  Component: React.ComponentType<any>,
  props: Record<string, any>,
  vpWidth: number,
  preview = false,
): React.ReactElement {
  const { __slotChildren, ...rest } = props;
  const kids = Array.isArray(__slotChildren)
    ? buildSlotChildren(__slotChildren, {
        compileComponent: (codeOrUrl: string, name: string) => {
          if (codeOrUrl.startsWith('http://') || codeOrUrl.startsWith('https://')) {
            return getCdnComponent(codeOrUrl);
          }
          return compileCodeComponent(codeOrUrl, name, { previewMode: preview });
        },
        vpWidth,
      })
    : [];
  return React.createElement(Component, { ...rest, __canvasViewportWidth: vpWidth }, ...kids);
}

// Sentinel transition for CDN-mounted components on the canvas. Motion
// respects `MotionConfig.transition` as the DEFAULT — every motion.*
// inside the loaded bundle (including its `layout={true}` FLIP animations
// and `variants` transitions) skips animation when wrapped in this. Live
// preview / production keeps full animations because that path doesn't
// go through the canvas sandbox at all.
const NO_ANIMATION_TRANSITION = { duration: 0, type: 'tween' as const };

/** True when `code` is a CDN URL (vs. inline TSX source). Cheap startsWith
 *  check, same one used elsewhere in the URL-vs-source branching. */
function isCdnUrl(code: string): boolean {
  return code.startsWith('http://') || code.startsWith('https://');
}

/** True when `code` is a vector-set / icon-set component source. Its instance
 *  compiles to a `motion.div` with `layout={true}` (flowing in via `...rest`),
 *  so framer-motion's layout-FLIP projection re-acquires the box and ANIMATES
 *  every size change — making a resize visibly tween to its new size instead of
 *  snapping. The `if (!name) return master;` line is unique to the icon-set
 *  instance branch (same marker `upgradeVectorSetInstanceBranch` keys on). */
export function isVectorSetSource(code: string): boolean {
  // `scoped(master)` is the current shape (per-mount svg id scoping); the bare
  // `master` form is every file written before it.
  return code.includes('  if (!name) return master;')
    || code.includes('  if (!name) return scoped(master);');
}

/** Suppress framer-motion animation on the CANVAS for CDN imports AND vector
 *  sets: both should snap (resize / variant-switch) while editing. The live
 *  preview / production render bypasses this sandbox entirely, so real
 *  animations are untouched there. */
export function disableCanvasAnimations(code: string): boolean {
  return isCdnUrl(code) || isVectorSetSource(code);
}

/** True when the user set an explicit value for `axis` on the instance
 *  via `node.styles` (forwarded as `props.style` by `extractCodeComponentProps`).
 *  Treats an empty string the same as missing so a `width: ''` clear
 *  also turns OFF the size-baking loop (matches the project's
 *  empty-string-removes-property convention).
 *
 *  Used by `mountCodeComponent` and `reRenderWithCurrentSize` to decide
 *  whether the wrapper drives the inner render's size (user-dim path:
 *  drag-resize live feedback) or the inner's natural source-baked size
 *  drives the wrapper (no-dim path: freshly-pasted CDN component
 *  rendering at its authored size). */
function hasUserDim(style: any, axis: 'width' | 'height'): boolean {
  if (!style || typeof style !== 'object') return false;
  const v = style[axis];
  if (v == null || v === '') return false;
  const s = String(v).trim();
  // Intrinsic dimensions and percentage/viewport units must remain fluid.
  // Feeding the measured wrapper size back as pixels creates a ResizeObserver
  // growth loop or freezes responsive 100% widths.
  return !isFitSize(s) && !s.endsWith('%') && !s.endsWith('vw') && !s.endsWith('vh');
}

function isFluidHeightCode(code: string): boolean {
  if (isCdnUrl(code)) return false;
  const meta = parseCodeComponentLayoutMeta(code);
  return meta.isSection || meta.height === 'auto' || meta.height === 'fit-content';
}

function applyFluidWrapperSizing(
  container: HTMLElement,
  code: string,
  style: any,
  hasExplicitHeight: boolean,
): void {
  const rawH = style && typeof style === 'object' ? String(style.height ?? '').trim() : '';
  const fluidStyleHeight = rawH === 'auto' || rawH === 'fit-content';
  if (!hasExplicitHeight && (fluidStyleHeight || isFluidHeightCode(code))) {
    if (rawH === 'fit-content') {
      container.style.height = 'fit-content';
    } else if (container.style.height && /^\d+(?:\.\d+)?px$/.test(container.style.height)) {
      container.style.height = 'auto';
    }
    if (!style?.minHeight && container.style.minHeight === '40px') {
      container.style.minHeight = '';
    }
  }
}

// ─── In-iframe CDN component cache ─────────────────────────────────────────
// Keyed by URL. Values: the loaded React component (after dynamic-import
// resolves). Pending URLs sit in `_pending` while their import is in flight
// to coalesce concurrent mountCodeComponent calls for the same URL into one
// network request.
const _cdnComponents = new Map<string, React.ComponentType<any>>();
const _cdnPending = new Map<string, Promise<React.ComponentType<any> | null>>();

// Mount calls that arrived while their URL was still loading. Replayed when
// the URL resolves so the user doesn't have to wait for the next render-
// complete cycle from the parent (which would be triggered by user
// interaction, not automatic). Stored by URL since multiple mounts can be
// waiting on the same dependency (e.g. five `<MeshGradient />` instances).
interface PendingMount {
  contentRoot: HTMLElement;
  nodeId: string;
  code: string;
  props: Record<string, any>;
  vpWidth: number;
}
const _pendingMountsByUrl = new Map<string, PendingMount[]>();

function getCdnComponent(url: string): React.ComponentType<any> | null {
  return _cdnComponents.get(url) ?? null;
}

function loadCdnComponent(url: string): Promise<React.ComponentType<any> | null> {
  if (_cdnComponents.has(url)) return Promise.resolve(_cdnComponents.get(url)!);
  const existing = _cdnPending.get(url);
  if (existing) return existing;
  const promise = import(/* @vite-ignore */ url)
    .then((mod) => {
      const Component = (mod && (mod.default ?? mod)) as React.ComponentType<any>;
      _cdnComponents.set(url, Component);
      _cdnPending.delete(url);
      trace.action('sandbox-cdn:loaded', { url });
      // Replay any mount calls that arrived while we were loading.
      const queued = _pendingMountsByUrl.get(url) ?? [];
      _pendingMountsByUrl.delete(url);
      for (const m of queued) {
        try {
          mountCodeComponent(m.contentRoot, m.nodeId, m.code, m.props, m.vpWidth);
        } catch (err) {
          trace.error('sandbox-cdn:replay-mount-failed', { nodeId: m.nodeId, url, error: err instanceof Error ? err.message : String(err) });
        }
      }
      // Same event name as the parent's cdn-component-cache for parity —
      // anyone listening on the iframe window can react.
      window.dispatchEvent(new CustomEvent('revyme:cdn-component-loaded', { detail: { url } }));
      return Component;
    })
    .catch((err) => {
      _cdnPending.delete(url);
      _pendingMountsByUrl.delete(url);
      trace.error('sandbox-cdn:load-failed', { url, error: err instanceof Error ? err.message : String(err) });
      return null;
    });
  _cdnPending.set(url, promise);
  return promise;
}

function queuePendingMount(url: string, mount: PendingMount): void {
  const list = _pendingMountsByUrl.get(url);
  if (list) list.push(mount);
  else _pendingMountsByUrl.set(url, [mount]);
}

interface MountedComponent {
  root: Root;
  /** The unprefixed data-id of the source node (shared across viewport replicas). */
  nodeId: string;
  /** The prefixed data-node-id of THIS specific container (e.g. "tablet-MatrixRain-..."). */
  containerNodeId: string;
  /** The actual DOM container — held so the ResizeObserver can re-read its size on tick. */
  container: HTMLElement;
  Component: React.ComponentType<any>;
  props: Record<string, any>;
  vpWidth: number;
  /** Hash of the code string that this root was compiled from. Lets us
   *  detect when the user edited the master file and we need to recompile,
   *  vs. when the parent is just re-sending the same code (which is the
   *  common case during the parent's retry loop / render-complete fanout). */
  codeHash: string;
  /** Whether this root was compiled for PREVIEW. A canvas-still root and a
   *  live one are different compilations of the same file (`useStaticCanvas`
   *  answers differently), so a toggle has to re-mount, not re-render. */
  preview: boolean;
  /** Hash of the last props we rendered with — used by `mountCodeComponent`
   *  to dedupe identical re-mount requests so we don't tear down the React
   *  root and cancel any in-flight requestAnimationFrame / WebGL setup. */
  propsHash: string;
  /**
   * Watches the container's bounding box during canvas resize. ResizeManager
   * patches inline width/height directly via the bridge (`domOnly: true`)
   * which bypasses `nodes` atom — so the parent host never re-fires
   * `mountCodeComponent` mid-drag. Without this observer the inner React
   * component would only see the new size on mouseup (when the mutation
   * queue finally flushes). With it, every size change re-renders the React
   * tree using fresh `style.width / style.height` props so components like
   * GlitchText (which reads `props.style.width`) snap to the dragged size live.
   */
  resizeObserver: ResizeObserver | null;
  /** Last (width, height) we rendered with — guards against ResizeObserver
   *  storms where the size hasn't actually changed (sub-pixel jitter). */
  lastRenderedSize: { w: number; h: number };
  /** True iff the user set explicit width/height on the instance via
   *  `node.styles` (passed through `extractCodeComponentProps` → `props.style`).
   *  When false (e.g. a freshly-pasted CDN component with no
   *  dimensions), `reRenderWithCurrentSize` MUST NOT inject the
   *  wrapper's offsetWidth/offsetHeight back into the component's
   *  style — doing so locks the inner render to the wrapper's tiny
   *  minWidth/minHeight fallback (100×40) on the very first
   *  ResizeObserver tick, which fires BEFORE React commits the
   *  initial render. The bundle's `...style` spread then propagates
   *  that 100×40 forward forever, while pieces inside the component
   *  with their own absolute positioning visibly overflow the
   *  wrapper. With this flag false, we let the inner render at its
   *  natural source-baked size and the wrapper auto-sizes to fit
   *  (position: absolute + no width/height = shrink-to-content). */
  hasUserDims: { width: boolean; height: boolean };
  /** Cleanup for the container's inline `[data-prop]` dblclick listener + active edit session. */
  cleanupPropEditor?: () => void;
}

/**
 * Attach a double-click inline `contentEditable="plaintext-only"` editor on
 * `[data-prop]` elements inside a mounted Code Component container.
 * Commits on `blur` or `Enter`, cancels on `Escape`, and emits `codeComponentPropEdit`.
 */
function attachDataPropInlineEditor(container: HTMLElement, nodeId: string): () => void {
  let activeCleanup: (() => void) | null = null;

  const onDblClick = (event: MouseEvent): void => {
    const rawTarget = event.target as Node | null;
    const targetEl = rawTarget instanceof Element ? rawTarget : rawTarget?.parentElement ?? null;
    const propEl = targetEl?.closest?.('[data-prop]') as HTMLElement | null;
    if (!propEl || !container.contains(propEl)) return;
    if (propEl.dataset.revymePropEditing === 'true') return;

    const propPath = propEl.getAttribute('data-prop')?.trim() ?? '';
    if (!propPath) return;

    event.stopPropagation();
    activeCleanup?.();

    const originalText = propEl.textContent ?? '';
    const prevContentEditable = propEl.getAttribute('contenteditable');
    propEl.dataset.revymePropEditing = 'true';
    try { propEl.contentEditable = 'plaintext-only'; } catch { /* jsdom fallback */ }
    if (propEl.getAttribute('contenteditable') !== 'plaintext-only') {
      propEl.setAttribute('contenteditable', 'plaintext-only');
    }

    propEl.focus();
    try {
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(propEl);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    } catch { /* selection APIs can be limited in headless/jsdom */ }

    let finished = false;
    const teardown = (): void => {
      propEl.removeEventListener('keydown', onKeyDown);
      propEl.removeEventListener('blur', onBlur);
      delete propEl.dataset.revymePropEditing;
      if (prevContentEditable === null) propEl.removeAttribute('contenteditable');
      else propEl.setAttribute('contenteditable', prevContentEditable);
      if (activeCleanup === abort) activeCleanup = null;
    };

    const commit = (): void => {
      if (finished) return;
      finished = true;
      const nextValue = propEl.textContent ?? '';
      teardown();
      if (nextValue !== originalText) {
        trace.action('sandbox-code-host:data-prop-commit', { nodeId, propPath });
        emit({ type: 'codeComponentPropEdit', nodeId, propPath, value: nextValue });
      }
    };

    const cancel = (): void => {
      if (finished) return;
      finished = true;
      propEl.textContent = originalText;
      teardown();
      propEl.blur();
      trace.action('sandbox-code-host:data-prop-cancel', { nodeId, propPath });
    };

    const abort = (): void => {
      if (finished) return;
      finished = true;
      teardown();
    };

    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        commit();
        propEl.blur();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        cancel();
      }
    };

    const onBlur = (): void => {
      commit();
    };

    activeCleanup = abort;
    propEl.addEventListener('keydown', onKeyDown);
    propEl.addEventListener('blur', onBlur);
  };

  container.addEventListener('dblclick', onDblClick);
  return () => {
    container.removeEventListener('dblclick', onDblClick);
    activeCleanup?.();
  };
}

/**
 * Mounted roots keyed by the prefixed `data-node-id`, NOT the unprefixed
 * `data-id`. A single dropped code component renders as N containers (one
 * per visible viewport: desktop, tablet, mobile, ...) — each gets its own
 * React root so they animate independently. Without this keying, only the
 * first viewport's replica would mount and the others stayed empty.
 */
const mounted = new Map<string, MountedComponent>();

/** Cheap stable hash of a props object — good enough for change detection. */
function hashProps(props: Record<string, any>, vpWidth: number): string {
  return JSON.stringify(props) + '|' + vpWidth;
}

/** A component master renders ONE [data-viewport] tile per variant, but
 *  `mountCodeComponent` is called once with the default-branch props. A code-
 *  component INSTANCE inside the master carries its per-variant style branches
 *  in `props.__variantStyles` (the parser's `conditionalStyles` map — shape
 *  `{ width: { 'variant-1': '542px', default: '430px' }, … }`). Resolve the
 *  branch for THIS container's variant — its viewport id (`data-viewport`);
 *  primary / unknown ids fall back to the `default` branch — and bake it into
 *  `props.style`, then drop `__variantStyles` so it never reaches the component.
 *  Without this every tile mounts at the default size and a vector-set's inner
 *  svg renders wrong on non-default variants. */
// framer-motion transform props that the canvas CONTAINER owns (so the inner
// mount must not also resolve them — see resolveVariantProps).
const MOTION_TRANSFORM_STYLE_PROPS = new Set([
  'rotate', 'rotateX', 'rotateY', 'rotateZ',
  'scale', 'scaleX', 'scaleY',
  'skewX', 'skewY', 'x', 'y', 'z', 'transformPerspective',
]);

export function resolveVariantProps(props: Record<string, any>, variant: string | null): Record<string, any> {
  const vs = props.__variantStyles as Record<string, Record<string, string>> | undefined;
  const vp = props.__variantProps as Record<string, Record<string, string>> | undefined;
  if (!vs && !vp) return props;
  const { __variantStyles, __variantProps, ...rest } = props;
  // Pick the branch for this tile's variant; primary / unknown ids fall back to
  // the `default` branch (then the value already on the element).
  const pick = (branches: Record<string, string>, current: any) =>
    (variant != null && branches[variant] != null)
      ? branches[variant]
      : (branches['default'] != null ? branches['default'] : current);
  if (vs) {
    const style: Record<string, any> = { ...(rest.style || {}) };
    for (const [prop, branches] of Object.entries(vs)) {
      // Motion TRANSFORM props (rotate/scale/x/y/skew) are handled by the CANVAS
      // CONTAINER (the Renderer folds conditionalStyles.rotate into its CSS
      // transform — that's what the rotate handle + selection overlay operate on).
      // The icon-set instance body ALSO lifts these into the inner's `animate`, so
      // resolving them onto the inner's style here would DOUBLE the rotation and
      // fight the rotate handle. Skip them — the inner keeps its base (neutral)
      // value on the canvas; the live site (no container) animates the inner.
      if (MOTION_TRANSFORM_STYLE_PROPS.has(prop)) continue;
      const resolved = pick(branches, style[prop]);
      if (resolved != null) style[prop] = resolved;
    }
    rest.style = style;
  }
  // Per-variant PROP overrides (e.g. an icon-set's `name`) resolve onto the
  // top-level prop, not into style.
  if (vp) {
    for (const [prop, branches] of Object.entries(vp)) {
      const resolved = pick(branches, rest[prop]);
      if (resolved != null) {
        // Branch values arrive as STRINGS from the parsed ternary — coerce
        // typed literals so a toggle's 'false' branch isn't truthy and a
        // number control gets a real number (per-variant code-component
        // props, 2026-07-31).
        rest[prop] = resolved === 'true' ? true
          : resolved === 'false' ? false
          : (typeof resolved === 'string' && /^-?\d+(?:\.\d+)?$/.test(resolved)) ? Number(resolved)
          : resolved;
      }
    }
  }
  return rest;
}

/**
 * Re-render an entry with the container's CURRENT size baked into
 * `props.style.width / height`. Called from the ResizeObserver attached at
 * mount time so resize feels live rather than snapping at mouseup.
 *
 * Skips when the size hasn't actually changed (sub-pixel jitter / observer
 * storms during transition animations).
 */
function reRenderWithCurrentSize(entry: MountedComponent): void {
  const w = entry.container.offsetWidth;
  const h = entry.container.offsetHeight;
  if (w === entry.lastRenderedSize.w && h === entry.lastRenderedSize.h) return;
  entry.lastRenderedSize = { w, h };

  // The wrapper's measured size just changed. Push a rectUpdate to
  // the parent so its rectCache picks up the new bounds — without
  // this, the SelectionOverlay + Position panel + every other
  // bridge-cache reader would keep showing the previous (often
  // placeholder 100×40) rect until some unrelated mutation walked
  // the subtree refresh. Cold-loading a CDN design component is the
  // most visible case: wrapper auto-grows on React commit but no
  // mutation fires, so the overlay stays tiny until you drag.
  emitRectAndCornersForElement(entry.container);

  // The wrapper just changed size, so everything BELOW it in document flow
  // shifted — not just its ancestors but every following sibling and their
  // descendants (e.g. an auto-height viewport frame grows AND the FAQ section
  // under a testimonials marquee slides down). A per-element/ancestor refresh
  // leaves those following nodes' cached rects stale, so their overlays sit
  // offset until a drag forces a full re-render. Schedule a full positional
  // re-measure (rAF-debounced, rect+corners only, no DOM/root rebuild) so the
  // whole shift lands. This is the real fix that lets `height/width: auto`
  // code components behave like fixed-px ones.
  //
  // …EXCEPT during a drag settle: a reparent/unparent re-mounts every code
  // component, and each re-mount's placeholder→real growth fires this observer,
  // scheduling a full 2360-element sweep — TWICE — right after the drop's own
  // render already measured everything (the traced ~240ms unparent-settle
  // hotspot). The per-element emit above keeps THIS wrapper's rect fresh; the
  // page-wide shift, if any, is already in the drop's measure. Skip the sweep.
  if (!isSandboxDragSettling()) scheduleRemeasureAllRects();

  // No explicit width/height on the instance → nothing to bake into
  // props.style, the React tree wouldn't change, so skip the
  // re-render. We've already pushed the rect update above so the
  // parent's overlay catches up regardless. Saves a reconciliation
  // (and its layout-affecting effects) per ResizeObserver tick on
  // every freshly-pasted CDN component.
  if (!entry.hasUserDims.width && !entry.hasUserDims.height) return;

  // Only force the wrapper size into the inner render when the user
  // EXPLICITLY set that axis on the instance. Without this guard the
  // first ResizeObserver tick (which fires before React commits the
  // initial render, when the wrapper is still at min 100×40) would
  // bake those placeholder dimensions into props.style and lock the
  // component to them — defeating the whole "import without
  // hard-coded size" change. See the `hasUserDims` field comment.
  const liveStyle: Record<string, any> = { ...(entry.props.style || {}) };
  if (entry.hasUserDims.width) liveStyle.width = `${w}px`;
  if (entry.hasUserDims.height) liveStyle.height = `${h}px`;
  const liveProps = { ...entry.props, style: liveStyle };
  const inner = makeInner(entry.Component, liveProps, entry.vpWidth, entry.preview);
  // CDN imports + vector sets: keep the same MotionConfig wrapper on every
  // resize tick so framer-motion's layout-FLIP doesn't re-acquire its
  // default transition mid-drag and start animating again.
  const wrapped = disableCanvasAnimations(entry.codeHash)
    ? React.createElement(MotionConfig, { transition: NO_ANIMATION_TRANSITION }, inner)
    : inner;
  entry.root.render(wrapped);
}

/**
 * Mount a code component on EVERY canvas container that has this `data-id`.
 * That means primary viewport + every replica viewport (tablet, mobile, ...).
 * Each container gets its own React root so they animate independently —
 * Revyme renders the same logical node N times, one per viewport, and
 * we need to honour that here.
 *
 * IDEMPOTENT per container: if a root for a container already exists with
 * the same code + props, that container's call is a no-op. The parent's
 * CodeComponentHost retry loop fires this up to ~20× over 2s while waiting
 * for the sandbox to render containers; without dedupe we'd unmount +
 * remount on every call, cancelling rAF / WebGL inits.
 */
export function mountCodeComponent(
  contentRoot: HTMLElement,
  nodeId: string,
  code: string,
  props: Record<string, any>,
  vpWidth: number,
  /** True while the builder is PREVIEWING: the components run live, the way
   *  the published site runs them, rather than in their canvas-still pose. */
  preview = false,
): void {
  // Find ALL containers in the sandbox DOM matching this data-id —
  // one per viewport. Skip ghost copies (those are managed by the
  // collection-template path on the parent side).
  const containers = contentRoot.querySelectorAll<HTMLElement>(
    `[data-id="${nodeId}"][data-code-component]:not([data-collection-ghost])`,
  );
  if (containers.length === 0) {
    // Nothing rendered by the sandbox yet — silently bail.
    // The parent will retry on the next renderComplete.
    return;
  }

  let Component: React.ComponentType<any> | null = null;

  for (const container of Array.from(containers)) {
    const containerNodeId = container.getAttribute('data-node-id') || nodeId;
    // Each replica needs ITS viewport's width so `withResponsiveProps`
    // inside the rendered component can pick the right responsive override
    // from `data-responsive`. Read it from the nearest `[data-viewport]`
    // ancestor — the sandbox renderer stamps `data-viewport-width` on every
    // viewport element. Falls back to the parent-supplied vpWidth (desktop
    // baseline) when there is no viewport ancestor (e.g. canvas-only nodes).
    const vpEl = container.closest<HTMLElement>('[data-viewport]');
    const containerVpWidth = vpEl
      ? parseFloat(vpEl.getAttribute('data-viewport-width') || '') || vpWidth
      : vpWidth;
    // Resolve per-variant style branches for THIS tile (its viewport id is the
    // variant name on a component master). Each tile is its own `mounted` entry
    // (keyed by the prefixed containerNodeId), so the resolved style is baked
    // into the hash → a variant change re-renders that tile in place.
    const cProps = resolveVariantProps(props, vpEl?.getAttribute('data-viewport') ?? null);
    const propsHash = hashProps(cProps, containerVpWidth);
    let existing = mounted.get(containerNodeId);

    // Container-identity guard: if the data-node-id matches but the actual
    // DOM node was rebuilt (move-into-viewport / move-out-of-viewport
    // structurally rebuilds the wrapper, see CLAUDE.md "Move changes
    // parent — DOM must be fully rebuilt"), the existing React root is
    // attached to a detached container — its inner div never paints into
    // the new wrapper. Tear it down and treat this as a fresh mount on
    // the live container.
    if (existing && (existing.container !== container || !existing.container.isConnected)) {
      trace.action('sandbox-code-host:container-rebuilt', { containerNodeId });
      existing.resizeObserver?.disconnect();
      existing.cleanupPropEditor?.();
      try { existing.root.unmount(); } catch { /* ignore */ }
      mounted.delete(containerNodeId);
      existing = undefined;
    }

    // Same code + same props → nothing to do. Hot path during retry / resize storms.
    if (existing && existing.codeHash === code && existing.propsHash === propsHash
      && existing.preview === preview) {
      continue;
    }

    // Same code, different props → re-render in place (no recompile, no
    // root teardown). Keeps in-flight rAF / observers alive.
    if (existing && existing.codeHash === code && existing.preview === preview) {
      const coercedProps = coerceProps(cProps);
      existing.props = coercedProps;
      existing.vpWidth = containerVpWidth;
      existing.propsHash = propsHash;
      // Refresh user-dim flags from the latest props.style — toggles when
      // the user adds/removes width/height on the instance via the
      // panel (so a freshly-set explicit dim immediately re-engages the
      // wrapper-drives-inner resize loop, and clearing it back to auto
      // re-engages the natural sizing path).
      existing.hasUserDims = {
        width: hasUserDim(coercedProps.style, 'width'),
        height: hasUserDim(coercedProps.style, 'height'),
      };
      applyFluidWrapperSizing(container, code, coercedProps.style, existing.hasUserDims.height);
      const inner = makeInner(existing.Component, coercedProps, containerVpWidth, preview);
      // CDN imports + vector sets: suppress framer-motion animations on the
      // canvas. Resize / variant-switch should be instant here; the
      // animations are only meaningful in live preview / production.
      const wrapped = disableCanvasAnimations(code) && !preview
        ? React.createElement(MotionConfig, { transition: NO_ANIMATION_TRANSITION }, inner)
        : inner;
      existing.root.render(wrapped);
      continue;
    }

    // Different code (file edited / different component) → full re-mount.
    if (existing) {
      existing.resizeObserver?.disconnect();
      existing.cleanupPropEditor?.();
      try { existing.root.unmount(); } catch { /* ignore */ }
      mounted.delete(containerNodeId);
    }

    try {
      // Compile lazily and reuse across containers — same source for all viewports.
      if (!Component) {
        if (code.startsWith('http://') || code.startsWith('https://')) {
          // CDN URL path: dynamic-import inside the iframe so the loaded
          // module shares this iframe's React instance. If the import is
          // still in flight, queue this mount call and bail out — when
          // the URL resolves the queued mounts get replayed automatically.
          const cached = getCdnComponent(code);
          if (cached) {
            Component = cached;
          } else {
            queuePendingMount(code, { contentRoot, nodeId, code, props, vpWidth });
            void loadCdnComponent(code);
            trace.action('sandbox-code-host:cdn-pending', { nodeId, url: code });
            return;
          }
        } else {
          Component = compileCodeComponent(code, nodeId, { previewMode: preview });
          if (!Component) {
            trace.error('sandbox-code-host:compile-null', { nodeId });
            return;
          }
        }
      }

      // Per-container identifierPrefix: each viewport tile mounts its own root,
      // and React restarts useId() numbering per root — without this two tiles
      // hand their svg defs the SAME scoped ids and we're back to the
      // document-scoped-id collision (see svg-id-scope).
      const root = createRoot(container, { identifierPrefix: elementSvgScope(container) });
      const coercedProps = coerceProps(cProps);

      const hasUserDims = {
        width: hasUserDim(coercedProps.style, 'width'),
        height: hasUserDim(coercedProps.style, 'height'),
      };
      applyFluidWrapperSizing(container, code, coercedProps.style, hasUserDims.height);
      const inner = makeInner(Component, coercedProps, containerVpWidth, preview);
      // CDN imports + vector sets → wrap in MotionConfig with disabled
      // transitions so layout-FLIP / variant transitions / animate=…
      // are instant on the canvas. See same wrapper in the props-only
      // re-render branch above.
      const wrapped = disableCanvasAnimations(code)
        ? React.createElement(MotionConfig, { transition: NO_ANIMATION_TRANSITION }, inner)
        : inner;
      root.render(wrapped);

      const entry: MountedComponent = {
        root, nodeId, containerNodeId, container, Component, props: coercedProps,
        vpWidth: containerVpWidth,
        codeHash: code, preview, propsHash,
        resizeObserver: null,
        lastRenderedSize: { w: container.offsetWidth, h: container.offsetHeight },
        hasUserDims,
        cleanupPropEditor: attachDataPropInlineEditor(container, nodeId),
      };

      // Live-resize: watch the container so width/height changes during a
      // ResizeManager drag re-render the React tree with fresh size props.
      // Use the entry-scoped observer (not a single shared one) because each
      // viewport replica's container needs its own size loop.
      if (typeof ResizeObserver !== 'undefined') {
        const ro = new ResizeObserver(() => reRenderWithCurrentSize(entry));
        ro.observe(container);
        entry.resizeObserver = ro;
      }

      mounted.set(containerNodeId, entry);
    } catch (err) {
      trace.error('sandbox-code-host:mount-failed', {
        containerNodeId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/** One forwarded mount request — same shape `mountCodeComponent` takes,
 *  minus `contentRoot` (the sandbox owns the single content root). */
export interface CodeComponentMount {
  nodeId: string;
  code: string;
  props: Record<string, any>;
  vpWidth: number;
  /** See `mountCodeComponent`'s own `preview`. */
  preview?: boolean;
}

/**
 * Mount MANY code-component instances in ONE synchronous pass.
 *
 * This is the anti-"dominos" path. The parent (`CodeComponentHost`) forwards
 * EVERY code-component instance on the page in a single bridge message, and
 * this loop creates all their React roots before the task yields. Why that
 * matters: each `mountCodeComponent` call ends with `createRoot(...).render(...)`.
 * When the parent forwarded one bridge message PER instance, every message was
 * a separate macrotask, and the browser took a render-opportunity (layout +
 * paint) BETWEEN consecutive messages. So six stacked auto-height instances
 * (the advisors hero `Counter`s, 0px until their root commits) reflowed
 * one-after-another — the page visibly shoved down step by step. Doing the
 * whole set in one macrotask lets React batch every root's first commit into a
 * single paint, so all instances appear together.
 *
 * Each entry still flows through the idempotent per-container `mountCodeComponent`,
 * so dedupe / re-render-in-place / per-replica iteration / CDN-pending queueing
 * all behave exactly as before — only the call batching changes.
 */
export function mountCodeComponentsBatch(
  contentRoot: HTMLElement,
  mounts: CodeComponentMount[],
): void {
  trace.action('sandbox-code-host:mount-batch', { count: mounts.length });
  for (const m of mounts) {
    try {
      mountCodeComponent(contentRoot, m.nodeId, m.code, m.props, m.vpWidth, m.preview);
    } catch (err) {
      trace.error('sandbox-code-host:mount-batch-entry-failed', {
        nodeId: m.nodeId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/**
 * Unmount a code component. Tears down EVERY root keyed against this
 * unprefixed `nodeId` — i.e. all viewport replicas at once.
 */
export function unmountCodeComponent(nodeId: string): void {
  for (const [containerNodeId, entry] of [...mounted.entries()]) {
    if (entry.nodeId !== nodeId) continue;
    entry.resizeObserver?.disconnect();
    entry.cleanupPropEditor?.();
    try { entry.root.unmount(); } catch { /* ignore */ }
    mounted.delete(containerNodeId);
  }
}

/**
 * Re-render (and re-compile when needed) all mounted code components after
 * runtime context (locale, messages, CMS collections, sibling files) changes.
 */
export function refreshMountedCodeComponents(): void {
  for (const entry of mounted.values()) {
    if (!isCdnUrl(entry.codeHash)) {
      const recompiled = compileCodeComponent(entry.codeHash, entry.nodeId, { previewMode: entry.preview });
      if (recompiled) entry.Component = recompiled;
    }
    const inner = makeInner(entry.Component, entry.props, entry.vpWidth, entry.preview);
    const wrapped = disableCanvasAnimations(entry.codeHash) && !entry.preview
      ? React.createElement(MotionConfig, { transition: NO_ANIMATION_TRANSITION }, inner)
      : inner;
    entry.root.render(wrapped);
  }
}

/**
 * Update props on a mounted code component (no recompile).
 */
export function updateCodeComponentProps(
  nodeId: string,
  props: Record<string, any>,
  _vpWidth: number,
): void {
  // Update EVERY replica's root — code components live in primary + tablet +
  // mobile + ... and they all share the same source props. Each replica
  // keeps its OWN vpWidth (stamped at mount time from the viewport's
  // `data-viewport-width`) so `withResponsiveProps` inside the component
  // can resolve `data-responsive` overrides per viewport. The vpWidth
  // arg is ignored here; we trust the per-entry value the mount path set.
  for (const entry of mounted.values()) {
    if (entry.nodeId !== nodeId) continue;
    // Resolve per-variant style branches for THIS entry's tile (same as the
    // mount path) so a live prop edit doesn't overwrite a non-default tile with
    // the default-branch size.
    const variant = entry.container.closest('[data-viewport]')?.getAttribute('data-viewport') ?? null;
    const cProps = resolveVariantProps(props, variant);
    const coercedProps = coerceProps(cProps);
    if (coercedProps.__slotChildren === undefined && entry.props.__slotChildren !== undefined) {
      coercedProps.__slotChildren = entry.props.__slotChildren;
    }
    const propsHash = hashProps(cProps, entry.vpWidth);
    // Same props (with the same vpWidth) as last render → skip. Avoids
    // redundant React commits during continuous resize / slider drags.
    if (entry.propsHash === propsHash) continue;

    entry.props = coercedProps;
    entry.propsHash = propsHash;

    entry.root.render(makeInner(entry.Component, coercedProps, entry.vpWidth, entry.preview));
  }
}

/**
 * Sync all code components after a render. Finds data-code-component elements
 * and mounts/unmounts as needed. `mountCodeComponent` is itself idempotent
 * and handles the per-replica iteration internally, so we just forward.
 */
export function syncCodeComponents(
  contentRoot: HTMLElement,
  nodeData: Map<string, { code: string; props: Record<string, any>; vpWidth: number }>,
): void {
  // Mount / update — `mountCodeComponent` handles dedupe + props-only fast path internally.
  for (const [nodeId, data] of nodeData) {
    mountCodeComponent(contentRoot, nodeId, data.code, data.props, data.vpWidth);
  }

  // Unmount removed: collect unique unprefixed nodeIds currently mounted,
  // drop any not present in the new nodeData. `mounted` is keyed by
  // prefixed `data-node-id`, so we must read `entry.nodeId` to compare.
  const mountedNodeIds = new Set<string>();
  for (const entry of mounted.values()) mountedNodeIds.add(entry.nodeId);
  for (const nodeId of mountedNodeIds) {
    if (!nodeData.has(nodeId)) {
      unmountCodeComponent(nodeId);
    }
  }
}

/** Coerce string props to appropriate types (same as CodeComponentHost). */
function coerceProps(raw: Record<string, any>): Record<string, any> {
  // Canonical coercion in value-eval.coerceScalar (shared with CodeComponentHost.coerceValue): only
  // unambiguous scalars ('true'/'false'/pure-number) coerce; unit-bearing strings ('16px') stay strings.
  const result: Record<string, any> = {};
  for (const [key, val] of Object.entries(raw)) result[key] = coerceScalar(val);
  return result;
}

// ─── Visual Code Component Mode (Live React + AST Inspector) ──────────────

interface InspectorState {
  contentRoot: HTMLElement;
  vpEl: HTMLElement;
  mountEl: HTMLElement;
  root: Root;
  Component: React.ComponentType<any>;
  code: string;
  props: Record<string, any>;
  propsHash: string;
  vpWidth: number;
  interactionMode: 'select' | 'interact';
  remountNonce: number;
  activeCloneIndex: number;
  mutationObserver: MutationObserver | null;
  resizeObserver: ResizeObserver | null;
  rafId: number | null;
  fallbackTimer: ReturnType<typeof setTimeout> | null;
  microtaskPending: boolean;
  disposed: boolean;
}

let _inspectorState: InspectorState | null = null;
const _liveStyleRules = new Map<string, Record<string, string>>();

/**
 * Live-ness of the inspector mount, read by the compiled component's
 * `useStaticCanvas()` at render time. The inspector compiles with
 * `previewMode: true` so JSX handlers/hooks stay live in BOTH modes, but in
 * Select mode the component must paint ONE static frame — otherwise rAF
 * loops (e.g. a panorama marquee) re-render the subtree every frame and the
 * canvas visibly jumps while the user is trying to edit styles. Interact
 * mode flips this to live without recompiling or remounting React state.
 */
let _inspectorLive = false;
const inspectorStaticCanvas = (): boolean => !_inspectorLive;

function escapeCssAttrValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/[^a-zA-Z0-9_-]/g, (c) => `\\${c}`);
}

function getOrCreateLiveStyleEl(rootHint?: HTMLElement | null): HTMLStyleElement {
  const existing = document.querySelector('style[data-cc-live-style]') as HTMLStyleElement | null;
  if (existing) return existing;
  const el = document.createElement('style');
  el.setAttribute('data-cc-live-style', 'true');
  const host =
    rootHint ??
    _inspectorState?.contentRoot ??
    document.querySelector('[data-content-root]') ??
    document.head;
  host.appendChild(el);
  return el;
}

function renderLiveStyleEl(rootHint?: HTMLElement | null): void {
  const existing = document.querySelector('style[data-cc-live-style]') as HTMLStyleElement | null;
  if (_liveStyleRules.size === 0) {
    if (existing) existing.textContent = '';
    return;
  }
  const el = existing ?? getOrCreateLiveStyleEl(rootHint);
  const rules: string[] = [];
  for (const [ccId, styles] of _liveStyleRules) {
    const decls: string[] = [];
    for (const [prop, val] of Object.entries(styles)) {
      if (val === '' || val == null) continue;
      const cssProp = prop.startsWith('--') ? prop : toKebab(prop);
      decls.push(`${cssProp}: ${val} !important;`);
    }
    if (decls.length > 0) {
      rules.push(`[data-cc-id="${escapeCssAttrValue(ccId)}"] { ${decls.join(' ')} }`);
    }
  }
  el.textContent = rules.join('\n');
}

/**
 * Rewrite width-based @media queries inside a Code Component's runtime <style> tags
 * to @container queries so switching Desktop/Tablet/Mobile widths in the inspector
 * triggers responsive layout rules inside the sized shell container.
 */
export function rewriteCodeComponentMediaToContainer(css: string): string {
  if (!css || !css.includes('@media')) return css;
  return css.replace(
    /@media\s+(?:only\s+)?(?:(?:screen|all)\s+and\s+)?(\([^{]*\b(?:min-|max-)?width\b[^{]*)\{/gi,
    '@container $1{',
  );
}

function syncInspectorDomIds(mountEl: HTMLElement, activeCloneIndex = 0): void {
  mountEl.querySelectorAll('style').forEach((styleEl) => {
    const raw = styleEl.textContent || '';
    const rewritten = rewriteCodeComponentMediaToContainer(raw);
    if (rewritten !== raw) {
      styleEl.textContent = rewritten;
    }
  });
  const groups = new Map<string, HTMLElement[]>();
  const elements = mountEl.querySelectorAll<HTMLElement>('[data-cc-id]');
  for (const el of Array.from(elements)) {
    const ccId = el.getAttribute('data-cc-id');
    if (!ccId) continue;
    let group = groups.get(ccId);
    if (!group) {
      group = [];
      groups.set(ccId, group);
    }
    group.push(el);
  }

  const clones: Array<[string, DOMRectInit[]]> = [];
  for (const [ccId, group] of groups) {
    const primaryIdx = Math.max(0, Math.min(activeCloneIndex, group.length - 1));
    const siblingRects: DOMRectInit[] = [];
    for (let idx = 0; idx < group.length; idx++) {
      const el = group[idx];
      el.setAttribute('data-id', ccId);
      if (idx === primaryIdx) {
        el.setAttribute('data-node-id', ccId);
        el.removeAttribute('data-cms-ghost');
        el.removeAttribute('data-cc-clone');
      } else {
        el.setAttribute('data-node-id', `${ccId}__${idx}`);
        el.setAttribute('data-cms-ghost', 'true');
        el.setAttribute('data-cc-clone', String(idx));
        const r = el.getBoundingClientRect();
        siblingRects.push({ x: r.left, y: r.top, width: r.width, height: r.height });
      }
    }
    if (group.length > 1 && siblingRects.length > 0) {
      clones.push([ccId, siblingRects]);
    }
  }

  emit({ type: 'codeComponentLinkedClones', clones });
  emitAllMeasures();
}

function disposeInspectorState(state: InspectorState): void {
  state.disposed = true;
  state.mutationObserver?.disconnect();
  state.resizeObserver?.disconnect();
  if (state.rafId !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(state.rafId);
  }
  if (state.fallbackTimer !== null) {
    clearTimeout(state.fallbackTimer);
  }
  try {
    state.root.unmount();
  } catch {
    /* ignore */
  }
  state.vpEl.removeAttribute('data-cc-interact');
  state.mountEl.remove();
}

export function mountCodeComponentInspector(
  contentRoot: HTMLElement,
  code: string,
  props: Record<string, any>,
  vpWidth: number,
  interactionMode: 'select' | 'interact' = 'select',
  remountNonce = 0,
  activeCloneIndex = 0,
): void {
  _inspectorLive = interactionMode === 'interact';
  const vpEl = contentRoot.querySelector('[data-viewport="desktop"]') as HTMLElement | null;
  if (!vpEl) {
    trace.warn('sandbox-code-host:inspector-missing-viewport', {});
    return;
  }

  if (vpWidth > 0) {
    vpEl.style.width = `${vpWidth}px`;
    vpEl.setAttribute('data-viewport-width', String(vpWidth));
    vpEl.style.containerType = 'inline-size';
  }

  if (interactionMode === 'interact') {
    vpEl.setAttribute('data-cc-interact', 'true');
  } else {
    vpEl.removeAttribute('data-cc-interact');
  }

  let mountEl = vpEl.querySelector(':scope > [data-cc-inspector-mount]') as HTMLElement | null;
  if (!mountEl) {
    mountEl = document.createElement('div');
    mountEl.setAttribute('data-cc-inspector-mount', 'true');
    mountEl.style.width = '100%';
    vpEl.appendChild(mountEl);
  }

  const coercedProps = coerceProps(props);
  const propsHash = hashProps(coercedProps, vpWidth);

  if (
    _inspectorState &&
    _inspectorState.mountEl === mountEl &&
    _inspectorState.mountEl.isConnected &&
    _inspectorState.code === code &&
    _inspectorState.remountNonce === remountNonce
  ) {
    const modeChanged = _inspectorState.interactionMode !== interactionMode;
    const cloneChanged = _inspectorState.activeCloneIndex !== activeCloneIndex;
    _inspectorState.interactionMode = interactionMode;
    if (
      _inspectorState.propsHash === propsHash &&
      _inspectorState.vpWidth === vpWidth
    ) {
      if (cloneChanged) {
        _inspectorState.activeCloneIndex = activeCloneIndex;
      }
      if (modeChanged) {
        // Select <-> Interact flips `useStaticCanvas()` live-ness (see
        // _inspectorLive). Re-render in place — same root/component/props, so
        // React state survives — so effects gated on that hook re-run.
        _inspectorState.root.render(makeInner(_inspectorState.Component, _inspectorState.props, vpWidth, true));
        const current = _inspectorState;
        if (current.fallbackTimer !== null) clearTimeout(current.fallbackTimer);
        current.fallbackTimer = setTimeout(() => {
          current.fallbackTimer = null;
          if (!current.disposed) syncInspectorDomIds(current.mountEl, current.activeCloneIndex);
        }, 0);
      } else if (cloneChanged) {
        syncInspectorDomIds(mountEl, activeCloneIndex);
      }
      return;
    }

    _inspectorState.props = coercedProps;
    _inspectorState.propsHash = propsHash;
    _inspectorState.vpWidth = vpWidth;
    _inspectorState.activeCloneIndex = activeCloneIndex;
    _inspectorState.root.render(makeInner(_inspectorState.Component, coercedProps, vpWidth, true));
    const current = _inspectorState;
    if (current.fallbackTimer !== null) clearTimeout(current.fallbackTimer);
    current.fallbackTimer = setTimeout(() => {
      current.fallbackTimer = null;
      if (!current.disposed) syncInspectorDomIds(current.mountEl, current.activeCloneIndex);
    }, 0);
    return;
  }

  if (_inspectorState) {
    disposeInspectorState(_inspectorState);
    _inspectorState = null;
    // Recreate mount container cleanly after dispose removed the old one.
    mountEl = document.createElement('div');
    mountEl.setAttribute('data-cc-inspector-mount', 'true');
    mountEl.style.width = '100%';
    vpEl.appendChild(mountEl);
  }

  const Component = compileCodeComponent(code, 'InspectorComponent', {
    inspectMode: true,
    previewMode: true,
    // Static frame in Select mode, live in Interact — read at render time so
    // toggling modes flips rAF-gated components without a recompile/remount.
    staticCanvas: inspectorStaticCanvas,
  });
  if (!Component) {
    trace.error('sandbox-code-host:inspector-compile-null', {});
    mountEl.remove();
    return;
  }

  const root = createRoot(mountEl, { identifierPrefix: elementSvgScope(mountEl) });
  const state: InspectorState = {
    contentRoot,
    vpEl,
    mountEl,
    root,
    Component,
    code,
    props: coercedProps,
    propsHash,
    vpWidth,
    interactionMode,
    remountNonce,
    activeCloneIndex,
    mutationObserver: null,
    resizeObserver: null,
    rafId: null,
    fallbackTimer: null,
    microtaskPending: false,
    disposed: false,
  };

  const scheduleMicrotaskSync = () => {
    if (state.disposed || state.microtaskPending) return;
    state.microtaskPending = true;
    queueMicrotask(() => {
      state.microtaskPending = false;
      if (state.disposed || !state.mountEl.isConnected) return;
      syncInspectorDomIds(state.mountEl, state.activeCloneIndex);
    });
  };

  const scheduleRafSync = () => {
    if (state.disposed || state.rafId !== null) return;
    if (typeof requestAnimationFrame === 'function') {
      state.rafId = requestAnimationFrame(() => {
        state.rafId = null;
        if (state.disposed || !state.mountEl.isConnected) return;
        syncInspectorDomIds(state.mountEl, state.activeCloneIndex);
      });
    } else {
      scheduleMicrotaskSync();
    }
  };

  if (typeof MutationObserver !== 'undefined') {
    const mo = new MutationObserver(() => {
      scheduleMicrotaskSync();
    });
    mo.observe(mountEl, { childList: true, subtree: true });
    state.mutationObserver = mo;
  }

  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => {
      scheduleRafSync();
    });
    ro.observe(mountEl);
    state.resizeObserver = ro;
  }

  _inspectorState = state;
  root.render(makeInner(Component, coercedProps, vpWidth, true));
  state.fallbackTimer = setTimeout(() => {
    state.fallbackTimer = null;
    if (!state.disposed && state.mountEl.isConnected) {
      syncInspectorDomIds(state.mountEl, state.activeCloneIndex);
    }
  }, 0);

  trace.action('sandbox-code-host:inspector-mounted', { vpWidth, interactionMode, remountNonce });
}

export function unmountCodeComponentInspector(): void {
  _inspectorLive = false;
  if (_inspectorState) {
    disposeInspectorState(_inspectorState);
    _inspectorState = null;
  }
  clearCodeComponentLiveStyles();
  emit({ type: 'codeComponentLinkedClones', clones: [] });
  trace.action('sandbox-code-host:inspector-unmounted', {});
}

export function setCodeComponentInteractMode(mode: 'select' | 'interact'): void {
  const vpEl =
    _inspectorState?.vpEl ??
    (document.querySelector('[data-viewport="desktop"]') as HTMLElement | null);
  if (vpEl) {
    if (mode === 'interact') {
      vpEl.setAttribute('data-cc-interact', 'true');
    } else {
      vpEl.removeAttribute('data-cc-interact');
    }
  }
  _inspectorLive = mode === 'interact';
  if (_inspectorState && _inspectorState.interactionMode !== mode) {
    _inspectorState.interactionMode = mode;
    // Flip `useStaticCanvas()` live-ness in place (same root/component/props,
    // React state preserved) so rAF loops start/stop with the toggle.
    const state = _inspectorState;
    try {
      state.root.render(makeInner(state.Component, state.props, state.vpWidth, true));
      if (state.fallbackTimer !== null) clearTimeout(state.fallbackTimer);
      state.fallbackTimer = setTimeout(() => {
        state.fallbackTimer = null;
        if (!state.disposed) syncInspectorDomIds(state.mountEl, state.activeCloneIndex);
      }, 0);
    } catch {
      /* re-render is best-effort; the [data-cc-interact] attr above is the contract */
    }
  }
  trace.action('sandbox-code-host:inspector-interact-mode', { mode });
}

export function patchCodeComponentLiveStyles(ccId: string, styles: Record<string, string>): void {
  const next = { ...(_liveStyleRules.get(ccId) ?? {}) };
  for (const [prop, val] of Object.entries(styles)) {
    if (val === '' || val == null) {
      delete next[prop];
    } else {
      next[prop] = val;
    }
  }
  if (Object.keys(next).length === 0) {
    _liveStyleRules.delete(ccId);
  } else {
    _liveStyleRules.set(ccId, next);
  }
  renderLiveStyleEl();
}

export function clearCodeComponentLiveStyles(): void {
  _liveStyleRules.clear();
  renderLiveStyleEl();
}
