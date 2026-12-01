// read-handlers.ts — synchronous DOM read handlers for the sandbox API
// (rects, computed styles, hit-testing, bbox, element capture). Extracted
// verbatim from bridge-sandbox.ts (Phase 7 split).

import type { RectLike, ChildRect, CornersLike, ViewportSummaryItem, CodeComponentSourceLoc } from '../sandbox-api';
import {
  type CaptureSetupState,
  hasVisibleChildren,
  isMonotoneRgbaBuffer,
  settleSandboxDom,
} from './visual-settle';
import { collectSandboxFontEmbedCSS } from './font-embed';
import { getScreenCorners } from '@/canvas/resize/geometry-utils';
import { toKebab } from '@/shared/css-utils';
import { cssEscape, findElByNodeId } from '../sandbox-dom-utils';
import { contentRoot, currentSandboxTransform } from './sandbox-state';
import { trace } from '@/shared/debug-trace';
import { exportVectorSvg } from '@/shared/vector-svg-export';
import { classifyFoldPlacement, resolveSemanticRoleAndName } from '@/shared/viewport-summary';

export function getRect(nodeId: string, vpPrefix: string): (RectLike & { culled?: boolean }) | null {
    if (!contentRoot) return null;
    const el = findElByNodeId(contentRoot, vpPrefix, nodeId);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    // A CULLED element (or a child of one) measures 0×0 — its display:none
    // placeholder swap means the live rect can never agree with the host's
    // PROJECTED cache entry. Flag it so live-vs-cached verifiers (the stale
    // reveal gate) can trust the cache instead of waiting forever: offscreen
    // canvas nodes (slot-connected marquee cards) legitimately STAY culled.
    // Zero-size required: a stale data-culled attr on a VISIBLE node must
    // still measure live (mirror of measure.ts's rule).
    const culled = r.width === 0 && r.height === 0 && !!el.closest('[data-culled]');
    if (culled) trace.action('sandbox:getRect-culled', { nodeId, vpPrefix });
    return { left: r.left, top: r.top, width: r.width, height: r.height, x: r.x, y: r.y, right: r.right, bottom: r.bottom, ...(culled ? { culled: true } : {}) };
}

export function getChildRects(parentId: string, vpPrefix: string): ChildRect[] {
    if (!contentRoot) return [];
    const parent = findElByNodeId(contentRoot, vpPrefix, parentId);
    if (!parent) return [];
    const results: ChildRect[] = [];
    for (const child of Array.from(parent.children)) {
      const id = (child as HTMLElement).getAttribute('data-id');
      if (id) {
        const r = (child as HTMLElement).getBoundingClientRect();
        results.push({ id, rect: { left: r.left, top: r.top, width: r.width, height: r.height } });
      }
    }
    return results;
}

export function getComputedValues(nodeId: string, vpPrefix: string, props: string[]): Record<string, string> {
    if (!contentRoot) return {};
    const el = findElByNodeId(contentRoot, vpPrefix, nodeId);
    if (!el) return {};
    const cs = getComputedStyle(el);
    const result: Record<string, string> = {};
    // Callers pass camelCase (`fontSize`) for ergonomics, but
    // CSSStyleDeclaration.getPropertyValue requires kebab-case
    // (`font-size`). Read via direct property access (which accepts
    // camelCase), and fall back to kebab via getPropertyValue.
    // Synthetic `__parentClient*` keys read from parentElement directly —
    // CSS has no equivalent property. Mirrored in the per-render emit
    // (see render() above) so the host's sync read from cache works.
    for (const p of props) {
      if (p === '__parentClientWidth') {
        result[p] = String(el.parentElement?.clientWidth ?? 0);
        continue;
      }
      if (p === '__parentClientHeight') {
        result[p] = String(el.parentElement?.clientHeight ?? 0);
        continue;
      }
      if (p === '__offsetWidth') {
        result[p] = String(el.offsetWidth);
        continue;
      }
      if (p === '__offsetHeight') {
        result[p] = String(el.offsetHeight);
        continue;
      }
      const direct = (cs as any)[p];
      if (typeof direct === 'string' && direct !== '') {
        result[p] = direct;
      } else {
        const kebab = toKebab(p);
        result[p] = cs.getPropertyValue(kebab);
      }
    }
    return result;
}

