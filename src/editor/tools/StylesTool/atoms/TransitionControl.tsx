// TransitionControl.tsx — Self-contained CSS transition ToolAtom.
// Reads/writes styles.transition through useControl() (via UnifiedControlProvider),
// so it works identically on Inline, .class, and .class:hover / state targets.

import { useState, useRef, useEffect } from 'react';
import { ToolInput, ToolSlider, ToolSelect, ControlLabel, SingleEntryRow } from '../../../controls';
import { useOverriddenLabel } from '../../../controls/label-override-context';
import { useHoistMenuItem } from '../../../controls/hoist-context';
import { TransitionIcon } from '@/design-system/PropertyIcons';
import { UnifiedControlProvider, useControlContext } from '../../../controls/unified';
import { UsedByRow } from '../../../controls/unified/UsedByRow';
import { VariableBoundPill } from '../../../controls/VariableBoundPill';
import { useEditorPanel } from '../../../hooks/useEditorPanel';
import {
  parseTransitionShorthand,
  formatTransitionShorthand,
  transitionSummary,
  createDefaultTransition,
  CSS_EASING_OPTIONS,
} from '@/shared/animation-utils';
import { trace } from '@/shared/debug-trace';
import type { AtomProps } from '../../../controls/unified/types';

const TRANSITION_PROPERTY_OPTIONS = [
  { value: 'all', label: 'All' },
  { value: 'background-color', label: 'Background' },
  { value: 'color', label: 'Color' },
  { value: 'transform', label: 'Transform' },
  { value: 'opacity', label: 'Opacity' },
  { value: 'border-color', label: 'Border Color' },
  { value: 'box-shadow', label: 'Shadow' },
  { value: 'filter', label: 'Filter' },
  { value: 'width', label: 'Width' },
  { value: 'height', label: 'Height' },
];

const EXTRA_EASING_OPTIONS = [
  ...CSS_EASING_OPTIONS,
  { value: 'cubic-bezier(0.22, 1, 0.36, 1)', label: 'Smooth Out' },
  { value: 'cubic-bezier(0.77, 0, 0.175, 1)', label: 'Editorial' },
];

function parseSecondsInput(raw: string): number {
  const trimmed = raw.trim();
  if (trimmed.endsWith('ms')) {
    const n = parseFloat(trimmed);
    return Number.isFinite(n) ? Math.max(0, Math.min(5, n / 1000)) : 0;
  }
  const n = parseFloat(trimmed);
  return Number.isFinite(n) ? Math.max(0, Math.min(5, n)) : 0;
}

