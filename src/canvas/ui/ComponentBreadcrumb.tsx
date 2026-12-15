// ComponentBreadcrumb.tsx — DynamicToolbar matching old builder design.
// Full-width bar at the top of the canvas when editing a component file.
// Shows: [Page button] > [Component1] > [Component2] breadcrumb navigation.
// Visible whenever activeFile is a component file — not just when entered via double-click.

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { nextFrames } from '@/shared/dom-utils';
import { createPortal } from 'react-dom';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import { activeFilePathAtom, activeCodeAtom, componentBreadcrumbAtom, healBreadcrumbTrail, getFileDisplayName, isMasterFilePath, isComponentLikeFilePath, isTemplateFilePath, getRouteGroup, getHomePageFilePath, getSlugPageParentFile, syncUrlToPage } from '@/code/project/active-file-store';
import { selectedIdsAtom, nodesAtom } from '@/code/stores/store';
import { cssRulesIndexAtom } from '@/code/stores/css-rules-store';
import {
  detectCodeComponentBreakpoints,
  type CodeComponentBreakpoint,
} from '@/code/components/code-component-breakpoints';
import {
  isVisualCodeComponentModeAtom,
  codeComponentInspectContextAtom,
} from '@/code/stores/code-component-inspect-store';
import { componentEditorFileAtom } from '@/code/stores/component-editor-store';
import { overlayEditingIdAtom, overlayCallsAtom } from '@/code/stores/overlay-store';
import { suppressSelectionOverlayAtom } from '@/code/stores/editor-store';
import { collectionDataAtom } from '@/code/stores/cms-store';
import { previewSlugByFileAtom, slugPageReferrerByFileAtom } from '@/code/stores/cms-page-store';
import { parseCmsPageMeta, cmsItemDisplayLabel, prettyCollectionName } from '@/code/project/cms-page-ops';
import { openCmsEditorAtom } from '@/code/stores/cms-editor-store';
import { leftPanelAtom } from '@/code/stores/left-panel-store';
import { flushNow, syncQueueCode } from '@/code/mutation/mutation-queue';
import { pushHistoryNavigation } from '@/code/mutation/history';
import { projectFS, projectVersionAtom } from '@/code/project/project-fs';
import { parseCanvasConfig, defaultViewports } from '@/code/project/canvas-config';
import { startOf } from '@/code/project/breakpoint-ladder';
import type { ViewportConfig } from '@/shared/types';
import { zoomToFit, zoomToFitCanvasBounds, cameraStash, transformManager } from '@/canvas/transform';
import { getContentRoot } from '@/canvas/node-ops';
import { computeFileEntryBounds } from '@/canvas/component-navigation';
import { PageDocumentIcon, ComponentClusterIcon, TemplateIcon, CmsIcon, CmsItemIcon, ReloadIcon } from '@/shared/icons';
import Breadcrumb, { type BreadcrumbSegment } from '@/design-system/Breadcrumb';
import VariableModal from '@/editor/ui/VariableModal';
import { trace } from '@/shared/debug-trace';

/** Short origin label shown next to a detected breakpoint option in the width dropdown. */
function formatBreakpointHint(bp: CodeComponentBreakpoint): string {
  if (bp.selectors.length > 1) return `${bp.selectors[0]} +${bp.selectors.length - 1}`;
  if (bp.selectors.length === 1) return bp.selectors[0];
  return bp.source === 'globals-class' ? 'globals.css' : '<style>';
}