export function getContainerRect(): RectLike | null {
    if (!contentRoot) return null;
    const r = contentRoot.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height, x: r.x, y: r.y, right: r.right, bottom: r.bottom };
}

export function getElementIdsAtPoint(x: number, y: number): string[] {
    const elements = document.elementsFromPoint(x, y);
    const ids: string[] = [];
    for (const el of elements) {
      const id = (el as HTMLElement).getAttribute('data-id');
      if (id && !ids.includes(id)) ids.push(id);
    }
    return ids;
}

const SOURCE_LOC_RE = /^(.*):(\d+):(\d+)$/;

/**
 * Resolve the compile-time JSX source location (`data-revyme-loc`) for an inner
 * element inside a mounted Code Component at iframe coordinates `(x, y)`.
 */
export async function resolveCodeComponentLocAtPoint(
  x: number,
  y: number,
): Promise<CodeComponentSourceLoc | null> {
  if (typeof document === 'undefined') return null;
  let elements: Element[] = [];
  if (typeof document.elementsFromPoint === 'function') {
    const raw = document.elementsFromPoint(x, y);
    elements = Array.isArray(raw) ? raw : Array.from(raw ?? []);
  } else if (typeof document.elementFromPoint === 'function') {
    const hit = document.elementFromPoint(x, y);
    if (hit) elements = [hit];
  }

  for (const el of elements) {
    let cursor: Element | null = el;
    while (cursor && typeof cursor.closest === 'function') {
      const locEl: Element | null = cursor.closest('[data-revyme-loc]');
      if (!locEl || typeof locEl.getAttribute !== 'function') break;
      const rawLoc = locEl.getAttribute('data-revyme-loc');
      if (rawLoc) {
        const match = SOURCE_LOC_RE.exec(rawLoc);
        if (match) {
          const line = Number(match[2]);
          const column = Number(match[3]);
          if (Number.isFinite(line) && Number.isFinite(column)) {
            return { file: match[1], line, column };
          }
        }
      }
      cursor = locEl.parentElement;
    }
  }
  return null;
}

export function getTransformedCorners(nodeId: string, vpPrefix: string): CornersLike | null {
    if (!contentRoot) return null;
    const el = findElByNodeId(contentRoot, vpPrefix, nodeId);
    if (!el) return null;
    return getScreenCorners(el);
}

export function getBBox(nodeId: string, vpPrefix: string): { x: number; y: number; width: number; height: number } | null {
    if (!contentRoot) return null;
    const el = findElByNodeId<Element>(contentRoot, vpPrefix, nodeId);
    if (!el) return null;
    // Only SVGGraphicsElement implements getBBox. Duck-type the check
    // because `instanceof SVGGraphicsElement` isn't reliable across
    // realms (iframe and parent each have their own globals).
    if (typeof (el as any).getBBox !== 'function') return null;
    try {
      const b = (el as SVGGraphicsElement).getBBox();
      return { x: b.x, y: b.y, width: b.width, height: b.height };
    } catch {
      return null;
    }
}

const SKIP_SUBTREE_TAGS = new Set(['style', 'script', 'noscript', 'template', 'meta', 'link', 'head']);
const NON_TEXT_BOX_TAGS = new Set([
  'button', 'a', 'input', 'textarea', 'select', 'option',
  'img', 'svg', 'video', 'audio', 'canvas', 'iframe', 'hr', 'br',
]);

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function readLabelledByText(el: Element): string | null {
  const raw = el.getAttribute('aria-labelledby');
  if (!raw) return null;
  const doc = el.ownerDocument;
  if (!doc) return null;
  const parts = raw
    .trim()
    .split(/\s+/)
    .map((id) => doc.getElementById(id)?.textContent?.trim() || '')
    .filter(Boolean);
  return parts.length > 0 ? parts.join(' ') : null;
}

function getDirectText(el: Element): string {
  let text = '';
  for (const child of Array.from(el.childNodes)) {
    if (child.nodeType === 3) {
      text += child.textContent || '';
    }
  }
  return text;
}

