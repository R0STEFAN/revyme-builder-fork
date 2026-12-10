// SelectorBar.tsx — Target Well (Inline vs CSS Class + Combo + Source + Sub-selector)
// and StateStrip (Default, :hover, :active, :focus-visible, ::before, ::after, + extra states, live Eye preview).

import { useState, useMemo, useEffect, useRef, useCallback, type MouseEvent } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { useControl } from '../../controls/ControlProvider';
import {
  styleTargetAtom,
  styleStatePreviewAtom,
  DEFAULT_STYLE_TARGET,
  type StyleTarget,
} from '@/code/stores/style-target-store';
import { cssRulesIndexAtom, projectClassNamesAtom } from '@/code/stores/css-rules-store';
import { containerOverridesAtom } from '@/code/stores/container-query-store';
import { pseudoStylesAtom } from '@/code/stores/pseudo-store';
import { activeLocaleAtom, isDefaultLocaleAtom } from '@/code/stores/locale-store';
import { activeFilePathAtom } from '@/code/project/active-file-store';
import { isVisualCodeComponentModeAtom } from '@/code/stores/code-component-inspect-store';
import { interactingViewportIdAtom } from '@/code/stores/viewport-store';
import { useNodesComputed } from '@/code/stores/node-family';
import { queueMutation, setForceRender } from '@/code/mutation/mutation-queue';
import { buildClassSelector } from '@/code/parsing/css-rules-parser';
import { normalizePseudoKind, type PseudoKind } from '@/code/parsing/pseudo-parser';
import { getCanvasBridge } from '@/canvas/canvas-bridge';
import { StyleRuleInspectorPopup } from './StyleRuleInspectorPopup';
import { getViewportPrefix, getContentRoot, clearLiveSelectorCSS } from '@/canvas/node-ops';
import { trace } from '@/shared/debug-trace';

const CLASS_NAME_RE = /^[a-zA-Z_-][a-zA-Z0-9_-]*$/;

const PRIMARY_STATES: Array<{ label: string; pseudo: PseudoKind | undefined }> = [
  { label: 'Default', pseudo: undefined },
  { label: ':hover', pseudo: 'hover' },
  { label: ':active', pseudo: 'active' },
  { label: ':focus-visible', pseudo: 'focus-visible' },
  { label: '::before', pseudo: 'before' },
  { label: '::after', pseudo: 'after' },
];

const EXTRA_STATES: Array<{ label: string; pseudo: PseudoKind }> = [
  { label: ':focus', pseudo: 'focus' },
  { label: ':focus-within', pseudo: 'focus-within' },
  { label: ':disabled', pseudo: 'disabled' },
  { label: ':checked', pseudo: 'checked' },
  { label: '::placeholder', pseudo: 'placeholder' },
];

const PREVIEW_ATTR_BY_PSEUDO: Partial<Record<string, string>> = {
  hover: 'data-hover-preview',
  active: 'data-active-preview',
  'focus-visible': 'data-focus-visible-preview',
};

function formatPseudoLabel(pseudo: PseudoKind): string {
  if (pseudo.startsWith('custom:')) return pseudo.slice('custom:'.length);
  if (pseudo === 'before' || pseudo === 'after' || pseudo === 'placeholder') return `::${pseudo}`;
  return `:${pseudo}`;
}

function fuzzyMatch(query: string, candidate: string): boolean {
  const q = query.toLowerCase();
  const c = candidate.toLowerCase();
  if (!q) return true;
  if (c.includes(q)) return true;
  let qi = 0;
  for (let ci = 0; ci < c.length && qi < q.length; ci++) {
    if (c[ci] === q[qi]) qi++;
  }
  return qi === q.length;
}

