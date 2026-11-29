// dev/Showroom.tsx — Isolated dev-only component showroom (?showroom=<name>).
// Gated behind `import.meta.env.DEV` in src/main.tsx so production builds
// tree-shake this module completely and dev checks can inspect components
// without mounting ProjectLoader.

import { useEffect, useRef, useState, type ReactElement } from 'react';
import { useSetAtom } from 'jotai';
import Button from '@/design-system/Button';
import DropdownMenu, { type DropdownMenuEntry } from '@/design-system/DropdownMenu';
import { CanvasEditPill } from '@/canvas/ui/CanvasEditPill';
import {
  canvasEditPillAtom,
  type CanvasEditPillState,
} from '@/code/stores/agent-canvas-presence-store';
import type { AgentToolEntry } from '@/code/stores/agent-chat-store';
import { ActivityList } from '@/editor/agent/ActivityCard';
import { trace } from '@/shared/debug-trace';

const BUTTON_VARIANTS = ['primary', 'secondary', 'ghost', 'danger'] as const;
const BUTTON_SIZES = ['sm', 'md', 'lg'] as const;

function ButtonShowcase(): ReactElement {
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-2">
        <span className="text-xs font-medium uppercase tracking-wider text-[var(--text-tertiary)]">
          Variants
        </span>
        <div className="flex flex-wrap items-center gap-3">
          {BUTTON_VARIANTS.map((variant) => (
            <Button key={variant} variant={variant}>
              {variant}
            </Button>
          ))}
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-xs font-medium uppercase tracking-wider text-[var(--text-tertiary)]">
          Sizes
        </span>
        <div className="flex flex-wrap items-center gap-3">
          {BUTTON_SIZES.map((size) => (
            <Button key={size} variant="primary" size={size}>
              Size {size}
            </Button>
          ))}
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-xs font-medium uppercase tracking-wider text-[var(--text-tertiary)]">
          States
        </span>
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="primary" loading>
            Loading
          </Button>
          <Button variant="secondary" disabled>
            Disabled
          </Button>
        </div>
      </div>
    </div>
  );
}

function DropdownMenuShowcase(): ReactElement {
  const anchorRef = useRef<HTMLButtonElement>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [lastAction, setLastAction] = useState<string>('None');

  const triggerAction = (label: string) => {
    trace.action('showroom:dropdown-item', { label });
    setLastAction(label);
  };

  const items: DropdownMenuEntry[] = [
    { id: 'rename', label: 'Rename layer', shortcut: '⌘R', onClick: () => triggerAction('Rename layer') },
    { id: 'duplicate', label: 'Duplicate', shortcut: '⌘D', onClick: () => triggerAction('Duplicate') },
    { type: 'separator' },
    {
      id: 'move',
      label: 'Move to section',
      submenuItems: [
        { id: 'hero', label: 'Hero', onClick: () => triggerAction('Move to Hero') },
        { id: 'features', label: 'Features', onClick: () => triggerAction('Move to Features') },
        { id: 'footer', label: 'Footer', onClick: () => triggerAction('Move to Footer') },
      ],
      onClick: () => {},
    },
    { type: 'separator' },
    { id: 'delete', label: 'Delete', danger: true, shortcut: '⌫', onClick: () => triggerAction('Delete') },
  ];

  const handleToggle = () => {
    setIsOpen((prev) => {
      const next = !prev;
      trace.action('showroom:dropdown-toggle', { open: next });
      return next;
    });
  };

  return (
    <div className="flex flex-col items-start gap-4">
      <div className="flex items-center gap-3">
        <Button ref={anchorRef} variant="secondary" onClick={handleToggle}>
          {isOpen ? 'Close menu' : 'Open menu'}
        </Button>
        <span className="text-xs text-[var(--text-secondary)]">
          Last action: <strong className="text-[var(--text-primary)]">{lastAction}</strong>
        </span>
      </div>

      <DropdownMenu
        isOpen={isOpen}
        onClose={() => setIsOpen(false)}
        items={items}
        anchorRef={anchorRef}
        position="bottom-left"
        hoverStyle="accent"
      />
    </div>
  );
}

const SAMPLE_PILL_STATES: Record<CanvasEditPillState['phase'], CanvasEditPillState> = {
  working: {
    runId: 'showroom-run-1',
    phase: 'working',
    instruction: 'Updating hero typography & spacing',
    targetNodeIds: ['hero-title', 'hero-cta'],
  },
  waiting: {
    runId: 'showroom-run-1',
    phase: 'waiting',
    instruction: 'Updating hero typography & spacing',
    waitingOn: 'Confirm brand accent color before applying tokens',
    targetNodeIds: ['hero-title'],
  },
  done: {
    runId: 'showroom-run-1',
    phase: 'done',
    instruction: 'Updated 2 layers in hero section',
    targetNodeIds: ['hero-title', 'hero-cta'],
  },
  failed: {
    runId: 'showroom-run-1',
    phase: 'failed',
    instruction: 'Could not resolve target node',
    waitingOn: 'Target node was removed during edit',
    targetNodeIds: [],
  },
};