function TransitionEditorPanel({
  initialValue,
  onCommit,
}: {
  initialValue: string;
  onCommit: (val: string) => void;
}) {
  const [localValue, setLocalValue] = useState(initialValue);
  const parsed = parseTransitionShorthand(localValue);
  const current = parsed[0] || createDefaultTransition();

  const selfWriteRef = useRef(0);
  const prevInitRef = useRef(initialValue);
  useEffect(() => {
    if (initialValue === prevInitRef.current) return;
    prevInitRef.current = initialValue;
    if (selfWriteRef.current > 0) {
      selfWriteRef.current--;
      return;
    }
    setLocalValue(initialValue);
  }, [initialValue]);

  const update = (patch: Partial<typeof current>, commit: boolean) => {
    const nextEntry = { ...current, ...patch };
    const rest = parsed.slice(1);
    const formatted = formatTransitionShorthand([nextEntry, ...rest]);
    setLocalValue(formatted);
    if (commit) {
      selfWriteRef.current++;
      onCommit(formatted);
    }
  };

  const propOptions = TRANSITION_PROPERTY_OPTIONS.some((o) => o.value === current.property)
    ? TRANSITION_PROPERTY_OPTIONS
    : [...TRANSITION_PROPERTY_OPTIONS, { value: current.property, label: current.property }];

  const easingOptions = EXTRA_EASING_OPTIONS.some((o) => o.value === current.easing)
    ? EXTRA_EASING_OPTIONS
    : [...EXTRA_EASING_OPTIONS, { value: current.easing, label: current.easing }];

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between">
        <ControlLabel label="Property" property="transition" plain />
        <div className="w-full">
          <ToolSelect
            value={current.property}
            onChange={(v) => update({ property: v }, true)}
            options={propOptions}
          />
        </div>
      </div>

      <div className="flex items-center justify-between">
        <ControlLabel label="Duration" property="transition" plain />
        <div className="flex items-center gap-2 w-full">
          <ToolSlider
            value={current.duration}
            min={0}
            max={5}
            step={0.05}
            onChange={(v) => update({ duration: v }, false)}
            onCommit={(v) => update({ duration: v }, true)}
          />
          <ToolInput
            value={String(current.duration)}
            onChange={(v) => update({ duration: parseSecondsInput(v) }, true)}
            onChangeLive={(v) => update({ duration: parseSecondsInput(v) }, false)}
            onCommit={(v) => update({ duration: parseSecondsInput(v) }, true)}
            step={0.05}
            min={0}
            max={5}
            chevronLabel="s"
          />
        </div>
      </div>

      <div className="flex items-center justify-between">
        <ControlLabel label="Easing" property="transition" plain />
        <div className="w-full">
          <ToolSelect
            value={current.easing}
            onChange={(v) => update({ easing: v }, true)}
            options={easingOptions}
          />
        </div>
      </div>

      <div className="flex items-center justify-between">
        <ControlLabel label="Delay" property="transition" plain />
        <div className="flex items-center gap-2 w-full">
          <ToolSlider
            value={current.delay}
            min={0}
            max={5}
            step={0.05}
            onChange={(v) => update({ delay: v }, false)}
            onCommit={(v) => update({ delay: v }, true)}
          />
          <ToolInput
            value={String(current.delay)}
            onChange={(v) => update({ delay: parseSecondsInput(v) }, true)}
            onChangeLive={(v) => update({ delay: parseSecondsInput(v) }, false)}
            onCommit={(v) => update({ delay: parseSecondsInput(v) }, true)}
            step={0.05}
            min={0}
            max={5}
            chevronLabel="s"
          />
        </div>
      </div>
    </div>
  );
}

function TransitionAtom() {
  const { value, onChange, binding, mode, hasVariable } = useControlContext();
  const hasTransition = Boolean(value && value.trim() && value.trim() !== 'none');
  const seed = hasTransition ? value : formatTransitionShorthand([createDefaultTransition()]);

  const { openPanel, panelPopup } = useEditorPanel('Transition', () => (
    <TransitionEditorPanel initialValue={seed} onCommit={onChange} />
  ));
  const btnRef = useRef<HTMLSpanElement>(null);
  const { label: ovLabel, subLabel: ovSubLabel } = useOverriddenLabel('Transition');
  const ovHoist = useHoistMenuItem();
  const labelPlain = mode !== 'direct' && !ovHoist;

  if (mode === 'direct' && binding.bound) {
    return (
      <div className="flex items-center justify-between w-full">
        <ControlLabel label="Transition" property="transition" />
        <UsedByRow binding={binding} />
      </div>
    );
  }
  if (mode === 'direct' && hasVariable) {
    return (
      <div className="flex items-center justify-between w-full">
        <ControlLabel label="Transition" property="transition" />
        <VariableBoundPill propertyLabel="Transition" />
      </div>
    );
  }

  const parsed = parseTransitionShorthand(value);
  const summary = parsed.length > 0 ? transitionSummary(parsed) : value || 'None';

  const openEditor = () => {
    if (!hasTransition) {
      trace.action('transition-control:seed-default', { seed });
      onChange(seed);
    }
    openPanel();
  };

  return (
    <>
      <SingleEntryRow
        label={ovLabel}
        property="transition"
        plain={labelPlain}
        subLabel={ovSubLabel}
        hasValue={hasTransition}
        onOpen={openEditor}
        anchorRef={btnRef}
        EmptyIcon={TransitionIcon}
        renderPreview={() => <span className="truncate flex-1">{summary}</span>}
        onRemove={() => {
          trace.action('transition-control:remove', {});
          onChange('');
        }}
      />
      {panelPopup(btnRef)}
    </>
  );
}

export function TransitionControl({ mode = 'direct', ...mp }: AtomProps) {
  return (
    <UnifiedControlProvider property="transition" defaultValue="" mode={mode} {...mp}>
      <TransitionAtom />
    </UnifiedControlProvider>
  );
}