export function SelectorBar() {
  const control = useControl();
  const { node } = control;

  const [styleTarget, setStyleTargetAtom] = useAtom(styleTargetAtom);
  const [statePreview, setStatePreview] = useAtom(styleStatePreviewAtom);
  const cssRulesIndex = useAtomValue(cssRulesIndexAtom);
  const projectClassNames = useAtomValue(projectClassNamesAtom);
  const containerOverridesMap = useAtomValue(containerOverridesAtom);
  const pseudoStylesMap = useAtomValue(pseudoStylesAtom);
  const activeLocale = useAtomValue(activeLocaleAtom);
  const isDefaultLocale = useAtomValue(isDefaultLocaleAtom);
  const activeFilePath = useAtomValue(activeFilePathAtom) || 'app/page.client.tsx';
  const isVisualCodeComponentMode = useAtomValue(isVisualCodeComponentModeAtom);
  const vpId = useAtomValue(interactingViewportIdAtom);

  const [classInput, setClassInput] = useState('');
  const [classDropdownOpen, setClassDropdownOpen] = useState(false);
  const [classInputError, setClassInputError] = useState(false);
  const [moreStatesOpen, setMoreStatesOpen] = useState(false);
  const [customPseudoInput, setCustomPseudoInput] = useState('');
  const [customPseudoError, setCustomPseudoError] = useState(false);
  const [inlineMenuOpen, setInlineMenuOpen] = useState(false);
  const [convertMode, setConvertMode] = useState(false);
  const [convertClassInput, setConvertClassInput] = useState('');
  const [convertClassError, setConvertClassError] = useState(false);

  const addClassWrapperRef = useRef<HTMLDivElement>(null);
  const moreStatesRef = useRef<HTMLDivElement>(null);
  const inlineMenuRef = useRef<HTMLDivElement>(null);
  const [cssInspectorOpen, setCssInspectorOpen] = useState(false);
  const cssInspectorBtnRef = useRef<HTMLButtonElement>(null);

  const applyTarget = useCallback(
    (next: StyleTarget) => {
      trace.action('selector-bar:set-target', { target: next });
      clearLiveSelectorCSS();
      setStyleTargetAtom(next);
      control.setStyleTarget?.(next);
    },
    [setStyleTargetAtom, control],
  );

  // Close dropdowns on outside click
  useEffect(() => {
    if (!classDropdownOpen && !moreStatesOpen && !inlineMenuOpen) return;
    const onMouseDown = (e: globalThis.MouseEvent) => {
      if (classDropdownOpen && addClassWrapperRef.current && !addClassWrapperRef.current.contains(e.target as Node)) {
        setClassDropdownOpen(false);
      }
      if (moreStatesOpen && moreStatesRef.current && !moreStatesRef.current.contains(e.target as Node)) {
        setMoreStatesOpen(false);
      }
      if (inlineMenuOpen && inlineMenuRef.current && !inlineMenuRef.current.contains(e.target as Node)) {
        setInlineMenuOpen(false);
        setConvertMode(false);
        setConvertClassError(false);
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, [classDropdownOpen, moreStatesOpen, inlineMenuOpen]);

  // Reset local inputs when node changes
  const nodeId = node?.id ?? null;
  useEffect(() => {
    setClassInput('');
    setClassDropdownOpen(false);
    setClassInputError(false);
    setMoreStatesOpen(false);
    setInlineMenuOpen(false);
    setConvertMode(false);
    setConvertClassInput('');
    setConvertClassError(false);
  }, [nodeId]);

  const classListKey = (node?.classList ?? []).join(' ');
  const childrenKey = (node?.children ?? []).join(',');
  const activeClassesKey = styleTarget.kind === 'class' ? styleTarget.classes.join(' ') : '';

  // Count how many elements on the page match each class + the active combo,
  // and gather direct child tag/class suggestions for the sub-selector picker.
  const pageStats = useNodesComputed(
    (nodes) => {
      const counts: Record<string, number> = {};
      const ownClasses = classListKey ? classListKey.split(' ').filter(Boolean) : [];
      for (const cls of ownClasses) counts[cls] = 0;

      const activeClasses = activeClassesKey ? activeClassesKey.split(' ').filter(Boolean) : [];
      let activeCount = 0;

      for (const n of nodes.values()) {
        if (!n.classList || n.classList.length === 0) continue;
        for (const cls of ownClasses) {
          if (n.classList.includes(cls)) counts[cls] = (counts[cls] || 0) + 1;
        }
        if (activeClasses.length > 0 && activeClasses.every((c) => n.classList!.includes(c))) {
          activeCount++;
        }
      }

      const childSuggestions: string[] = [];
      const seenSuggestions = new Set<string>(['> img', '> svg']);
      if (nodeId) {
        const current = nodes.get(nodeId);
        const childIds = current?.children ?? (childrenKey ? childrenKey.split(',').filter(Boolean) : []);
        for (const cid of childIds) {
          const child = nodes.get(cid);
          if (!child) continue;
          if (child.classList) {
            for (const cCls of child.classList) {
              const sel = `> .${cCls}`;
              if (!seenSuggestions.has(sel)) {
                seenSuggestions.add(sel);
                childSuggestions.push(sel);
              }
            }
          }
          const tag = child.type?.startsWith('motion.') ? child.type.slice(7) : child.type;
          if (tag && /^[a-z0-9-]+$/i.test(tag)) {
            const tagSel = `> ${tag}`;
            if (!seenSuggestions.has(tagSel)) {
              seenSuggestions.add(tagSel);
              childSuggestions.push(tagSel);
            }
          }
        }
      }

      return { counts, activeCount, childSuggestions };
    },
    [nodeId, classListKey, childrenKey, activeClassesKey],
  );

  // Sync live state preview attribute (`data-hover-preview` / `data-active-preview` / `data-focus-visible-preview`)
  // and `data-state-preview-active` onto the canvas node/root when Eye preview is enabled.
  useEffect(() => {
    if (!nodeId || !statePreview) return;
    const pseudo = styleTarget.pseudo;
    const previewAttr = pseudo ? PREVIEW_ATTR_BY_PSEUDO[pseudo] : undefined;
    if (!previewAttr) return;

    const vpPrefix = getViewportPrefix(vpId);
    const bridge = getCanvasBridge();
    bridge.setAttribute(nodeId, vpPrefix, previewAttr, 'true');
    bridge.setAttribute(nodeId, vpPrefix, 'data-state-preview-active', 'true');
    const contentRoot = getContentRoot();
    contentRoot?.setAttribute('data-state-preview-active', 'true');

    return () => {
      bridge.setAttribute(nodeId, vpPrefix, previewAttr, null);
      bridge.setAttribute(nodeId, vpPrefix, 'data-state-preview-active', null);
      contentRoot?.removeAttribute('data-state-preview-active');
    };
  }, [nodeId, statePreview, styleTarget.pseudo, vpId]);

  const classList = node?.classList ?? [];
  const detectedDynamicClasses = useMemo(() => {
    const raw = node?.detectedDynamicClasses ?? [];
    if (raw.length === 0) return [];
    const staticSet = new Set(classList);
    return raw.filter((c) => !staticSet.has(c));
  }, [node?.detectedDynamicClasses, classList]);
  const allSelectableClasses = useMemo(
    () => [...classList, ...detectedDynamicClasses],
    [classList, detectedDynamicClasses],
  );

  const fuzzySuggestions = useMemo(() => {
    const trimmed = classInput.trim().replace(/^\.+/, '');
    return projectClassNames
      .filter((name) => !classList.includes(name) && fuzzyMatch(trimmed, name))
      .slice(0, 12);
  }, [projectClassNames, classList, classInput]);

  if (!node) return null;

  const hasInlineStyles = Object.keys(node.styles ?? {}).length > 0;
  const nodeContainerOverrides = containerOverridesMap.get(node.id);
  const hasContainerOverrides = !!nodeContainerOverrides && nodeContainerOverrides.size > 0;
  const nodePseudoEntries = pseudoStylesMap.get(node.id);
  const hasInlinePseudos = !!nodePseudoEntries && Object.values(nodePseudoEntries).some((decls) => decls && Object.keys(decls).length > 0);
  const hasAnyInlineStyles = hasInlineStyles || hasContainerOverrides || hasInlinePseudos;

  const clearInlineStylesOnNode = () => {
    const baseKeys = Object.keys(node.styles ?? {});
    if (baseKeys.length > 0) {
      const clearMap: Record<string, string> = {};
      for (const k of baseKeys) clearMap[k] = '';
      queueMutation({
        type: 'updateStyles',
        nodeId: node.id,
        styles: clearMap,
      });
    }
    if (hasContainerOverrides) {
      queueMutation({
        type: 'clearContainerStyles',
        nodeId: node.id,
      });
    }
    if (nodePseudoEntries) {
      for (const [pseudo, decls] of Object.entries(nodePseudoEntries)) {
        if (decls && Object.keys(decls).length > 0) {
          queueMutation({
            type: 'updatePseudoStyle',
            nodeId: node.id,
            pseudo: pseudo as PseudoKind,
            styles: {},
          });
        }
      }
    }
    clearLiveSelectorCSS();
    setForceRender();
  };

  const handleClearInlineStyles = () => {
    if (!hasAnyInlineStyles) return;
    trace.action('selector-bar:clear-inline-styles', { nodeId: node.id });
    clearInlineStylesOnNode();
    setInlineMenuOpen(false);
    setConvertMode(false);
  };

  const handleConvertInlineToClass = (rawName: string) => {
    const trimmed = rawName.trim().replace(/^\.+/, '');
    if (!CLASS_NAME_RE.test(trimmed)) {
      setConvertClassError(true);
      return;
    }
    setConvertClassError(false);

    const filePath = preferredFileForClass(trimmed);
    const baseSelector = `.${trimmed}`;
    const baseStyles: Record<string, string> = { ...(node.styles ?? {}) };

    trace.action('selector-bar:convert-inline-to-class', {
      nodeId: node.id,
      className: trimmed,
      filePath,
      propCount: Object.keys(baseStyles).length,
      breakpointCount: nodeContainerOverrides?.size ?? 0,
    });

    // 1. Copy base inline styles (including typography preset vars & dimensions) to class rule
    queueMutation({
      type: 'updateClassRule',
      filePath,
      selector: baseSelector,
      styles: baseStyles,
      keepEmpty: true,
    });

    // 2. Copy responsive @media / @container overrides on this node into class breakpoints
    if (nodeContainerOverrides) {
      for (const [vpWidth, propsMap] of nodeContainerOverrides.entries()) {
        const bpStyles = Object.fromEntries(propsMap.entries());
        if (Object.keys(bpStyles).length > 0) {
          queueMutation({
            type: 'updateClassRule',
            filePath,
            selector: baseSelector,
            vpWidth,
            styles: bpStyles,
          });
        }
      }
    }

    // 3. Copy inline pseudo styles (:hover, ::before, etc.) into class pseudo rules
    if (nodePseudoEntries) {
      for (const [pseudoKey, decls] of Object.entries(nodePseudoEntries)) {
        if (!decls || Object.keys(decls).length === 0) continue;
        const pseudoSel = buildClassSelector([trimmed], pseudoKey as PseudoKind);
        if (pseudoSel) {
          queueMutation({
            type: 'updateClassRule',
            filePath,
            selector: pseudoSel,
            styles: { ...decls },
          });
        }
      }
    }

    // 4. Clear inline styles + container presets + inline pseudo styles from the element
    clearInlineStylesOnNode();

    // 5. Bind the new class to the element and select it in SelectorBar
    if (!classList.includes(trimmed)) {
      queueMutation({
        type: 'setNodeClasses',
        nodeId: node.id,
        className: [...classList, trimmed].join(' '),
      });
    }

    applyTarget({
      kind: 'class',
      classes: [trimmed],
      filePath,
    });

    setConvertClassInput('');
    setConvertMode(false);
    setInlineMenuOpen(false);
  };

  const preferredFileForClass = (cls: string): string => {
    const existing = cssRulesIndex.find((r) => r.baseClasses.includes(cls));
    if (existing) return existing.filePath;
    if (styleTarget.kind === 'class') return styleTarget.filePath;
    return isVisualCodeComponentMode ? activeFilePath : 'app/globals.css';
  };

  const handleClassChipClick = (cls: string, e: MouseEvent<HTMLButtonElement>) => {
    if (e.shiftKey || e.altKey) {
      if (styleTarget.kind === 'class') {
        const nextSet = new Set(styleTarget.classes);
        if (nextSet.has(cls)) {
          if (nextSet.size > 1) nextSet.delete(cls);
        } else {
          nextSet.add(cls);
        }
        const ordered = allSelectableClasses.filter((c) => nextSet.has(c));
        const finalClasses = ordered.length > 0 ? ordered : Array.from(nextSet);
        applyTarget({
          ...styleTarget,
          classes: finalClasses,
        });
      } else {
        applyTarget({
          kind: 'class',
          classes: [cls],
          filePath: preferredFileForClass(cls),
        });
      }
      return;
    }

    applyTarget({
      kind: 'class',
      classes: [cls],
      filePath: preferredFileForClass(cls),
    });
  };

  const handleRemoveClass = (cls: string) => {
    const remaining = classList.filter((c) => c !== cls);
    trace.action('selector-bar:remove-class', { nodeId: node.id, cls, remaining });
    queueMutation({
      type: 'setNodeClasses',
      nodeId: node.id,
      className: remaining.join(' '),
    });
    if (styleTarget.kind === 'class' && styleTarget.classes.includes(cls)) {
      const nextActive = styleTarget.classes.filter((c) => c !== cls);
      if (nextActive.length > 0) {
        applyTarget({ ...styleTarget, classes: nextActive });
      } else {
        applyTarget(DEFAULT_STYLE_TARGET);
      }
    }
  };

  const addAndActivateClass = (rawName: string) => {
    const trimmed = rawName.trim();
    if (!CLASS_NAME_RE.test(trimmed)) {
      setClassInputError(true);
      return;
    }
    setClassInputError(false);

    if (!classList.includes(trimmed)) {
      const nextClasses = [...classList, trimmed];
      queueMutation({
        type: 'setNodeClasses',
        nodeId: node.id,
        className: nextClasses.join(' '),
      });
    }

    const filePath = preferredFileForClass(trimmed);
    const selector = `.${trimmed}`;
    const hasBaseRule = cssRulesIndex.some(
      (r) => r.filePath === filePath && r.selector === selector && r.mediaMaxWidth === undefined,
    );
    if (!hasBaseRule) {
      queueMutation({
        type: 'updateClassRule',
        filePath,
        selector,
        styles: {},
        keepEmpty: true,
      });
    }

    applyTarget({
      kind: 'class',
      classes: [trimmed],
      filePath,
    });
    setClassInput('');
    setClassDropdownOpen(false);
  };

  const stateHasRules = (pseudo: PseudoKind | undefined): boolean => {
    if (styleTarget.kind === 'class') {
      const baseSel = buildClassSelector(styleTarget.classes, pseudo, styleTarget.descendant);
      if (!baseSel) return false;
      const scopedSel =
        styleTarget.langScoped && !isDefaultLocale && activeLocale
          ? `[lang="${activeLocale}"] ${baseSel}`
          : baseSel;
      return cssRulesIndex.some(
        (r) =>
          r.filePath === styleTarget.filePath &&
          (r.selector === scopedSel || r.selector === baseSel) &&
          Object.keys(r.styles).length > 0,
      );
    }

    if (!pseudo) return hasInlineStyles;
    const nodePseudos = pseudoStylesMap.get(node.id);
    const decls = nodePseudos?.[pseudo];
    return !!decls && Object.keys(decls).length > 0;
  };

  const selectPseudo = (pseudo: PseudoKind | undefined) => {
    const nextPseudo = pseudo !== undefined && styleTarget.pseudo === pseudo ? undefined : pseudo;
    if (styleTarget.kind === 'class') {
      const next: StyleTarget = {
        kind: 'class',
        classes: styleTarget.classes,
        filePath: styleTarget.filePath,
        ...(styleTarget.descendant ? { descendant: styleTarget.descendant } : {}),
        ...(styleTarget.langScoped ? { langScoped: styleTarget.langScoped } : {}),
        ...(nextPseudo ? { pseudo: nextPseudo } : {}),
      };
      applyTarget(next);
    } else {
      applyTarget(nextPseudo ? { kind: 'inline', pseudo: nextPseudo } : DEFAULT_STYLE_TARGET);
    }
  };

  const activeExtraPseudo =
    styleTarget.pseudo && !PRIMARY_STATES.some((s) => s.pseudo === styleTarget.pseudo)
      ? styleTarget.pseudo
      : undefined;

  const subSelectorOptions = ['> img', '> svg', ...pageStats.childSuggestions];
  if (
    styleTarget.kind === 'class' &&
    styleTarget.descendant &&
    !subSelectorOptions.includes(styleTarget.descendant)
  ) {
    subSelectorOptions.push(styleTarget.descendant);
  }

  return (
    <div
      data-selector-bar
      className="px-3 py-2 flex flex-col gap-2 bg-[var(--panel-bg)]"
    >
      {/* Row 1: Target Well (Inline + Class chips + Add class + Source + Sub-selector) */}
      <div className="flex flex-wrap items-center gap-1">
        {/* Inline chip + hover actions dropdown */}
        <div
          ref={inlineMenuRef}
          className={`relative group inline-flex items-center border cut-corners transition-colors ${
            styleTarget.kind === 'inline'
              ? 'bg-amber-500/15 text-amber-400 border-amber-500/50'
              : 'bg-[var(--grid-line)] text-[var(--text-secondary)] border-[var(--control-border)] hover:text-[var(--text-primary)]'
          }`}
        >
          <button
            type="button"
            onClick={() => applyTarget(DEFAULT_STYLE_TARGET)}
            onDoubleClick={() => {
              applyTarget(DEFAULT_STYLE_TARGET);
              setCssInspectorOpen(true);
            }}
            className="inline-flex items-center gap-1 pl-2 pr-1.5 group-hover:pr-1 py-0.5 text-[11px] font-medium bg-transparent border-none text-inherit cursor-pointer"
            title="Edit inline styles on this element (double-click to edit raw CSS)"
          >
            <span>Inline</span>
            {hasAnyInlineStyles && (
              <span
                aria-hidden="true"
                className="w-1.5 h-1.5 rounded-full bg-amber-400 shrink-0"
              />
            )}
          </button>

          <button
            type="button"
            aria-label="Element style actions"
            aria-haspopup="menu"
            aria-expanded={inlineMenuOpen}
            title="Convert to class or clear inline styles"
            onClick={(e) => {
              e.stopPropagation();
              setInlineMenuOpen((prev) => {
                const next = !prev;
                if (!next) {
                  setConvertMode(false);
                  setConvertClassError(false);
                }
                return next;
              });
              setClassDropdownOpen(false);
              setMoreStatesOpen(false);
            }}
            className={`inline-flex items-center justify-center py-0.5 text-inherit bg-transparent border-none cursor-pointer transition-all overflow-hidden ${
              inlineMenuOpen
                ? 'w-4 pr-1 opacity-100'
                : 'w-0 pr-0 opacity-0 group-hover:w-4 group-hover:pr-1 group-hover:opacity-100 group-focus-within:w-4 group-focus-within:pr-1 group-focus-within:opacity-100'
            }`}
          >
            <svg width="9" height="9" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M3 4.5 6 7.5 9 4.5" />
            </svg>
          </button>

          {inlineMenuOpen && (
            <div
              role="menu"
              data-inline-actions-menu
              className="absolute left-0 top-full mt-1 z-[10002] min-w-[184px] bg-[var(--dropdown-bg)] border border-[var(--border-light)] shadow-[var(--shadow-lg)] cut-corners p-1 flex flex-col gap-0.5"
            >
              {!convertMode ? (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="inline-inspect-css-menuitem"
                    onClick={() => {
                      setInlineMenuOpen(false);
                      applyTarget(DEFAULT_STYLE_TARGET);
                      setCssInspectorOpen(true);
                    }}
                    className="w-full px-2 py-1.5 text-left text-[11px] text-[var(--text-primary)] hover:bg-[var(--accent)] hover:text-[var(--accent-fg)] cut-corners cursor-pointer bg-transparent border-none flex items-center justify-between"
                  >
                    <span>Inspect / Edit CSS</span>
                    <span className="font-mono text-[9.5px] opacity-70">{'{}'}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={!hasAnyInlineStyles}
                    onClick={() => {
                      setConvertMode(true);
                      setConvertClassInput('');
                      setConvertClassError(false);
                    }}
                    className="w-full px-2 py-1.5 text-left text-[11px] text-[var(--text-primary)] hover:bg-[var(--accent)] hover:text-[var(--accent-fg)] disabled:opacity-45 disabled:cursor-not-allowed cut-corners cursor-pointer bg-transparent border-none flex items-center justify-between gap-2"
                  >
                    <span>Convert to class</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={!hasAnyInlineStyles}
                    onClick={handleClearInlineStyles}
                    className="w-full px-2 py-1.5 text-left text-[11px] text-red-400 hover:bg-red-500/15 disabled:opacity-45 disabled:cursor-not-allowed cut-corners cursor-pointer bg-transparent border-none flex items-center justify-between gap-2"
                  >
                    <span>Clear styles</span>
                  </button>
                </>
              ) : (
                <div className="p-1.5 flex flex-col gap-1.5">
                  <span className="text-[10px] font-medium text-[var(--text-secondary)]">
                    New class name
                  </span>
                  <input
                    type="text"
                    autoFocus
                    value={convertClassInput}
                    aria-label="Convert to class name"
                    placeholder="hero-card"
                    onChange={(e) => {
                      setConvertClassInput(e.target.value);
                      setConvertClassError(false);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleConvertInlineToClass(convertClassInput);
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        setConvertMode(false);
                        setConvertClassError(false);
                      }
                    }}
                    className={`w-full h-6 px-1.5 text-[11px] font-mono bg-[var(--grid-line)] border text-[var(--text-primary)] placeholder:text-[var(--text-disabled)] cut-corners focus:outline-none ${
                      convertClassError ? 'border-red-500' : 'border-[var(--control-border)] focus:border-[var(--border-focus)]'
                    }`}
                  />
                  {convertClassError && (
                    <span className="text-[10px] text-red-400">
                      Use letters, digits, - or _
                    </span>
                  )}
                  <div className="flex items-center justify-end gap-1">
                    <button
                      type="button"
                      onClick={() => {
                        setConvertMode(false);
                        setConvertClassError(false);
                      }}
                      className="px-2 py-0.5 text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] bg-transparent border border-[var(--control-border)] cut-corners cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={() => handleConvertInlineToClass(convertClassInput)}
                      className="px-2 py-0.5 text-[10px] font-medium bg-[var(--accent)] text-[var(--accent-fg)] border border-[var(--accent)] cut-corners cursor-pointer"
                    >
                      Convert
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Class chips */}
        {classList.map((cls) => {
          const isSelected = styleTarget.kind === 'class' && styleTarget.classes.includes(cls);
          const count = pageStats.counts[cls] ?? 1;
          const tooltip = `Affects ${count} ${count === 1 ? 'element' : 'elements'} on this page`;
          return (
            <div
              key={cls}
              className={`inline-flex items-center border cut-corners text-[11px] transition-colors ${
                isSelected
                  ? 'bg-[var(--accent)]/15 text-[var(--accent-text)] border-[var(--accent)]/50'
                  : 'bg-[var(--grid-line)] text-[var(--text-primary)] border-[var(--control-border)] hover:border-[var(--control-border-hover)]'
              }`}
            >
              <button
                type="button"
                onClick={(e) => handleClassChipClick(cls, e)}
                onDoubleClick={() => {
                  applyTarget({
                    kind: 'class',
                    classes: [cls],
                    filePath: preferredFileForClass(cls),
                  });
                  setCssInspectorOpen(true);
                }}
                title={tooltip}
                className="px-1.5 py-0.5 font-mono truncate max-w-[130px] cursor-pointer bg-transparent border-none text-inherit"
              >
                .{cls}
              </button>
              <button
                type="button"
                aria-label={`Remove class ${cls}`}
                title={`Remove .${cls}`}
                onClick={() => handleRemoveClass(cls)}
                className="pr-1.5 pl-0.5 py-0.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer bg-transparent border-none leading-none"
              >
                ×
              </button>
            </div>
          );
        })}

        {/* Dynamic className pills (from clsx/ternary/template) or fallback badge */}
        {detectedDynamicClasses.length > 0 ? (
          detectedDynamicClasses.map((cls) => {
            const isSelected = styleTarget.kind === 'class' && styleTarget.classes.includes(cls);
            const tooltip = node.classNameExpression
              ? `Dynamic class from ${node.classNameExpression}`
              : `Dynamic class .${cls}`;
            return (
              <div
                key={`dyn-${cls}`}
                className={`inline-flex items-center border border-dashed cut-corners text-[11px] transition-colors ${
                  isSelected
                    ? 'bg-[var(--accent)]/15 text-[var(--accent-text)] border-[var(--accent)]/50'
                    : 'bg-[var(--grid-line)] text-[var(--text-primary)] border-[var(--control-border)] hover:border-[var(--control-border-hover)]'
                }`}
              >
                <button
                  type="button"
                  data-dynamic-class="true"
                  onClick={(e) => handleClassChipClick(cls, e)}
                  onDoubleClick={() => {
                    applyTarget({
                      kind: 'class',
                      classes: [cls],
                      filePath: preferredFileForClass(cls),
                    });
                    setCssInspectorOpen(true);
                  }}
                  title={tooltip}
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 font-mono truncate max-w-[150px] cursor-pointer bg-transparent border-none text-inherit"
                >
                  <span aria-hidden="true" className="text-[10px] text-[var(--text-secondary)]">⟨⟩</span>
                  <span>.{cls}</span>
                </button>
              </div>
            );
          })
        ) : node.classNameExpression ? (
          <span
            title={node.classNameExpression}
            className="inline-flex items-center px-1.5 py-0.5 text-[10px] font-medium bg-[var(--grid-line)] text-[var(--text-secondary)] border border-dashed border-[var(--control-border)] cut-corners select-none"
          >
            Dynamic classes
          </span>
        ) : null}

        {/* + Add class input + fuzzy dropdown (hidden for dynamic className expressions) */}
        {!(isVisualCodeComponentMode && node.classNameExpression) && (
          <div ref={addClassWrapperRef} className="relative flex-1 min-w-[92px]">
            <input
              type="text"
              value={classInput}
              aria-label="Add class"
              placeholder="+ Add class"
              onFocus={() => setClassDropdownOpen(true)}
              onChange={(e) => {
                setClassInput(e.target.value);
                setClassInputError(false);
                setClassDropdownOpen(true);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  addAndActivateClass(classInput);
                } else if (e.key === 'Escape') {
                  setClassDropdownOpen(false);
                }
              }}
              className={`w-full h-6 px-1.5 text-[11px] font-mono bg-[var(--grid-line)] border text-[var(--text-primary)] placeholder:text-[var(--text-disabled)] cut-corners focus:outline-none ${
                classInputError
                  ? 'border-red-500'
                  : 'border-[var(--control-border)] focus:border-[var(--border-focus)]'
              }`}
            />
            {classDropdownOpen && fuzzySuggestions.length > 0 && (
              <div className="absolute left-0 top-full mt-1 z-[10002] min-w-[150px] max-h-[160px] overflow-y-auto bg-[var(--dropdown-bg)] border border-[var(--border-light)] shadow-[var(--shadow-lg)] cut-corners py-1">
                {fuzzySuggestions.map((cls) => (
                  <button
                    key={cls}
                    type="button"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      addAndActivateClass(cls);
                    }}
                    className="w-full px-2 py-1 text-left text-[11px] font-mono text-[var(--text-primary)] hover:bg-[var(--accent)] hover:text-[var(--accent-fg)] cursor-pointer bg-transparent border-none block truncate"
                  >
                    .{cls}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Class target metadata: Source stylesheet + Sub-selector + Element count */}
      {styleTarget.kind === 'class' && (
        <div className="flex items-center gap-1.5">
          <select
            aria-label="CSS Source"
            value={styleTarget.filePath}
            onChange={(e) =>
              applyTarget({
                ...styleTarget,
                filePath: e.target.value,
              })
            }
            className="flex-1 min-w-0 h-6 px-1.5 text-[11px] bg-[var(--grid-line)] border border-[var(--control-border)] text-[var(--text-primary)] cut-corners focus:outline-none cursor-pointer"
          >
            <option value="app/globals.css">globals.css</option>
            {activeFilePath !== 'app/globals.css' && (
              <option value={activeFilePath}>Page &lt;style&gt;</option>
            )}
          </select>

          <select
            aria-label="Sub-selector"
            value={styleTarget.descendant ?? ''}
            onChange={(e) => {
              const val = e.target.value;
              const next: StyleTarget = {
                kind: 'class',
                classes: styleTarget.classes,
                filePath: styleTarget.filePath,
                ...(styleTarget.pseudo ? { pseudo: styleTarget.pseudo } : {}),
                ...(styleTarget.langScoped ? { langScoped: styleTarget.langScoped } : {}),
                ...(val ? { descendant: val } : {}),
              };
              applyTarget(next);
            }}
            className="flex-1 min-w-0 h-6 px-1.5 text-[11px] font-mono bg-[var(--grid-line)] border border-[var(--control-border)] text-[var(--text-primary)] cut-corners focus:outline-none cursor-pointer"
          >
            <option value="">None</option>
            {subSelectorOptions.map((sel) => (
              <option key={sel} value={sel}>
                {sel}
              </option>
            ))}
          </select>

          <span
            title={`Affects ${pageStats.activeCount} ${pageStats.activeCount === 1 ? 'element' : 'elements'} on this page`}
            className="text-[10px] text-[var(--text-secondary)] shrink-0 tabular-nums px-1"
          >
            {pageStats.activeCount}×
          </span>
        </div>
      )}

      {/* Secondary locale warning & [lang="..."] scope toggle */}
      {!isDefaultLocale && styleTarget.kind === 'class' && (
        <div className="flex items-center justify-between gap-2 px-2 py-1 text-[10px] bg-amber-500/10 border border-amber-500/30 text-amber-300 cut-corners">
          <span className="truncate">Global class — applies to all locales</span>
          <label className="inline-flex items-center gap-1 shrink-0 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={!!styleTarget.langScoped}
              onChange={() =>
                applyTarget({
                  ...styleTarget,
                  langScoped: !styleTarget.langScoped,
                })
              }
              className="accent-amber-400 cursor-pointer"
            />
            <span className="font-mono">[{activeLocale}]</span>
          </label>
        </div>
      )}

      {/* Row 2: StateStrip + Eye preview toggle */}
      <div className="flex items-center justify-between gap-1 pt-0.5">
        <div className="flex flex-wrap items-center gap-1 flex-1 min-w-0">
          {PRIMARY_STATES.map(({ label, pseudo }) => {
            const active = styleTarget.pseudo === pseudo;
            const hasRules = stateHasRules(pseudo);
            return (
              <button
                key={label}
                type="button"
                onClick={() => selectPseudo(pseudo)}
                className={`inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] font-medium border cut-corners transition-colors cursor-pointer ${
                  active
                    ? 'bg-[var(--accent)] text-[var(--accent-fg)] border-[var(--accent)]'
                    : 'bg-[var(--grid-line)] text-[var(--text-secondary)] border-[var(--control-border)] hover:text-[var(--text-primary)]'
                }`}
              >
                <span>{label}</span>
                {hasRules && (
                  <span
                    aria-hidden="true"
                    className={`w-1 h-1 rounded-full shrink-0 ${
                      active ? 'bg-[var(--accent-fg)]' : 'bg-[var(--accent)]'
                    }`}
                  />
                )}
              </button>
            );
          })}

          {activeExtraPseudo && (
            <button
              type="button"
              onClick={() => selectPseudo(activeExtraPseudo)}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] font-medium border cut-corners bg-[var(--accent)] text-[var(--accent-fg)] border-[var(--accent)] cursor-pointer"
            >
              <span>{formatPseudoLabel(activeExtraPseudo)}</span>
              {stateHasRules(activeExtraPseudo) && (
                <span aria-hidden="true" className="w-1 h-1 rounded-full bg-[var(--accent-fg)] shrink-0" />
              )}
            </button>
          )}

          {/* + extra states menu */}
          <div ref={moreStatesRef} className="relative">
            <button
              type="button"
              aria-label="More states"
              title="More states"
              onClick={() => setMoreStatesOpen((o) => !o)}
              className="inline-flex items-center justify-center w-5 h-5 text-[11px] bg-[var(--grid-line)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] border border-[var(--control-border)] cut-corners cursor-pointer"
            >
              +
            </button>
            {moreStatesOpen && (
              <div className="absolute left-0 top-full mt-1 z-[10002] w-[170px] bg-[var(--dropdown-bg)] border border-[var(--border-light)] shadow-[var(--shadow-lg)] cut-corners p-1.5 flex flex-col gap-0.5">
                {EXTRA_STATES.map(({ label, pseudo }) => (
                  <button
                    key={pseudo}
                    type="button"
                    onClick={() => {
                      selectPseudo(pseudo);
                      setMoreStatesOpen(false);
                    }}
                    className="w-full px-2 py-1 text-left text-[11px] font-mono text-[var(--text-primary)] hover:bg-[var(--accent)] hover:text-[var(--accent-fg)] cut-corners cursor-pointer bg-transparent border-none flex items-center justify-between"
                  >
                    <span>{label}</span>
                    {stateHasRules(pseudo) && (
                      <span aria-hidden="true" className="w-1.5 h-1.5 rounded-full bg-[var(--accent)]" />
                    )}
                  </button>
                ))}
                <div className="pt-1 mt-1 border-t border-[var(--border-light)] flex items-center gap-1">
                  <input
                    type="text"
                    value={customPseudoInput}
                    placeholder=":nth-child(2n)"
                    aria-label="Custom pseudo suffix"
                    onChange={(e) => {
                      setCustomPseudoInput(e.target.value);
                      setCustomPseudoError(false);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        const parsed = normalizePseudoKind(customPseudoInput);
                        if (!parsed) {
                          setCustomPseudoError(true);
                          return;
                        }
                        selectPseudo(parsed);
                        setCustomPseudoInput('');
                        setMoreStatesOpen(false);
                      }
                    }}
                    className={`flex-1 min-w-0 h-6 px-1.5 text-[10px] font-mono bg-[var(--grid-line)] border text-[var(--text-primary)] cut-corners focus:outline-none ${
                      customPseudoError ? 'border-red-500' : 'border-[var(--control-border)]'
                    }`}
                  />
                </div>
              </div>
            )}
          </div>
        </div>

        {/* CSS Rule Inspector + Eye preview toggles */}
        <div className="flex items-center gap-1 shrink-0">
          <button
            ref={cssInspectorBtnRef}
            type="button"
            data-testid="selector-css-inspector-btn"
            aria-label="Inspect or edit CSS rules for active badge"
            aria-pressed={cssInspectorOpen}
            title="View / Edit CSS declarations for selected badge"
            onClick={() => setCssInspectorOpen((prev) => !prev)}
            className={`inline-flex items-center justify-center px-1.5 h-5 font-mono text-[10px] border cut-corners cursor-pointer shrink-0 transition-colors ${
              cssInspectorOpen
                ? 'bg-[var(--accent)]/15 text-[var(--accent-text)] border-[var(--accent)]/50'
                : 'bg-[var(--grid-line)] text-[var(--text-disabled)] border-[var(--control-border)] hover:text-[var(--text-primary)]'
            }`}
          >
            {'{ }'}
          </button>

          {/* Eye preview toggle */}
          <button
            type="button"
            aria-label="Preview state on canvas"
            aria-pressed={statePreview}
            title={statePreview ? 'State preview on (click to disable)' : 'State preview off (click to enable)'}
            onClick={() => setStatePreview((prev) => !prev)}
            className={`inline-flex items-center justify-center w-6 h-5 border cut-corners cursor-pointer shrink-0 transition-colors ${
              statePreview
                ? 'bg-[var(--accent)]/15 text-[var(--accent-text)] border-[var(--accent)]/50'
                : 'bg-[var(--grid-line)] text-[var(--text-disabled)] border-[var(--control-border)] hover:text-[var(--text-primary)]'
            }`}
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
            <circle cx="12" cy="12" r="3" />
          </svg>
        </button>
        </div>
      </div>

      {cssInspectorOpen && (
        <StyleRuleInspectorPopup
          isOpen={cssInspectorOpen}
          onClose={() => setCssInspectorOpen(false)}
          anchorRef={cssInspectorBtnRef}
          onSelectTarget={applyTarget}
          getClassFilePath={preferredFileForClass}
          dynamicClasses={detectedDynamicClasses}
        />
      )}
    </div>
  );
}
