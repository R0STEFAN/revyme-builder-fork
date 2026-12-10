/**
 * StyleRuleInspectorPopup.tsx — Compact floating CSS inspector & live declaration editor
 * triggered from SelectorBar badges (`Inline`, `.class`, pseudo-states, breakpoints).
 *
 * Shows ONLY the CSS declarations belonging to the active target badge, previews valid edits
 * live on the canvas as you type, and commits atomically via `control.updateMultipleStyles(diff)`.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { useAtomValue } from 'jotai';
import ToolPopup from '../../ui/ToolPopup';
import { useControl, type PropertyProvenance } from '../../controls/ControlProvider';
import { selectedIdsAtom } from '@/code/stores/store';
import { cssRulesIndexAtom } from '@/code/stores/css-rules-store';
import { presetTokensAtom } from '@/code/stores/preset-store';
import { projectFS, projectVersionAtom } from '@/code/project/project-fs';
import { BUILTIN_PSEUDO_ELEMENTS, type PseudoKind } from '@/code/parsing/pseudo-parser';
import { DEFAULT_STYLE_TARGET, type StyleTarget } from '@/code/stores/style-target-store';
import { getCanvasBridge } from '@/canvas/canvas-bridge';
import { clearLiveSelectorCSS, getViewportPrefix, setLiveSelectorCSS } from '@/canvas/node-ops';
import { rewriteHoverPreviewSelectors } from '@/canvas/canvas-theme';
import { toKebab } from '@/shared/css-utils';
import { trace } from '@/shared/debug-trace';
import {
  buildScopedLiveCssRule,
  diffStyleMaps,
  extractExactTargetStyles,
  formatStylesToCssDeclarations,
  parseCssDeclarationsStrict,
} from './css-inspector-utils';
import { getCssAutocompleteSuggestions, type CssAutocompleteSuggestion } from './css-autocomplete';

const PSEUDO_ELEMENT_SET = new Set<string>(BUILTIN_PSEUDO_ELEMENTS);

function buildInlinePseudoTargetSelector(nodeId: string, pseudo: PseudoKind): string {
  if (pseudo.startsWith('custom:')) {
    return `[data-id="${nodeId}"]${pseudo.slice('custom:'.length)}`;
  }
  return PSEUDO_ELEMENT_SET.has(pseudo)
    ? `[data-id="${nodeId}"]::${pseudo}`
    : `[data-id="${nodeId}"]:${pseudo}`;
}

export interface StyleRuleInspectorPopupProps {
  isOpen: boolean;
  onClose: () => void;
  anchorRef: RefObject<HTMLElement | null>;
  onSelectTarget: (target: StyleTarget) => void;
  getClassFilePath: (cls: string) => string;
  dynamicClasses?: string[];
}

export function StyleRuleInspectorPopup({
  isOpen,
  onClose,
  anchorRef,
  onSelectTarget,
  getClassFilePath,
  dynamicClasses = [],
}: StyleRuleInspectorPopupProps) {
  const control = useControl();
  const cssRulesIndex = useAtomValue(cssRulesIndexAtom);
  const presetTokens = useAtomValue(presetTokensAtom);
  const projectVersion = useAtomValue(projectVersionAtom);
  const selectedIdsFromAtom = useAtomValue(selectedIdsAtom);

  const node = control.node ?? null;
  const nodeId = control.nodeId ?? node?.id ?? null;
  const styleTarget = control.styleTarget ?? DEFAULT_STYLE_TARGET;
  const vpId = control.vpId ?? 'desktop';
  const isReplica = control.isReplica ?? false;
  const vpWidth = control.vpWidth ?? 0;
  const isVisualCodeComponentMode = control.isVisualCodeComponentMode ?? false;
  const styleProvenance = control.styleProvenance ?? {};
  const dynamicStyleKeys = node?.dynamicStyleKeys;

  const targetIds = useMemo(
    () => (selectedIdsFromAtom.length > 0 ? selectedIdsFromAtom : nodeId ? [nodeId] : []),
    [selectedIdsFromAtom, nodeId],
  );

  // Exact styles belonging ONLY to the selected badge/state/breakpoint.
  const exactStyles = useMemo(
    () =>
      extractExactTargetStyles({
        styleTarget,
        activeSelector: control.activeSelector ?? null,
        controlStyles: control.styles ?? {},
        cssRulesIndex,
        isReplica,
        vpWidth,
        dynamicStyleKeys,
      }),
    [
      styleTarget,
      control.activeSelector,
      control.styles,
      cssRulesIndex,
      isReplica,
      vpWidth,
      dynamicStyleKeys,
    ],
  );

  const formattedInitial = useMemo(
    () => formatStylesToCssDeclarations(exactStyles),
    [exactStyles],
  );

  const targetIdentityKey = useMemo(() => {
    const classPart =
      styleTarget.kind === 'class'
        ? `${styleTarget.classes.join('.')}|${styleTarget.filePath}|${styleTarget.descendant ?? ''}|${styleTarget.langScoped ? '1' : '0'}`
        : 'inline';
    return `${nodeId ?? ''}|${styleTarget.kind}|${classPart}|${styleTarget.pseudo ?? ''}|${isReplica ? vpWidth : 0}`;
  }, [nodeId, styleTarget, isReplica, vpWidth]);

  const [draft, setDraft] = useState(formattedInitial);
  const [isDirty, setIsDirty] = useState(false);
  const [showDynamicSpoiler, setShowDynamicSpoiler] = useState(false);
  const [showContextSpoiler, setShowContextSpoiler] = useState(false);
  const [cursorPos, setCursorPos] = useState(0);
  const [autocompleteDismissed, setAutocompleteDismissed] = useState(true);
  const [selectedSuggestionIdx, setSelectedSuggestionIdx] = useState(0);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const autocompleteListRef = useRef<HTMLDivElement>(null);
  const liveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const liveInlinePatchedKeysRef = useRef<Set<string>>(new Set());
  const baselineSnapshotRef = useRef<{
    identityKey: string;
    styles: Record<string, string>;
    styleTarget: StyleTarget;
    targetIds: string[];
    vpId: string;
    isReplica: boolean;
    isVisualCodeComponentMode: boolean;
  }>({
    identityKey: targetIdentityKey,
    styles: exactStyles,
    styleTarget,
    targetIds,
    vpId,
    isReplica,
    isVisualCodeComponentMode,
  });

  // Cancel any pending live preview and restore DOM/stylesheet state to baseline.
  const clearLivePreview = useCallback(() => {
    if (liveTimerRef.current) {
      clearTimeout(liveTimerRef.current);
      liveTimerRef.current = null;
    }

    clearLiveSelectorCSS();

    const patchedKeys = liveInlinePatchedKeysRef.current;
    if (patchedKeys.size > 0) {
      const snap = baselineSnapshotRef.current;
      const restoreMap: Record<string, string> = {};
      for (const k of patchedKeys) {
        restoreMap[k] = k in snap.styles ? snap.styles[k] : '';
      }
      patchedKeys.clear();

      if (snap.targetIds.length > 0 && Object.keys(restoreMap).length > 0) {
        const bridge = getCanvasBridge();
        if (snap.isVisualCodeComponentMode && snap.styleTarget.kind === 'inline') {
          for (const id of snap.targetIds) {
            bridge.patchCodeComponentLiveStyles?.(id, restoreMap);
          }
        } else {
          const prefix = snap.isReplica ? getViewportPrefix(snap.vpId) : '';
          for (const id of snap.targetIds) {
            bridge.patchStyles(id, prefix, restoreMap, snap.isReplica);
          }
        }
      }
    }
  }, []);

  // Keep baseline snapshot up to date and reset draft when target/node/breakpoint changes.
  useEffect(() => {
    if (baselineSnapshotRef.current.identityKey !== targetIdentityKey) {
      clearLivePreview();
      setDraft(formattedInitial);
      setIsDirty(false);
    } else if (!isDirty) {
      setDraft(formattedInitial);
    }

    baselineSnapshotRef.current = {
      identityKey: targetIdentityKey,
      styles: exactStyles,
      styleTarget,
      targetIds,
      vpId,
      isReplica,
      isVisualCodeComponentMode,
    };
  }, [
    targetIdentityKey,
    formattedInitial,
    exactStyles,
    isDirty,
    styleTarget,
    targetIds,
    vpId,
    isReplica,
    isVisualCodeComponentMode,
    clearLivePreview,
  ]);

  // Ensure live preview is cleared whenever the popup closes or unmounts.
  useEffect(() => {
    if (!isOpen) {
      clearLivePreview();
      setIsDirty(false);
      setAutocompleteDismissed(true);
    }
  }, [isOpen, clearLivePreview]);

  useEffect(() => {
    if (baselineSnapshotRef.current.identityKey !== targetIdentityKey) {
      setAutocompleteDismissed(true);
    }
  }, [targetIdentityKey]);

  const suggestions = useMemo(() => {
    if (!isOpen || autocompleteDismissed) return [];
    return getCssAutocompleteSuggestions(draft, cursorPos, presetTokens, cssRulesIndex, {
      extraStyles: exactStyles,
      globalsCss: projectFS.readFile('app/globals.css'),
      layoutCode: projectFS.readFile('app/layout.tsx'),
    });
  }, [isOpen, autocompleteDismissed, draft, cursorPos, presetTokens, cssRulesIndex, exactStyles, projectVersion]);

  useEffect(() => {
    setSelectedSuggestionIdx(0);
  }, [suggestions.length, cursorPos]);

  useEffect(() => {
    if (!autocompleteListRef.current || suggestions.length === 0) return;
    const item = autocompleteListRef.current.querySelector<HTMLElement>(
      `[data-index="${selectedSuggestionIdx}"]`,
    );
    item?.scrollIntoView?.({ block: 'nearest' });
  }, [selectedSuggestionIdx, suggestions.length]);

  // Dismiss autocomplete when clicking outside textarea & dropdown
  useEffect(() => {
    if (suggestions.length === 0) return;
    const onMouseDown = (e: globalThis.MouseEvent) => {
      const target = e.target as Node;
      if (!textareaRef.current?.contains(target) && !autocompleteListRef.current?.contains(target)) {
        setAutocompleteDismissed(true);
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, [suggestions.length]);

  const applyAutocompleteSuggestion = useCallback(
    (suggestion: CssAutocompleteSuggestion) => {
      const next =
        draft.slice(0, suggestion.replaceFrom) +
        suggestion.insertText +
        draft.slice(suggestion.replaceTo);
      const nextPos = suggestion.replaceFrom + suggestion.insertText.length;
      setDraft(next);
      setIsDirty(true);
      setCursorPos(nextPos);
      setSelectedSuggestionIdx(0);
      setAutocompleteDismissed(!suggestion.triggerValueNext);

      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(nextPos, nextPos);
        }
      });
    },
    [draft],
  );

  useEffect(() => {
    return () => {
      clearLivePreview();
    };
  }, [clearLivePreview]);

  const parseResult = useMemo(() => parseCssDeclarationsStrict(draft), [draft]);

  const pendingDiff = useMemo(() => {
    if (!parseResult.ok) return {};
    return diffStyleMaps(exactStyles, parseResult.styles, dynamicStyleKeys);
  }, [parseResult, exactStyles, dynamicStyleKeys]);

  const hasChanges = isDirty && parseResult.ok && Object.keys(pendingDiff).length > 0;
  const declarationCount = parseResult.ok ? Object.keys(parseResult.styles).length : Object.keys(exactStyles).length;

  // Live preview valid edits while typing (debounced).
  useEffect(() => {
    if (!isOpen || !isDirty || !parseResult.ok) return;

    if (liveTimerRef.current) clearTimeout(liveTimerRef.current);
    liveTimerRef.current = setTimeout(() => {
      liveTimerRef.current = null;

      // Only preview actual declaration modifications/additions. Pure whitespace,
      // blank lines (Enter), or comments produce an empty diff and must not inject CSS.
      const changedNonEmptyStyles: Record<string, string> = {};
      for (const [k, v] of Object.entries(pendingDiff)) {
        if (v !== '') changedNonEmptyStyles[k] = v;
      }

      const scopedCss = buildScopedLiveCssRule({
        styleTarget,
        activeSelector: control.activeSelector ?? null,
        selectedIds: targetIds,
        styles: changedNonEmptyStyles,
        isReplica,
        vpId,
        vpWidth,
        isVisualCodeComponentMode,
        buildInlinePseudoSelector: buildInlinePseudoTargetSelector,
      });

      if (scopedCss !== null) {
        if (scopedCss) {
          setLiveSelectorCSS(rewriteHoverPreviewSelectors(scopedCss));
        } else {
          clearLiveSelectorCSS();
        }
        return;
      }

      // Base inline preview via DOM patch
      const patch: Record<string, string> = {
        ...pendingDiff,
      };
      for (const prevKey of liveInlinePatchedKeysRef.current) {
        if (!(prevKey in parseResult.styles) && !(prevKey in exactStyles)) {
          patch[prevKey] = '';
        } else if (prevKey in parseResult.styles && !(prevKey in patch)) {
          patch[prevKey] = parseResult.styles[prevKey];
        }
      }

      const patchKeys = Object.keys(patch);
      if (patchKeys.length === 0 || targetIds.length === 0) return;
      for (const k of patchKeys) {
        liveInlinePatchedKeysRef.current.add(k);
      }

      const bridge = getCanvasBridge();
      if (isVisualCodeComponentMode && styleTarget.kind === 'inline') {
        for (const id of targetIds) {
          bridge.patchCodeComponentLiveStyles?.(id, patch);
        }
      } else {
        const prefix = isReplica ? getViewportPrefix(vpId) : '';
        for (const id of targetIds) {
          bridge.patchStyles(id, prefix, patch, isReplica);
        }
      }
    }, 90);

    return () => {
      if (liveTimerRef.current) {
        clearTimeout(liveTimerRef.current);
        liveTimerRef.current = null;
      }
    };
  }, [
    isOpen,
    isDirty,
    parseResult,
    pendingDiff,
    styleTarget,
    control.activeSelector,
    targetIds,
    isReplica,
    vpWidth,
    vpId,
    isVisualCodeComponentMode,
    exactStyles,
  ]);

  const handleClose = useCallback(() => {
    clearLivePreview();
    setDraft(formattedInitial);
    setIsDirty(false);
    onClose();
  }, [clearLivePreview, formattedInitial, onClose]);

  const handleRevert = useCallback(() => {
    trace.action('css-inspector:revert', { nodeId, targetIdentityKey });
    clearLivePreview();
    setDraft(formattedInitial);
    setIsDirty(false);
  }, [clearLivePreview, formattedInitial, nodeId, targetIdentityKey]);

  const handleApply = useCallback(() => {
    if (!parseResult.ok) return;
    if (liveTimerRef.current) {
      clearTimeout(liveTimerRef.current);
      liveTimerRef.current = null;
    }
    clearLiveSelectorCSS();
    liveInlinePatchedKeysRef.current.clear();

    const diff = diffStyleMaps(exactStyles, parseResult.styles, dynamicStyleKeys);
    trace.action('css-inspector:apply', {
      nodeId,
      targetKind: styleTarget.kind,
      selector: control.activeSelector ?? null,
      changedCount: Object.keys(diff).length,
    });

    if (Object.keys(diff).length > 0) {
      control.updateMultipleStyles(diff);
    }
    setIsDirty(false);
  }, [
    parseResult,
    exactStyles,
    dynamicStyleKeys,
    nodeId,
    styleTarget.kind,
    control,
  ]);

  const handleEditorKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      setAutocompleteDismissed(true);
      handleApply();
      return;
    }

    if (suggestions.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSelectedSuggestionIdx((i) => (i + 1) % suggestions.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSelectedSuggestionIdx((i) => (i - 1 + suggestions.length) % suggestions.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        const picked = suggestions[selectedSuggestionIdx] ?? suggestions[0];
        if (picked) applyAutocompleteSuggestion(picked);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setAutocompleteDismissed(true);
        return;
      }
    }

    if (e.key === 'Tab') {
      e.preventDefault();
      const target = e.currentTarget;
      const start = target.selectionStart;
      const end = target.selectionEnd;
      const next = `${draft.slice(0, start)}  ${draft.slice(end)}`;
      const nextPos = start + 2;
      setDraft(next);
      setIsDirty(true);
      setCursorPos(nextPos);
      requestAnimationFrame(() => {
        target.selectionStart = nextPos;
        target.selectionEnd = nextPos;
      });
    }
  };

  const handleSwitchTarget = (next: StyleTarget) => {
    clearLivePreview();
    setIsDirty(false);
    onSelectTarget(next);
  };

  // Read-only supplementary context for transparency
  const dynamicEntries = useMemo(() => {
    if (!dynamicStyleKeys || styleTarget.kind !== 'inline' || styleTarget.pseudo) return [];
    return Object.entries(dynamicStyleKeys);
  }, [dynamicStyleKeys, styleTarget]);

  const inheritedClassEntries = useMemo(() => {
    if (styleTarget.kind !== 'inline' || styleTarget.pseudo) return [];
    const list: Array<{ prop: string; value: string; selector: string; className?: string }> = [];
    const classes = node?.classList ?? [];
    if (classes.length === 0) return list;

    for (const [key, prov] of Object.entries(styleProvenance) as Array<[string, PropertyProvenance]>) {
      if (prov.source !== 'class') continue;
      // Find matching rule value from cssRulesIndex
      const rule = cssRulesIndex.find(
        (r) => r.filePath === prov.filePath && r.selector === prov.selector && key in r.styles,
      );
      const value = rule?.styles[key];
      if (value) {
        list.push({
          prop: key.startsWith('--') ? key : toKebab(key),
          value,
          selector: prov.selector,
          className: prov.classes?.[0],
        });
      }
    }
    return list;
  }, [styleTarget, node?.classList, styleProvenance, cssRulesIndex]);

  const inheritedCascadeEntries = useMemo(() => {
    if (styleTarget.kind !== 'class') return [];
    const list: Array<{ prop: string; value: string; fromLabel: string }> = [];
    for (const [key, prov] of Object.entries(styleProvenance) as Array<[string, PropertyProvenance]>) {
      if (prov.source !== 'inherited') continue;
      const value = control.styles[key];
      if (!value) continue;
      const fromLabel = prov.fromViewport
        ? `<= ${prov.fromViewport}px`
        : prov.selector || 'base rule';
      list.push({
        prop: key.startsWith('--') ? key : toKebab(key),
        value,
        fromLabel,
      });
    }
    return list;
  }, [styleTarget.kind, styleProvenance, control.styles]);

  const targetDescriptor = useMemo(() => {
    if (styleTarget.kind === 'class') {
      const sel = control.activeSelector || `.${styleTarget.classes.join('.')}`;
      const bp = isReplica && vpWidth > 0 ? ` @media <= ${vpWidth}px` : '';
      return `${sel}${bp}`;
    }
    if (styleTarget.pseudo) {
      return `Inline :${styleTarget.pseudo}`;
    }
    if (isReplica && vpWidth > 0) {
      return `Inline @media <= ${vpWidth}px`;
    }
    return isVisualCodeComponentMode ? 'Visual CC Inline' : 'Inline style={{ ... }}';
  }, [styleTarget, control.activeSelector, isReplica, vpWidth, isVisualCodeComponentMode]);

  const fileHint = useMemo(() => {
    if (styleTarget.kind !== 'class' || !styleTarget.filePath) return null;
    const parts = styleTarget.filePath.split('/');
    return parts[parts.length - 1] || styleTarget.filePath;
  }, [styleTarget]);

  const staticClasses = node?.classList ?? [];

  return (
    <ToolPopup
      isOpen={isOpen}
      onClose={handleClose}
      title="CSS Rules"
      anchorRef={anchorRef}
      width={360}
      side="left"
      resetKey={nodeId ?? undefined}
    >
      <div className="flex flex-col gap-2.5 p-2.5" data-testid="css-inspector-popup">
        {/* Badge / Target Switcher */}
        <div className="flex flex-wrap items-center gap-1" data-testid="css-inspector-tabs">
          <button
            type="button"
            data-testid="css-inspector-tab-inline"
            onClick={() => handleSwitchTarget(DEFAULT_STYLE_TARGET)}
            className={`px-2 py-0.5 cut-corners text-[10.5px] font-medium border cursor-pointer transition-colors ${
              styleTarget.kind === 'inline'
                ? 'bg-amber-500/15 border-amber-500/50 text-amber-400'
                : 'bg-[var(--grid-line)] border-[var(--control-border)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            Inline
          </button>
          {staticClasses.map((cls) => {
            const active =
              styleTarget.kind === 'class' &&
              styleTarget.classes.length === 1 &&
              styleTarget.classes[0] === cls;
            return (
              <button
                key={cls}
                type="button"
                data-testid={`css-inspector-tab-class-${cls}`}
                onClick={() =>
                  handleSwitchTarget({
                    kind: 'class',
                    classes: [cls],
                    filePath: getClassFilePath(cls),
                  })
                }
                className={`px-2 py-0.5 cut-corners text-[10.5px] font-mono border cursor-pointer transition-colors truncate max-w-[140px] ${
                  active
                    ? 'bg-[var(--accent)]/15 border-[var(--accent)]/50 text-[var(--accent-text)]'
                    : 'bg-[var(--grid-line)] border-[var(--control-border)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
                title={`.${cls}`}
              >
                .{cls}
              </button>
            );
          })}
          {dynamicClasses.map((cls) => {
            const active =
              styleTarget.kind === 'class' &&
              styleTarget.classes.length === 1 &&
              styleTarget.classes[0] === cls;
            return (
              <button
                key={`dyn-${cls}`}
                type="button"
                data-testid={`css-inspector-tab-class-${cls}`}
                onClick={() =>
                  handleSwitchTarget({
                    kind: 'class',
                    classes: [cls],
                    filePath: getClassFilePath(cls),
                  })
                }
                className={`px-2 py-0.5 cut-corners text-[10.5px] font-mono border border-dashed cursor-pointer transition-colors truncate max-w-[140px] ${
                  active
                    ? 'bg-[var(--accent)]/15 border-[var(--accent)]/50 text-[var(--accent-text)]'
                    : 'bg-[var(--grid-line)] border-[var(--control-border)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
                title={`.${cls} (dynamic class)`}
              >
                .{cls}
              </button>
            );
          })}
        </div>

        {/* Rule Metadata Bar */}
        <div className="flex items-center justify-between gap-2 px-2 py-1 cut-corners bg-[var(--panel-bg)] border border-[var(--control-border)] text-[10.5px]">
          <span
            className="font-mono text-[var(--text-primary)] truncate"
            title={targetDescriptor}
            data-testid="css-inspector-target-label"
          >
            {targetDescriptor}
          </span>
          <span className="shrink-0 text-[var(--text-disabled)] tabular-nums">
            {fileHint ? `${fileHint} · ` : ''}
            {declarationCount} {declarationCount === 1 ? 'prop' : 'props'}
          </span>
        </div>

        {/* Monospace CSS Declaration Editor */}
        <div
          className="relative"
          data-escape-handled-by-child={suggestions.length > 0 ? 'true' : undefined}
        >
          <textarea
            ref={textareaRef}
            data-testid="css-inspector-textarea"
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              setIsDirty(true);
              setCursorPos(e.target.selectionStart ?? e.target.value.length);
              setAutocompleteDismissed(false);
            }}
            onClick={(e) => {
              setCursorPos(e.currentTarget.selectionStart ?? 0);
              setAutocompleteDismissed(true);
            }}
            onKeyDown={handleEditorKeyDown}
            rows={8}
            spellCheck={false}
            placeholder={'/* Enter CSS declarations, e.g. */\npadding: 16px;\nborder-radius: 12px;'}
            className={`w-full min-h-[148px] max-h-[260px] resize-y cut-corners p-2.5 font-mono text-[11.5px] leading-[1.55] bg-[var(--panel-bg)] text-[var(--text-primary)] placeholder:text-[var(--text-disabled)] focus:outline-none border transition-colors ${
              !parseResult.ok
                ? 'border-red-500/70 focus:border-red-500'
                : hasChanges
                  ? 'border-emerald-500/55 focus:border-emerald-400'
                  : 'border-[var(--control-border)] focus:border-[var(--accent)]'
            }`}
          />
          {suggestions.length > 0 && (
            <div
              ref={autocompleteListRef}
              data-testid="css-autocomplete-dropdown"
              className="mt-1 bg-[var(--panel-bg)] border border-[var(--border-light)] cut-corners shadow-xl overflow-y-auto max-h-[156px] py-1"
            >
              {suggestions.map((item, idx) => {
                const active = idx === selectedSuggestionIdx;
                return (
                  <button
                    key={`${item.kind}-${item.label}`}
                    type="button"
                    data-index={idx}
                    data-testid={`css-autocomplete-item-${item.label}`}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      applyAutocompleteSuggestion(item);
                    }}
                    onMouseEnter={() => setSelectedSuggestionIdx(idx)}
                    className={`w-full px-2.5 py-1 flex items-center justify-between gap-2 text-left text-[11px] font-mono border-none cursor-pointer transition-colors ${
                      active
                        ? 'bg-[var(--accent)] text-[var(--accent-fg)]'
                        : 'bg-transparent text-[var(--text-primary)] hover:bg-[var(--grid-line)]'
                    }`}
                  >
                    <span className="flex items-center gap-1.5 min-w-0">
                      {item.colorSwatch && (
                        <span
                          className="w-2.5 h-2.5 rounded-[2px] border border-white/25 shrink-0"
                          style={{ backgroundColor: item.colorSwatch }}
                        />
                      )}
                      <span className="truncate">{item.label}</span>
                    </span>
                    {item.hint && (
                      <span
                        className={`text-[9.5px] shrink-0 ${
                          active ? 'opacity-85' : 'text-[var(--text-disabled)]'
                        }`}
                      >
                        {item.hint}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Syntax Error Banner */}
        {!parseResult.ok && (
          <div
            data-testid="css-inspector-error"
            className="px-2 py-1 cut-corners bg-red-500/15 border border-red-500/40 text-[10.5px] text-red-300 font-mono"
          >
            Line {parseResult.errorLine}: {parseResult.reason}
          </div>
        )}

        {/* Action Bar */}
        <div className="flex items-center justify-between gap-2">
          <span className="text-[10px] text-[var(--text-disabled)]">
            {hasChanges
              ? 'Live preview active · Cmd/Ctrl+Enter'
              : 'Live preview on edit · Esc to cancel'}
          </span>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              data-testid="css-inspector-revert-btn"
              disabled={!isDirty}
              onClick={handleRevert}
              className="px-2.5 py-1 cut-corners text-[11px] font-medium bg-[var(--grid-line)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-40 disabled:cursor-default border border-[var(--control-border)] cursor-pointer transition-colors"
            >
              Revert
            </button>
            <button
              type="button"
              data-testid="css-inspector-apply-btn"
              disabled={!hasChanges}
              onClick={handleApply}
              className="px-2.5 py-1 cut-corners text-[11px] font-medium bg-[var(--accent)] text-[var(--accent-fg)] disabled:opacity-40 disabled:cursor-default border-none cursor-pointer transition-colors"
            >
              Apply
            </button>
          </div>
        </div>

        {/* Read-only Dynamic JS styles spoiler (for visual code components) */}
        {dynamicEntries.length > 0 && (
          <div className="border-t border-[var(--control-border)] pt-1.5">
            <button
              type="button"
              onClick={() => setShowDynamicSpoiler((v) => !v)}
              className="w-full flex items-center justify-between text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] bg-transparent border-none py-0.5 cursor-pointer"
            >
              <span>Dynamic JS ({dynamicEntries.length}) — read-only</span>
              <span>{showDynamicSpoiler ? '▾' : '▸'}</span>
            </button>
            {showDynamicSpoiler && (
              <div className="mt-1 p-2 cut-corners bg-[var(--panel-bg)] border border-[var(--control-border)] font-mono text-[10.5px] text-[var(--text-secondary)] flex flex-col gap-0.5 max-h-[96px] overflow-y-auto">
                {dynamicEntries.map(([k, expr]) => (
                  <div key={k} className="truncate" title={`${toKebab(k)}: ${expr}`}>
                    <span className="text-amber-400">{toKebab(k)}</span>: {expr}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Read-only Inherited / Cascade spoiler */}
        {(inheritedClassEntries.length > 0 || inheritedCascadeEntries.length > 0) && (
          <div className="border-t border-[var(--control-border)] pt-1.5">
            <button
              type="button"
              onClick={() => setShowContextSpoiler((v) => !v)}
              className="w-full flex items-center justify-between text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] bg-transparent border-none py-0.5 cursor-pointer"
            >
              <span>
                {styleTarget.kind === 'inline'
                  ? `From classes (${inheritedClassEntries.length})`
                  : `Inherited cascade (${inheritedCascadeEntries.length})`}
              </span>
              <span>{showContextSpoiler ? '▾' : '▸'}</span>
            </button>
            {showContextSpoiler && (
              <div className="mt-1 p-2 cut-corners bg-[var(--panel-bg)] border border-[var(--control-border)] font-mono text-[10.5px] text-[var(--text-secondary)] flex flex-col gap-1 max-h-[110px] overflow-y-auto">
                {inheritedClassEntries.map((item) => (
                  <div key={`${item.selector}-${item.prop}`} className="flex items-center justify-between gap-2">
                    <span className="truncate">
                      {item.prop}: {item.value};
                    </span>
                    {item.className ? (
                      <button
                        type="button"
                        onClick={() =>
                          handleSwitchTarget({
                            kind: 'class',
                            classes: [item.className!],
                            filePath: getClassFilePath(item.className!),
                          })
                        }
                        className="shrink-0 text-[9.5px] text-[var(--accent-text)] hover:underline bg-transparent border-none cursor-pointer p-0"
                      >
                        {item.selector}
                      </button>
                    ) : (
                      <span className="shrink-0 text-[9.5px]">{item.selector}</span>
                    )}
                  </div>
                ))}
                {inheritedCascadeEntries.map((item) => (
                  <div key={`${item.fromLabel}-${item.prop}`} className="flex items-center justify-between gap-2">
                    <span className="truncate">
                      {item.prop}: {item.value};
                    </span>
                    <span className="shrink-0 text-[9.5px]">{item.fromLabel}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </ToolPopup>
  );
}