function measureElementRect(el: Element): RectLike {
  const tag = el.tagName.toLowerCase();
  const isTextBearingLeaf =
    el.children.length === 0 &&
    (el.textContent?.trim().length ?? 0) > 0 &&
    !NON_TEXT_BOX_TAGS.has(tag);

  if (isTextBearingLeaf && typeof document !== 'undefined' && typeof document.createRange === 'function') {
    try {
      const range = document.createRange();
      // jsdom does not implement Range.prototype.getBoundingClientRect.
      if (typeof range.getBoundingClientRect === 'function') {
        range.selectNodeContents(el);
        const rr = range.getBoundingClientRect();
        if (rr && (rr.width > 0 || rr.height > 0)) {
          return { left: rr.left, top: rr.top, width: rr.width, height: rr.height };
        }
      }
    } catch {
      // Fall back to element bounding box
    }
  }

  const r = el.getBoundingClientRect();
  return { left: r.left, top: r.top, width: r.width, height: r.height };
}

export async function getViewportSummary(vpId: string, foldHeight = 800): Promise<ViewportSummaryItem[]> {
  if (!contentRoot) return [];
  const escapedVpId = cssEscape(vpId);
  const vpRoot =
    (Array.from(contentRoot.children).find(
      (child) =>
        typeof (child as Element).getAttribute === 'function' &&
        (child as Element).getAttribute('data-viewport') === vpId &&
        !(child as Element).hasAttribute('data-overlay-portal'),
    ) as HTMLElement | undefined) ??
    (contentRoot.querySelector(`[data-viewport="${escapedVpId}"]:not([data-overlay-portal])`) as HTMLElement | null);

  if (!vpRoot) return [];

  const vpRect = vpRoot.getBoundingClientRect();
  const scale = currentSandboxTransform.scale || 1;
  const attrWidth = parseFloat(vpRoot.getAttribute('data-viewport-width') || '');
  const rectWidth = vpRect.width > 0 ? vpRect.width / scale : 0;
  const viewportWidth = rectWidth > 0
    ? rectWidth
    : (Number.isFinite(attrWidth) && attrWidth > 0 ? attrWidth : (vpRoot.offsetWidth > 0 ? vpRoot.offsetWidth : 1200));
  const safeFoldHeight = typeof foldHeight === 'number' && Number.isFinite(foldHeight) && foldHeight > 0 ? foldHeight : 800;

  const items: ViewportSummaryItem[] = [];

  const visit = (el: Element): void => {
    const tag = el.tagName.toLowerCase();
    if (SKIP_SUBTREE_TAGS.has(tag)) return;
    if (el.hasAttribute('data-overlay-portal')) return;
    if (el.getAttribute('data-cms-ghost') === 'true') return;
    if (el.getAttribute('aria-hidden') === 'true') return;
    if (el.hasAttribute('data-culled') && (el as HTMLElement).style?.display === 'none') return;

    let visibilityHidden = false;
    if (typeof getComputedStyle === 'function') {
      const cs = getComputedStyle(el);
      if (cs.display === 'none') return;
      visibilityHidden = cs.visibility === 'hidden';
    }

    if (!visibilityHidden) {
      const sem = resolveSemanticRoleAndName({
        tag,
        roleAttr: el.getAttribute('role'),
        ariaHidden: el.getAttribute('aria-hidden'),
        ariaLabel: el.getAttribute('aria-label'),
        labelledbyText: readLabelledByText(el),
        alt: el.getAttribute('alt'),
        title: el.getAttribute('title'),
        placeholder: el.getAttribute('placeholder'),
        href: el.getAttribute('href'),
        inputType: el.getAttribute('type'),
        valueAttr: el.getAttribute('value'),
        text: el.textContent,
        directText: getDirectText(el),
        hasChildElements: el.children.length > 0,
      });

      if (sem) {
        const raw = measureElementRect(el);
        const left = round2((raw.left - vpRect.left) / scale);
        const top = round2((raw.top - vpRect.top) / scale);
        const width = round2(raw.width / scale);
        const height = round2(raw.height / scale);
        const box: RectLike = {
          left,
          top,
          width,
          height,
          x: left,
          y: top,
          right: round2(left + width),
          bottom: round2(top + height),
        };
        const place = classifyFoldPlacement(box, viewportWidth, safeFoldHeight);
        items.push({
          nodeId: el.getAttribute('data-id') || null,
          role: sem.role,
          name: sem.name,
          place,
          box,
        });
      }
    }

    if (tag !== 'svg') {
      for (const child of Array.from(el.children)) {
        visit(child);
      }
    }
  };

  for (const child of Array.from(vpRoot.children)) {
    visit(child);
  }

  trace.action('sandbox:getViewportSummary', {
    vpId,
    count: items.length,
    viewportWidth,
    foldHeight: safeFoldHeight,
  });
  return items;
}

  // ─── Timeline preview ──────────────────────────────────────────────────