function CanvasEditPillShowcase(): ReactElement {
  const setPill = useSetAtom(canvasEditPillAtom);
  const [phase, setPhase] = useState<CanvasEditPillState['phase']>('working');

  useEffect(() => {
    setPill(SAMPLE_PILL_STATES[phase]);
  }, [phase, setPill]);

  useEffect(() => {
    return () => {
      setPill(null);
    };
  }, [setPill]);

  const handleSelectPhase = (nextPhase: CanvasEditPillState['phase']) => {
    trace.action('showroom:canvas-edit-pill-phase', { phase: nextPhase });
    setPhase(nextPhase);
    setPill(SAMPLE_PILL_STATES[nextPhase]);
  };

  return (
    <div className="flex flex-col gap-4">
      <p className="text-xs text-[var(--text-secondary)]">
        Seeds <code>canvasEditPillAtom</code> so the floating pill renders at the bottom of the viewport.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        {(['working', 'waiting', 'done', 'failed'] as const).map((p) => (
          <Button
            key={p}
            size="sm"
            variant={phase === p ? 'primary' : 'secondary'}
            onClick={() => handleSelectPhase(p)}
          >
            {p}
          </Button>
        ))}
      </div>
      <CanvasEditPill />
    </div>
  );
}

const SAMPLE_ACTIVITY_TOOLS: AgentToolEntry[] = [
  { id: 't1', name: 'get_node_tree', ok: true, ms: 420 },
  { id: 't2', name: 'create_token', ok: true, count: 4, ms: 850 },
  { id: 't3', name: 'set_motion_preset', ok: true, count: 2, ms: 1350 },
  { id: 't4', name: 'audit_design', ok: true, ms: 1620 },
];

function ActivityCardShowcase(): ReactElement {
  const [live, setLive] = useState(false);

  return (
    <div className="flex max-w-md flex-col gap-4">
      <div className="flex items-center gap-2">
        <Button
          size="sm"
          variant={live ? 'primary' : 'secondary'}
          onClick={() => {
            setLive((prev) => {
              const next = !prev;
              trace.action('showroom:activity-live-toggle', { live: next });
              return next;
            });
          }}
        >
          {live ? 'Live: ON' : 'Live: OFF'}
        </Button>
      </div>
      <ActivityList tools={SAMPLE_ACTIVITY_TOOLS} live={live} />
    </div>
  );
}

export const SHOWROOM_REGISTRY: Record<string, () => ReactElement> = {
  Button: () => <ButtonShowcase />,
  DropdownMenu: () => <DropdownMenuShowcase />,
  CanvasEditPill: () => <CanvasEditPillShowcase />,
  ActivityCard: () => <ActivityCardShowcase />,
};

export default function Showroom({ name }: { name: string }): ReactElement {
  const entries = Object.keys(SHOWROOM_REGISTRY);
  const Entry = Object.prototype.hasOwnProperty.call(SHOWROOM_REGISTRY, name)
    ? SHOWROOM_REGISTRY[name]
    : undefined;

  return (
    <div className="min-h-screen bg-[var(--bg-primary)] text-[var(--text-primary)]">
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-[var(--border-light)] bg-[var(--bg-secondary)] px-6 py-3">
        <div className="flex items-center gap-3">
          <span className="text-xs font-semibold uppercase tracking-wider text-[var(--accent-text,var(--accent))]">
            Showroom
          </span>
          <span className="text-sm font-medium text-[var(--text-primary)]">{name}</span>
        </div>

        <nav aria-label="Showroom components" className="flex flex-wrap items-center gap-2">
          {entries.map((key) => {
            const active = key === name;
            return (
              <a
                key={key}
                href={`?showroom=${encodeURIComponent(key)}`}
                aria-current={active ? 'page' : undefined}
                className={`rounded px-2.5 py-1 text-xs font-medium transition-colors ${
                  active
                    ? 'bg-[var(--accent)] text-[var(--accent-fg)]'
                    : 'bg-[var(--bg-tertiary,rgba(255,255,255,0.06))] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                {key}
              </a>
            );
          })}
        </nav>
      </header>

      <main className="mx-auto max-w-4xl p-8">
        {Entry ? (
          <div className="rounded-lg border border-[var(--border-light)] bg-[var(--bg-secondary)] p-6">
            <Entry />
          </div>
        ) : (
          <div className="flex flex-col gap-3 rounded-lg border border-[var(--border-light)] bg-[var(--bg-secondary)] p-6">
            <h1 className="text-sm font-semibold text-[var(--text-primary)]">
              Unknown showroom entry: &ldquo;{name}&rdquo;
            </h1>
            <p className="text-xs text-[var(--text-secondary)]">
              Select one of the registered components below:
            </p>
            <ul className="flex flex-wrap gap-2">
              {entries.map((key) => (
                <li key={key}>
                  <a
                    href={`?showroom=${encodeURIComponent(key)}`}
                    className="inline-block rounded border border-[var(--border-light)] px-3 py-1.5 text-xs text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                  >
                    {key}
                  </a>
                </li>
              ))}
            </ul>
          </div>
        )}
      </main>
    </div>
  );
}