export default function ComponentBreadcrumb() {
  const rawBreadcrumb = useAtomValue(componentBreadcrumbAtom);
  const [activeFile, setActiveFile] = useAtom(activeFilePathAtom);
  // Render-time heal (see healBreadcrumbTrail): never show the active file
  // as its own ancestor, nor a deleted file, nor a duplicated crumb — the
  // stack can go stale on navigations that bypass the push paths.
  const breadcrumb = useMemo(
    () => healBreadcrumbTrail(rawBreadcrumb, activeFile, (p) => projectFS.readFile(p) != null),
    [rawBreadcrumb, activeFile],
  );
  const setBreadcrumb = useSetAtom(componentBreadcrumbAtom);
  const setSelectedIds = useSetAtom(selectedIdsAtom);
  const selectedIds = useAtomValue(selectedIdsAtom);
  const setSuppressSelectionOverlay = useSetAtom(suppressSelectionOverlayAtom);
  // For the slug-page base: when the breadcrumb's root page is a CMS `[slug]`
  // detail page, the base shows [Collection] › [Item] (the previewed record)
  // instead of a single page segment — additive, so entering a component from
  // a slug page keeps the CMS context navigable. Same data the slug
  // breadcrumb uses.
  const collectionData = useAtomValue(collectionDataAtom);
  const previewSlugMap = useAtomValue(previewSlugByFileAtom);
  const referrerMap = useAtomValue(slugPageReferrerByFileAtom);
  const openCmsEditor = useSetAtom(openCmsEditorAtom);
  const setLeftPanel = useSetAtom(leftPanelAtom);
  const [variablesOpen, setVariablesOpen] = useState(false);
  const isVisualCodeComponentMode = useAtomValue(isVisualCodeComponentModeAtom);
  const [inspectContext, setInspectContext] = useAtom(codeComponentInspectContextAtom);
  const activeCode = useAtomValue(activeCodeAtom);
  const cssRulesIndex = useAtomValue(cssRulesIndexAtom);
  const nodes = useAtomValue(nodesAtom);
  const setComponentEditorFile = useSetAtom(componentEditorFileAtom);
  const initialInstanceWidthRef = useRef<{ filePath: string; width: number } | null>(null);
  const [widthPreset, setWidthPreset] = useState<string>('instance');

  if (!inspectContext) {
    initialInstanceWidthRef.current = null;
  } else if (
    !initialInstanceWidthRef.current ||
    initialInstanceWidthRef.current.filePath !== inspectContext.filePath
  ) {
    initialInstanceWidthRef.current = {
      filePath: inspectContext.filePath,
      width: inspectContext.artboardWidth,
    };
  }

  const inspectFilePath = inspectContext?.filePath ?? null;
  useEffect(() => {
    setWidthPreset('instance');
  }, [inspectFilePath]);

  const projectVersion = useAtomValue(projectVersionAtom);
  const originPageCode = isVisualCodeComponentMode && projectVersion >= 0
    ? (() => {
        const originPath = breadcrumb.length > 0 ? breadcrumb[0] : getHomePageFilePath();
        return originPath ? projectFS.readFile(originPath) : null;
      })()
    : null;
  const pageViewports = useMemo<ViewportConfig[]>(() => {
    if (!isVisualCodeComponentMode) return [];
    const parsed = originPageCode ? parseCanvasConfig(originPageCode) : null;
    if (parsed?.viewports?.length) return parsed.viewports;
    return defaultViewports();
  }, [isVisualCodeComponentMode, originPageCode]);
  const primaryPageViewports = useMemo(
    () => pageViewports.filter((vp) => vp.isPrimary),
    [pageViewports],
  );
  const replicaPageViewports = useMemo(
    () => pageViewports.filter((vp) => !vp.isPrimary),
    [pageViewports],
  );
  const pageReplicaMaxWidths = useMemo(
    () => new Set(replicaPageViewports.map((vp) => vp.width)),
    [replicaPageViewports],
  );

  const detectedBreakpoints = useMemo<CodeComponentBreakpoint[]>(() => {
    if (!isVisualCodeComponentMode || !activeCode) return [];
    return detectCodeComponentBreakpoints(activeCode, cssRulesIndex, {
      filePath: activeFile,
      nodes,
    });
  }, [isVisualCodeComponentMode, activeCode, cssRulesIndex, activeFile, nodes]);

  const extraBreakpoints = useMemo(
    () =>
      detectedBreakpoints.filter(
        (bp) => bp.queryType !== 'max-width' || !pageReplicaMaxWidths.has(bp.width),
      ),
    [detectedBreakpoints, pageReplicaMaxWidths],
  );
  const editableExtraBreakpoints = useMemo(
    () => extraBreakpoints.filter((bp) => bp.editable),
    [extraBreakpoints],
  );
  const readOnlyPreviewBreakpoints = useMemo(
    () => extraBreakpoints.filter((bp) => !bp.editable),
    [extraBreakpoints],
  );
  const activeMinWidthPreview = useMemo(() => {
    if (!widthPreset.startsWith('bp-min:')) return null;
    const parsed = Number(widthPreset.slice(7));
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }, [widthPreset]);
  // Overlay-edit mode: this top bar (the only top chrome on a component master,
  // which has no per-viewport headers) becomes the standard "Editing Overlay"
  // + Exit affordance, REPLACING the breadcrumb so it isn't hidden behind it.
  const [overlayEditingId, setOverlayEditingId] = useAtom(overlayEditingIdAtom);
  const overlayCalls = useAtomValue(overlayCallsAtom);
  const exitOverlayEdit = () => {
    const oid = overlayEditingId;
    setOverlayEditingId(null);
    const call = overlayCalls.find(c => c.overlayId === oid);
    if (call?.config.triggerId) setSelectedIds([call.config.triggerId]);
    trace.action('breadcrumb:overlay-edit-exit', { overlayId: oid });
  };

  // Show the breadcrumb for both regular components AND icon-set masters
  // — they share the same "user is editing a master, breadcrumb back to a
  // page" UX. Icon-set files get the in-canvas "+" placeholder card via
  // AddVectorUI; nothing extra needs to live in the breadcrumb.
  // Templates (LayoutClient.tsx) are component-like masters too — show the
  // breadcrumb so the user can exit back to the page that opened the template.
  if (!isMasterFilePath(activeFile) && !isTemplateFilePath(activeFile)) return null;

  const hasBreadcrumb = breadcrumb.length > 0;

  const switchWithZoom = (targetFile: string, switchFn: () => void) => {
    // Pre-zoom: snap the camera to the target file's bounds BEFORE
    // changing activeFile, so the iframe re-renders with the new
    // content already at the correct zoom. Same approach as
    // `enterComponentFile` — eliminates the "wrong-zoom flash" the
    // old opacity-on-wrapper hack couldn't fully hide (React
    // reconciles the wrapper's `style` on every render, wiping any
    // imperative opacity write). When bounds can't be computed
    // synchronously (file missing metadata, etc.), fall back to the
    // post-switch zoom-to-fit on the iframe-once-rendered.
    //
    // Either path also suppresses the SelectionBorder overlay until
    // after the iframe has pushed fresh rect-cache entries. Without
    // this the overlay's RAF poll reads stale rects from the
    // previous file for ~1 frame and visibly flashes huge before
    // snapping back. Two rAFs is enough — first frame for the
    // iframe to commit the patched DOM, second for the bridge's
    // batched rect push to land in the cache.
    setSuppressSelectionOverlay(true);
    setInspectContext(null);
    const releaseOverlay = () => {
      nextFrames(2, () => {
        setSuppressSelectionOverlay(false);
      });
    };

    // Restore the user's previous camera if we stashed one when they
    // entered the master. This is what makes "back to page" feel
    // continuous: the user lands at the EXACT pan/zoom they were at
    // before the master edit, not at a generic page-fit. Falls
    // through to the synchronous `computeFileEntryBounds` pre-zoom
    // when no stash entry exists (fresh project, file deleted /
    // recreated, etc.).
    const stashed = cameraStash.get(targetFile);
    if (stashed) {
      transformManager.setTransform(stashed);
      switchFn();
      releaseOverlay();
      trace.action('breadcrumb:restore-stashed-camera', { targetFile, ...stashed });
      return;
    }

    const preBounds = computeFileEntryBounds(targetFile);
    if (preBounds) {
      zoomToFitCanvasBounds(preBounds, true);
      switchFn();
      releaseOverlay();
      trace.action('breadcrumb:pre-zoom', { targetFile, ...preBounds });
      return;
    }
    // Fallback path — opacity dip on the iframe element directly
    // (NOT the wrapper, which React reconciles every render). One
    // setTimeout to give the iframe a moment to commit the new
    // content before zoom-to-fit reads its rects.
    const iframe = document.querySelector('[data-canvas-iframe]') as HTMLElement | null;
    if (iframe) iframe.style.opacity = '0';
    switchFn();
    setTimeout(() => {
      const el = getContentRoot();
      if (el) zoomToFit(el, true);
      if (iframe) iframe.style.opacity = '1';
      releaseOverlay();
    }, 100);
  };

  const handleNavigateToPage = () => {
    // Fallback when the breadcrumb is empty: the canvas-editable Home — the
    // CLIENT body (`app/page.client.tsx`), not the server wrapper — resolved
    // via getHomePageFilePath so a route-grouped home (`app/(Body)/
    // page.client.tsx`) is found instead of a non-existent bare path that
    // would land on a blank editor.
    const targetFile = hasBreadcrumb ? breadcrumb[0] : getHomePageFilePath();
    trace.action('breadcrumb:exit-to-page', { from: activeFile, to: targetFile });
    // Where the user is LEAVING — undo walks them back here (the navigation is
    // its own history step; see pushHistoryNavigation).
    const navFrom = { activeFile, uiLocation: { breadcrumb }, selection: selectedIds };
    const freshCode = projectFS.readFile(activeFile);
    if (freshCode) syncQueueCode(freshCode);
    flushNow();
    switchWithZoom(targetFile, () => {
      setActiveFile(targetFile);
      setBreadcrumb([]);
      setSelectedIds([]);
      // Keep the `?page=` query in sync. The `switchActiveFile` helper
      // does this for every other navigation flow (Library jump, dbl-
      // click instance, enterComponentFile); the breadcrumb path takes
      // the manual `setActiveFile` route to thread its pre-zoom
      // ordering and was missing the URL update. Without this the URL
      // stays on `?page=component:Xyz` after the user exits to the
      // page, so a reload drops them back into the master.
      syncUrlToPage(targetFile);
      pushHistoryNavigation(navFrom);
    });
  };

  const handleNavigateToComponent = (index: number) => {
    if (!hasBreadcrumb) return;
    const targetFile = breadcrumb[index + 1];
    if (!targetFile || targetFile === activeFile) return;
    trace.action('breadcrumb:navigate-component', { from: activeFile, to: targetFile, level: index });
    const navFrom = { activeFile, uiLocation: { breadcrumb }, selection: selectedIds };
    const freshCode = projectFS.readFile(activeFile);
    if (freshCode) syncQueueCode(freshCode);
    flushNow();
    switchWithZoom(targetFile, () => {
      setActiveFile(targetFile);
      setBreadcrumb(breadcrumb.slice(0, index + 1));
      setSelectedIds([]);
      // Same URL-sync gap as `handleNavigateToPage` — jumping to an
      // intermediate breadcrumb segment also needs to write the new
      // file's slug into the URL so reload lands on it.
      syncUrlToPage(targetFile);
      pushHistoryNavigation(navFrom);
    });
  };

  // Navigate to the ORIGIN page that preceded the slug page (the leading
  // segment when breadcrumb[0] is a `[slug]` detail page). Exits the whole
  // component + slug context: switches to the origin and clears the breadcrumb.
  const handleNavigateToOrigin = (originFile: string) => {
    if (!originFile || originFile === activeFile) return;
    trace.action('breadcrumb:navigate-origin', { from: activeFile, to: originFile });
    const navFrom = { activeFile, uiLocation: { breadcrumb }, selection: selectedIds };
    const freshCode = projectFS.readFile(activeFile);
    if (freshCode) syncQueueCode(freshCode);
    flushNow();
    switchWithZoom(originFile, () => {
      setActiveFile(originFile);
      setBreadcrumb([]);
      setSelectedIds([]);
      syncUrlToPage(originFile);
      // Back to a PAGE → return the left panel to the Pages tab (the collection
      // segment may have left it on the CMS panel).
      setLeftPanel('pages-layers');
      pushHistoryNavigation(navFrom);
    });
  };

  // The Home page's route slug resolves to '/' (empty slug). Show the
  // word "Home" for it — and for the empty-breadcrumb fallback —
  // instead of a bare slash. Non-home pages keep their slug (e.g. /about).
  const rawPageName = hasBreadcrumb ? getFileDisplayName(breadcrumb[0]) : '/';
  const pageName = rawPageName === '/' ? 'Home' : rawPageName;

  // Keep file paths around so we can recolor icon-set segments.
  // Purple (`#a78bfa` / `--accent-secondary`) is reserved for real
  // components — icon sets (`icons/`)
  // share the master-file plumbing but render in the blue
  // `--accent` everywhere else in the UI.
  const componentFiles = [
    ...(hasBreadcrumb ? breadcrumb.slice(1) : []),
    activeFile,
  ];

  // Base segment(s). When the root page (breadcrumb[0]) is a CMS `[slug]`
  // detail page, the base is TWO segments — [Collection] › [Item] — mirroring
  // the SlugPageBreadcrumb so the CMS context stays visible + navigable after
  // entering a component from a slug page (standard additive breadcrumb).
  // The Item segment navigates BACK to the slug page (= handleNavigateToPage).
  const slugBaseSegments: BreadcrumbSegment[] | null = (() => {
    if (!hasBreadcrumb) return null;
    const baseCode = projectFS.readFile(breadcrumb[0]);
    const cmsMeta = baseCode ? parseCmsPageMeta(baseCode) : null;
    if (cmsMeta?.kind !== 'detail') return null;
    const items = collectionData.get(cmsMeta.collection) ?? [];
    const slug = previewSlugMap.get(breadcrumb[0]) ?? items[0]?._slug ?? null;
    const item = items.find((i) => i._slug === slug) ?? items[0] ?? null;
    const openCmsCollection = () => {
      openCmsEditor({ collection: cmsMeta.collection, itemId: items[0]?._id ?? null });
      trace.action('breadcrumb:open-cms', { collection: cmsMeta.collection });
    };
    // Leading ORIGIN segment — the page that preceded the slug page (recorded
    // referrer, else the slug page's parent route), so the chain reads
    // [Origin] › [Collection] › [Item] › [Component…] and stays navigable back.
    const originFile = referrerMap.get(breadcrumb[0]) ?? getSlugPageParentFile(breadcrumb[0]);
    const originValid = !!originFile && originFile !== breadcrumb[0] && projectFS.exists(originFile);
    const originSeg: BreadcrumbSegment[] = originValid
      ? [{
          label: (() => { const r = getFileDisplayName(originFile!); return r === '/' ? 'Home' : r; })(),
          icon: <PageDocumentIcon size={14} className="text-[var(--text-secondary)]" />,
          color: 'var(--text-secondary)',
          onClick: () => handleNavigateToOrigin(originFile!),
        }]
      : [];
    return [
      ...originSeg,
      {
        label: prettyCollectionName(cmsMeta.collection),
        icon: <CmsIcon width={14} height={14} />,
        color: 'var(--text-secondary)',
        // Collection segment → open the CMS editor overlay (collection + first item).
        onClick: openCmsCollection,
      },
      {
        label: cmsItemDisplayLabel(item, slug),
        icon: <CmsItemIcon size={14} />,
        color: 'var(--text-secondary)',
        onClick: handleNavigateToPage,
      },
    ];
  })();

  const segments: BreadcrumbSegment[] = [
    ...(slugBaseSegments ?? [{
      label: pageName,
      icon: <PageDocumentIcon size={14} className="text-[var(--text-secondary)]" />,
      color: 'var(--text-secondary)',
      onClick: handleNavigateToPage,
    }]),
    ...componentFiles.map((filePath, index) => ({
      // A template segment shows the route-group/template name (e.g. "Main"),
      // not the bare "LayoutClient" file name. Components keep their @name.
      label: isTemplateFilePath(filePath)
        ? (() => { const g = getRouteGroup(filePath); return g ? g.charAt(0).toUpperCase() + g.slice(1) : 'Template'; })()
        : getFileDisplayName(filePath),
      // A template segment gets the template glyph (rect + rows, same as the
      // Library panel + FileExplorer); real components keep the cluster icon.
      icon: isTemplateFilePath(filePath) ? <TemplateIcon size={14} /> : <ComponentClusterIcon size={14} />,
      // Templates are component-like → secondary accent, same as real components.
      color: isComponentLikeFilePath(filePath) ? 'var(--accent-secondary)' : 'var(--accent)',
      onClick: index < componentFiles.length - 1 ? () => handleNavigateToComponent(index) : undefined,
    })),
  ];

  // The in-canvas "+" placeholder card (AddVectorUI.tsx) is the single
  // "add a new vector" affordance on icon-set masters, mirroring the reference's
  // variant-row "+" card. The redundant toolbar button that used to live
  // here was removed because two affordances for the same action made
  // the master toolbar feel busy.

  // z-[9000] sits ABOVE every canvas-overlay layer (CanvasRulers
  // chrome at 4900–4910, RulerGuides at 4895, position-indicator
  // pills at 4902, drag-preview lines at 4905, AddVariantUI at 2001)
  // so the breadcrumb cleanly covers any of them that visually overlap
  // the top 52 px chrome strip — and stays below the side headers
  // (z-9999) which need to remain on top of everything in the editor.
  return createPortal(
    <div
      // Full-width top strip between the side chrome (the original layout,
      // restored 2026-08-20) — with the GLASS surface on a backdrop child.
      // The glass must NOT sit on the container itself: backdrop-filter
      // makes an element the containing block for fixed descendants, which
      // would hijack any fixed-positioned children's viewport coords.
      className="fixed h-[52px] px-4 flex items-center left-[308px] right-[260px] isolate z-[9000] top-0"
      data-dynamic-toolbar="true"
    >
      <div
        aria-hidden
        className="absolute inset-0 -z-10 border-b border-[var(--border-light)]"
        style={{
          background: 'color-mix(in srgb, var(--bg-surface) 93%, transparent)',
          backdropFilter: 'blur(18px) saturate(1.15)',
          WebkitBackdropFilter: 'blur(18px) saturate(1.15)',
        } as React.CSSProperties}
      />
      {overlayEditingId ? (
        /* OVERLAY EDIT — keep the SAME bar (background unchanged); just swap the
           breadcrumb for an accent-secondary "Editing Overlay" pill on the left and
           an "Exit" pill on the right. Both reuse the breadcrumb/Variables pill design. */
        <>
          <div
            className="px-2 h-[30px] flex items-center gap-1.5 text-xs font-medium text-[var(--accent-secondary-fg)] cut-corners whitespace-nowrap select-none"
            style={{ backgroundColor: 'var(--accent-secondary)' }}
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z" /></svg>
            Editing Overlay
          </div>
          <div className="flex-1" />
          <button
            onClick={exitOverlayEdit}
            className="px-2 h-[30px] flex items-center text-xs font-medium text-[var(--accent-secondary-fg)] cut-corners transition-all hover:brightness-110 whitespace-nowrap"
            style={{ backgroundColor: 'var(--accent-secondary)' }}
          >
            Exit
          </button>
        </>
      ) : (
        <>
          <Breadcrumb segments={segments} />

          {isVisualCodeComponentMode && inspectContext && (
            <div className="flex items-center gap-2 ml-3 shrink-0" data-testid="visual-code-controls">
              <div
                className="flex items-center p-0.5 h-[30px] bg-[var(--grid-line)] border border-[var(--control-border)] cut-corners cut-border [--cut-border-color:var(--control-border)]"
                role="group"
                aria-label="Component editor mode"
              >
                <button
                  type="button"
                  data-testid="visual-code-mode-visual"
                  aria-pressed="true"
                  className="px-2 h-[24px] text-xs font-medium cut-corners bg-[var(--accent)] text-[var(--accent-fg)] transition-colors cursor-default whitespace-nowrap"
                  style={{ border: 'none' }}
                >
                  Visual
                </button>
                <button
                  type="button"
                  data-testid="visual-code-mode-code"
                  aria-pressed="false"
                  onClick={() => {
                    trace.action('breadcrumb:switch-to-code', { file: activeFile });
                    setComponentEditorFile(activeFile);
                  }}
                  title="Open Code Editor"
                  className="px-2 h-[24px] text-xs font-medium cut-corners text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition-colors cursor-pointer whitespace-nowrap"
                  style={{ border: 'none', backgroundColor: 'transparent' }}
                >
                  Code
                </button>
              </div>

              <select
                aria-label="Artboard width"
                data-testid="visual-code-width-select"
                value={widthPreset}
                onChange={(e) => {
                  const preset = e.target.value;
                  const instanceWidth = initialInstanceWidthRef.current?.width ?? inspectContext.artboardWidth;
                  let nextWidth = instanceWidth;
                  let nextBp: number | null = null;
                  if (preset === 'instance') {
                    nextWidth = instanceWidth;
                    nextBp = null;
                  } else if (preset.startsWith('vp:')) {
                    const vpId = preset.slice(3);
                    const vp = pageViewports.find((v) => v.id === vpId);
                    if (vp) {
                      nextWidth = startOf(vp);
                      nextBp = vp.isPrimary ? null : vp.width;
                    }
                  } else if (preset.startsWith('bp:')) {
                    const parsed = Number(preset.slice(3));
                    if (Number.isFinite(parsed) && parsed > 0) {
                      nextWidth = parsed;
                      nextBp = parsed;
                    }
                  } else if (preset.startsWith('bp-min:')) {
                    const parsed = Number(preset.slice(7));
                    if (Number.isFinite(parsed) && parsed > 0) {
                      nextWidth = parsed;
                      nextBp = null;
                    }
                  }
                  setWidthPreset(preset);
                  trace.action('breadcrumb:code-component-width', {
                    preset,
                    width: nextWidth,
                    activeBreakpointWidth: nextBp,
                  });
                  setInspectContext((prev) =>
                    prev
                      ? { ...prev, artboardWidth: nextWidth, activeBreakpointWidth: nextBp }
                      : prev,
                  );
                }}
                className="h-[30px] px-2 text-xs font-medium bg-[var(--grid-line)] text-[var(--text-primary)] border border-[var(--control-border)] hover:border-[var(--border-focus)] cut-corners cut-border [--cut-border-color:var(--control-border)] outline-none cursor-pointer"
              >
                <optgroup label="Base styles (editable)">
                  <option value="instance">
                    Instance ({initialInstanceWidthRef.current?.width ?? inspectContext.artboardWidth}px) · Base
                  </option>
                  {primaryPageViewports.map((vp) => (
                    <option key={`vp:${vp.id}`} value={`vp:${vp.id}`}>
                      {vp.label} {startOf(vp)}px · Base
                    </option>
                  ))}
                </optgroup>
                {replicaPageViewports.length > 0 && (
                  <optgroup label="Page breakpoints (@media max-width · editable)">
                    {replicaPageViewports.map((vp) => {
                      const previewWidth = startOf(vp);
                      const maxWidth = vp.width;
                      const isInCode = detectedBreakpoints.some(
                        (b) => b.queryType === 'max-width' && b.width === maxWidth,
                      );
                      const rangeLabel = previewWidth !== maxWidth
                        ? `${vp.label} (${previewWidth}px) → ≤ ${maxWidth}px`
                        : `${vp.label} ≤ ${maxWidth}px`;
                      return (
                        <option key={`vp:${vp.id}`} value={`vp:${vp.id}`}>
                          {rangeLabel} · Editable ({isInCode ? 'in code' : 'new'})
                        </option>
                      );
                    })}
                  </optgroup>
                )}
                {editableExtraBreakpoints.length > 0 && (
                  <optgroup label="Component CSS breakpoints (@media max-width · editable)">
                    {editableExtraBreakpoints.map((bp) => (
                      <option key={`bp:${bp.width}`} value={`bp:${bp.width}`}>
                        ≤ {bp.width}px · Editable ({formatBreakpointHint(bp)})
                      </option>
                    ))}
                  </optgroup>
                )}
                {readOnlyPreviewBreakpoints.length > 0 && (
                  <optgroup label="Preview only (@media min-width · read-only)">
                    {readOnlyPreviewBreakpoints.map((bp) => (
                      <option key={`bp-min:${bp.width}`} value={`bp-min:${bp.width}`}>
                        ≥ {bp.width}px · Preview only ({formatBreakpointHint(bp)})
                      </option>
                    ))}
                  </optgroup>
                )}
              </select>

              {inspectContext.activeBreakpointWidth ? (
                <span
                  data-testid="visual-code-bp-scope"
                  title={`Editable breakpoint: style edits write to @media (max-width: ${inspectContext.activeBreakpointWidth}px) overrides`}
                  className="px-2 h-[24px] flex items-center gap-1 text-[11px] font-medium text-[var(--accent-text)] bg-[var(--accent-subtle,rgba(99,102,241,0.12))] border border-[var(--accent-border,var(--control-border))] cut-corners whitespace-nowrap select-none"
                >
                  <span className="w-1.5 h-1.5 rounded-full bg-[var(--accent)] shrink-0" />
                  Edits: @media ≤{inspectContext.activeBreakpointWidth}px
                </span>
              ) : activeMinWidthPreview != null ? (
                <span
                  data-testid="visual-code-preview-only-scope"
                  title={`Preview only: @media (min-width: ${activeMinWidthPreview}px) rules cannot be edited visually. Any style edits apply to Base styles.`}
                  className="px-2 h-[24px] flex items-center gap-1 text-[11px] font-medium bg-amber-500/15 text-amber-400 border border-amber-500/30 cut-corners whitespace-nowrap select-none"
                >
                  <svg
                    width="10"
                    height="10"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                    className="shrink-0"
                  >
                    <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                    <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                  </svg>
                  Preview only (≥{activeMinWidthPreview}px) · Edits → Base
                </span>
              ) : (
                <span
                  data-testid="visual-code-base-scope"
                  title="Editing Base styles (inline style or base CSS class). Select Tablet ≤810px, Mobile ≤390px, or a ≤Npx breakpoint to edit @media overrides."
                  className="px-2 h-[24px] flex items-center text-[11px] font-medium text-[var(--text-secondary)] bg-[var(--button-secondary-bg,rgba(255,255,255,0.06))] border border-[var(--border-light)] cut-corners whitespace-nowrap select-none"
                >
                  Edits: Base
                </span>
              )}

              <button
                type="button"
                data-testid="visual-code-reset-state"
                onClick={() => {
                  trace.action('breadcrumb:reset-code-component-state', { file: activeFile });
                  setInspectContext((prev) => (prev ? { ...prev, remountNonce: prev.remountNonce + 1 } : prev));
                }}
                title="Reset State"
                aria-label="Reset State"
                className="flex items-center gap-1 px-2 h-[30px] text-xs font-medium bg-[var(--grid-line)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] border border-[var(--control-border)] hover:border-[var(--border-focus)] cut-corners cut-border [--cut-border-color:var(--control-border)] transition-colors cursor-pointer whitespace-nowrap"
              >
                <ReloadIcon className="w-3.5 h-3.5 shrink-0" />
                <span>Reset</span>
              </button>

              {inspectContext.editability.level === 1 && (
                <span
                  data-testid="visual-code-styles-only-badge"
                  title={inspectContext.editability.reason || 'Dynamic structure — styles and CSS classes can be edited visually'}
                  className="px-2 h-[24px] flex items-center text-[11px] font-medium text-[var(--text-secondary)] bg-[var(--button-secondary-bg,rgba(255,255,255,0.06))] border border-[var(--border-light)] cut-corners whitespace-nowrap select-none"
                >
                  Styles only
                </span>
              )}
            </div>
          )}

          {/* Spacer pushes the Variables button to the right edge of the bar. */}
          <div className="flex-1" />

          {/* Variables button — only on real component masters (not icon-set
              masters, which have no variable system). Opens the
              VariableModal in `manage` mode: a read-only browser over the
              component's props/variables. */}
          {isComponentLikeFilePath(activeFile) && (
            <button
              onClick={() => {
                trace.action('breadcrumb:open-variables', { file: activeFile });
                setVariablesOpen(true);
              }}
              className="px-2 h-[30px] flex items-center text-xs font-medium text-[var(--accent-secondary-fg)] cut-corners transition-all hover:brightness-110 whitespace-nowrap"
              style={{ backgroundColor: 'var(--accent-secondary)' }}
            >
              Variables
            </button>
          )}
        </>
      )}

      <VariableModal
        isOpen={variablesOpen}
        onClose={() => setVariablesOpen(false)}
        manage
      />
    </div>,
    document.body
  );
}