/**
 * Capture options that make the export map 1:1 to the element's border box.
 *
 * `html-to-image` renders a standalone CLONE of the node, but the clone keeps
 * the node's own placement styles — an absolutely-positioned node with
 * `left: 18px; top: 15px` (or a margin / transform) renders SHIFTED inside the
 * capture canvas: whitespace on the top/left edges, content clipped off the
 * bottom/right (live find 2026-07-16: exporting the hero dashboard stage).
 * Neutralize the clone's placement and pin the canvas to the border box.
 */
export function buildCaptureNormalization(el: Element): {
    width?: number;
    height?: number;
    style: Record<string, string>;
  } {
    const style: Record<string, string> = {
      position: 'relative',
      left: '0px',
      top: '0px',
      right: 'auto',
      bottom: 'auto',
      margin: '0px',
      transform: 'none',
    };
    const he = el as HTMLElement;
    const width = typeof he.offsetWidth === 'number' && he.offsetWidth > 0 ? he.offsetWidth : undefined;
    const height = typeof he.offsetHeight === 'number' && he.offsetHeight > 0 ? he.offsetHeight : undefined;
    return { width, height, style };
}

export async function captureElement(
    nodeId: string,
    vpPrefix: string,
    opts: { format: 'png' | 'jpeg' | 'svg'; pixelRatio: number; backgroundColor?: string; skipFonts?: boolean; setupState?: CaptureSetupState },
  ): Promise<string | null> {
    if (!contentRoot) return null;
    // The element lives in THIS (iframe) document — `html-to-image` runs
    // here so it can clone the real subtree + inline its fonts/images.
    // The parent frame's `document.querySelector` can't reach it at all.
    const el = findElByNodeId(contentRoot, vpPrefix, nodeId);
    if (!el) {
      trace.action('canvas-sandbox:captureElement:not-found', { nodeId, vpPrefix });
      return null;
    }
    const culledEl = (el.getAttribute('data-culled') === 'true' ? el : el.closest('[data-culled]')) as HTMLElement | null;
    const wasCulled = !!culledEl && culledEl.style.display === 'none';
    if (wasCulled && culledEl) {
      culledEl.style.display = '';
    }

    const setup = opts.setupState;
    const prevElScrollTop = el.scrollTop;
    const scrollTarget = typeof document !== 'undefined'
      ? ((document.scrollingElement ?? document.documentElement) as HTMLElement | null)
      : null;
    const prevDocScrollTop = scrollTarget ? scrollTarget.scrollTop : 0;
    const variantTarget = setup?.forceVariant !== undefined
      ? (el.hasAttribute('data-variant') ? el : (el.closest('[data-variant]') as HTMLElement | null) ?? el)
      : null;
    const hadVariantAttr = variantTarget ? variantTarget.hasAttribute('data-variant') : false;
    const prevVariantAttr = variantTarget ? variantTarget.getAttribute('data-variant') : null;

    try {
      if (setup?.scrollToY !== undefined) {
        el.scrollTop = setup.scrollToY;
        if (scrollTarget && scrollTarget !== el) {
          scrollTarget.scrollTop = setup.scrollToY;
        }
      }
      if (variantTarget && setup?.forceVariant !== undefined) {
        variantTarget.setAttribute('data-variant', setup.forceVariant);
      }

      await settleSandboxDom(el, {
        finishFiniteAnimations: setup?.finishFiniteAnimations,
      });

      // SVG: real vector art when the subtree has a vector form (svg graphics
      // + plain boxes). html-to-image's toSvg is a <foreignObject> picture of
      // the HTML — every importer strips that, so the file came back EMPTY when
      // dropped into Revyme (2026-10-19). It stays the fallback for text,
      // images, shadows… which it is the only faithful rendering of.
      if (opts.format === 'svg') {
        const vector = exportVectorSvg(el);
        if ('svg' in vector) {
          trace.action('canvas-sandbox:captureElement:svg-vector', { nodeId, size: vector.svg.length });
          return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(vector.svg);
        }
        trace.action('canvas-sandbox:captureElement:svg-html-fallback', { nodeId, reason: vector.reason });
      }
      const htmlToImage = await import('html-to-image');
      // `html-to-image` clones the node and renders the clone standalone,
      // so the canvas pan/zoom transform on `contentRoot` does NOT scale
      // the capture — it's always at the element's natural CSS size ×
      // pixelRatio. The normalization pins the canvas to the border box and
      // zeroes the clone's own placement so the pixels fill it exactly.
      const norm = buildCaptureNormalization(el);
      const fontEmbedCSS = opts.skipFonts ? '' : await collectSandboxFontEmbedCSS(el);
      trace.action('canvas-sandbox:captureElement', {
        nodeId,
        vpPrefix,
        format: opts.format,
        width: norm.width,
        height: norm.height,
        embeddedFontBytes: fontEmbedCSS.length,
      });
      const base = {
        pixelRatio: opts.pixelRatio,
        cacheBust: false,
        imagePlaceholder: 'data:image/svg+xml;charset=utf-8,<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>',
        onImageErrorHandler: () => true,
        backgroundColor: opts.backgroundColor,
        width: norm.width,
        height: norm.height,
        style: norm.style as Partial<CSSStyleDeclaration>,
        skipFonts: true,
        ...(fontEmbedCSS ? { fontEmbedCSS } : {}),
      };
      if (opts.format === 'svg') {
        return await htmlToImage.toSvg(el, base);
      }

      if (typeof htmlToImage.toCanvas === 'function') {
        const canvasOpts = opts.format === 'jpeg' ? { ...base, quality: 0.95 } : base;
        let canvas = await htmlToImage.toCanvas(el, canvasOpts);
        const ctx = canvas?.getContext?.('2d') ?? null;
        if (ctx) {
          const w = canvas.width;
          const h = canvas.height;
          const isBlank =
            w === 0 ||
            h === 0 ||
            isMonotoneRgbaBuffer(ctx.getImageData(0, 0, w, h).data);
          if (isBlank && hasVisibleChildren(el)) {
            trace.warn('canvas-sandbox:captureElement:blank-frame-retry', {
              nodeId,
              vpPrefix,
              format: opts.format,
              width: w,
              height: h,
            });
            await settleSandboxDom(el, { finishFiniteAnimations: false });
            canvas = await htmlToImage.toCanvas(el, canvasOpts);
          }
          return canvas.toDataURL(opts.format === 'jpeg' ? 'image/jpeg' : 'image/png', 0.95);
        }
      }

      if (opts.format === 'jpeg') {
        return await htmlToImage.toJpeg(el, { ...base, quality: 0.95 });
      }
      return await htmlToImage.toPng(el, base);
    } catch (err) {
      trace.warn('canvas-sandbox:captureElement-failed', err);
      return null;
    } finally {
      if (setup?.scrollToY !== undefined) {
        el.scrollTop = prevElScrollTop;
        if (scrollTarget && scrollTarget !== el) {
          scrollTarget.scrollTop = prevDocScrollTop;
        }
      }
      if (variantTarget) {
        if (hadVariantAttr && prevVariantAttr !== null) {
          variantTarget.setAttribute('data-variant', prevVariantAttr);
        } else {
          variantTarget.removeAttribute('data-variant');
        }
      }
      if (wasCulled && culledEl) {
        culledEl.style.display = 'none';
      }
    }
}
