// agent/ModelSelector.tsx — which model the agent's next turn runs on.
//
// Sits at the left of the composer's footer. It lists the engines the
// connected service runs and nothing else: the Revyme CREDIT models (GET
// /api/freeform/models, the same list the service clamps to), grouped by
// vendor with the speed tier on the right, like the old Vibe panel's model
// chip; and, where the service found them installed, the local CLIs —
// OpenCode on every model its own providers offer, Mistral Vibe on its
// catalog — each under one header, on the user's own account. No pasted keys,
// no settings entry (owner, 2026-09-23): bringing your own AI is the MCP
// connector, set up in the site settings, or one of those CLIs.
// Same combobox as the branch chip beside it (SearchableDropdown), opening
// upward in a portal.
//
// EFFORT, per credit model: hovering a row opens a flyout to its right with
// the thinking efforts that model takes (agent-chat-store effortOptionsFor) —
// picking one stores it for that model AND switches to it. The row shows the
// model's tier and its effort; the chip shows the effort when it is not the
// model's default.

import { useEffect, useMemo, useState } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import SearchableDropdown from '@/editor/ui/SearchableDropdown';
import {
  agentConfigAtom, agentEnginesAtom, agentServiceReachableAtom, agentEffortAtom, effectiveAgentConfig, isChatEngine, isLocalEngine,
  effortOptionsFor, effortFor, EFFORT_LABELS, type AgentProviderConfig, type AgentEffort,
} from '@/code/stores/agent-chat-store';
import {
  fetchVibeModels, fetchEngineModels, groupByVendor, FALLBACK_MODELS, FALLBACK_DEFAULT, FALLBACK_RETIRED,
  type LocalEngine, type VibeModelCatalog, type VibeModel,
} from '@/ai/vibe-models';
import { trace } from '@/shared/debug-trace';
import { VendorLogo } from './vendor-logos';

type Provider = AgentProviderConfig['provider'];

export interface ModelChoice {
  provider: Provider;
  model: string;
  /** The row in the list. */
  label: string;
  /** The chip — the row's label with the engine when the row alone is vague. */
  chip: string;
  group: string;
  vendor: VibeModel['vendor'];
  /** The header's mark when the group is an engine rather than a maker. */
  groupVendor?: VibeModel['vendor'];
  note?: string;
}

const choiceKey = (provider: Provider, model: string) => `${provider}:${model}`;

/** The one header a local CLI's models sit under. */
const ENGINE_GROUPS: Record<LocalEngine, { group: string; vendor: VibeModel['vendor']; account: string }> = {
  opencode: { group: 'OpenCode', vendor: 'opencode', account: 'your own providers' },
  vibe: { group: 'Vibe (Mistral)', vendor: 'mistral', account: 'your own Mistral account' },
};

/** Every model the offered engines run, in list order — credits by vendor,
 *  then each local CLI under its header. An engine's rows appear once its
 *  catalog has arrived (`engines`). */
export function modelChoices(
  offered: Provider[],
  catalog: VibeModelCatalog,
  engines: Partial<Record<LocalEngine, VibeModelCatalog>> = {},
): ModelChoice[] {
  const choices: ModelChoice[] = [];
  if (offered.includes('revyme')) {
    choices.push(...groupByVendor(catalog.models).flatMap((g) => g.models.map((m): ModelChoice => ({
      provider: 'revyme', model: m.id, label: m.label, chip: m.label, group: g.label, vendor: m.vendor, note: m.tier,
    }))));
  }
  if (offered.includes('opencode') && engines.opencode) {
    choices.push(...engines.opencode.models.map((m): ModelChoice => ({
      provider: 'opencode', model: m.id, label: m.label, chip: m.label,
      group: ENGINE_GROUPS.opencode.group, vendor: m.vendor, groupVendor: ENGINE_GROUPS.opencode.vendor,
      // The provider a model comes through — `mistral/zai-glm-5-4` is Mistral's.
      note: m.id.split('/')[0] || undefined,
    })));
  }
  if (offered.includes('vibe') && engines.vibe) {
    choices.push(...engines.vibe.models.map((m): ModelChoice => ({
      provider: 'vibe', model: m.id, label: m.label, chip: m.label,
      group: ENGINE_GROUPS.vibe.group, vendor: ENGINE_GROUPS.vibe.vendor,
      // The alias `--model` takes, when the label does not already say it.
      note: m.id && m.id !== m.label.toLowerCase() ? m.id : undefined,
    })));
  }
  return choices;
}

/** The row a stored choice runs as. Credits run a retired id on its
 *  successor and anything else off-catalog on the default (the server's
 *  resolveModelId), so the chip says that one; a local CLI runs a model it no
 *  longer lists on its own default, and shows that row. */
export function currentChoice(
  choices: ModelChoice[],
  current: AgentProviderConfig,
  catalog: VibeModelCatalog,
  engines: Partial<Record<LocalEngine, VibeModelCatalog>> = {},
): ModelChoice | null {
  const exact = choices.find((c) => c.provider === current.provider && c.model === current.model);
  if (exact) return exact;
  if (current.provider === 'opencode' || current.provider === 'vibe') {
    const runs = engines[current.provider]?.defaultModel ?? '';
    return choices.find((c) => c.provider === current.provider && c.model === runs)
      ?? choices.find((c) => c.provider === current.provider)
      ?? null;
  }
  if (current.provider !== 'revyme') return null;
  const runs = catalog.retired?.[current.model] ?? catalog.defaultModel;
  return choices.find((c) => c.provider === 'revyme' && c.model === runs) ?? null;
}

const NO_CATALOG: VibeModelCatalog = { models: [], defaultModel: '' };

/** Same chip recipe as the branch selector beside it. */
const TRIGGER_CLASS =
  'flex h-6 max-w-[min(11rem,100%)] items-center gap-1.5 px-1.5 text-[11px] cut-corners text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] outline-none transition-colors disabled:opacity-40 disabled:cursor-default disabled:hover:bg-transparent';
const INPUT_CLASS =
  'w-full px-2 py-1.5 text-xs bg-black/[0.06] hover:bg-black/[0.09] focus:bg-black/[0.12] dark:bg-white/[0.1] dark:hover:bg-white/[0.14] dark:focus:bg-white/[0.12] cut-corners text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] outline-none transition-colors';
const PANEL_PORTAL = { placement: 'up' as const, width: 250 };


export function ModelSelector() {
  const [config, setConfig] = useAtom(agentConfigAtom);
  const [efforts, setEfforts] = useAtom(agentEffortAtom);
  const offered = useAtomValue(agentEnginesAtom);
  const reachable = useAtomValue(agentServiceReachableAtom);
  const effective = useMemo(() => effectiveAgentConfig(config, offered ?? null), [config, offered]);

  const [catalog, setCatalog] = useState<VibeModelCatalog>({ models: FALLBACK_MODELS, defaultModel: FALLBACK_DEFAULT, retired: FALLBACK_RETIRED });
  // Each local CLI's models, once asked for — absent until then.
  const [engineCatalogs, setEngineCatalogs] = useState<Partial<Record<LocalEngine, VibeModelCatalog>>>({});
  const offersCredits = !!offered?.includes('revyme');
  const offersOpenCode = !!offered?.includes('opencode');
  const offersVibe = !!offered?.includes('vibe');
  useEffect(() => {
    let live = true;
    void fetchVibeModels(undefined, true).then((c) => { if (live && c.models.length) setCatalog(c); });
    return () => { live = false; };
  }, [offersCredits]);
  // Asked again on every open of the builder: a CLI's model list changes with
  // its own login and providers, which this build knows nothing about.
  useEffect(() => {
    let live = true;
    const asked: LocalEngine[] = [];
    if (offersOpenCode) asked.push('opencode');
    if (offersVibe) asked.push('vibe');
    for (const engine of asked) {
      void fetchEngineModels(engine, true).then((c) => {
        if (live) setEngineCatalogs((prev) => ({ ...prev, [engine]: c }));
      });
    }
    return () => { live = false; };
  }, [offersOpenCode, offersVibe]);

  const choices = useMemo(() => modelChoices(offered ?? [], catalog, engineCatalogs), [offered, catalog, engineCatalogs]);
  const active = currentChoice(choices, effective, catalog, engineCatalogs);
  const unavailable = reachable === false || !offered || !offered.some(isChatEngine);
  // A local model whose catalog is still on its way: the id says which one,
  // and a CLI asked for nothing in particular runs on its default.
  const chip = active?.chip
    ?? (effective.model ? (effective.model.split('/').pop() ?? effective.model) : undefined)
    ?? (isLocalEngine(effective.provider) ? 'Default' : undefined);

  const pick = (c: ModelChoice) => {
    setConfig({ provider: c.provider, model: c.model, apiKey: '' });
    trace.action('agent-model-select:pick', { provider: c.provider, model: c.model });
  };

  const effortOf = (c: ModelChoice) => effortFor(efforts, c.provider, c.model);
  const pickEffort = (c: ModelChoice, effort: AgentEffort) => {
    setEfforts({ ...efforts, [c.model]: effort });
    pick(c);
    trace.action('agent-model-select:effort', { model: c.model, effort });
  };
  // The chip names the effort only when it is not the model's default.
  const activeEffort = active ? effortOf(active) : null;
  const activeDefault = active ? effortOptionsFor(active.provider, active.model)?.fallback : undefined;
  const triggerLabel = unavailable ? 'No agent'
    : active && activeEffort && activeEffort !== activeDefault ? `${active.chip} · ${EFFORT_LABELS[activeEffort]}`
      : chip ?? 'Choose a model';

  return (
    <div data-testid="agent-model-switcher" data-model={active ? choiceKey(active.provider, active.model) : ''} className="relative min-w-0">
      <SearchableDropdown
        items={choices}
        getKey={(c) => choiceKey(c.provider, c.model)}
        getLabel={(c) => c.label}
        getTrailing={(c) => {
          const e = effortOf(c);
          if (!e) return c.note || null;
          return c.note ? `${c.note} · ${EFFORT_LABELS[e]}` : EFFORT_LABELS[e];
        }}
        getSubmenu={(c) => {
          const opts = effortOptionsFor(c.provider, c.model);
          if (!opts) return null;
          return {
            title: 'Thinking effort',
            // The level the model runs at until you pick is marked as such.
            options: opts.options.map((o) => ({ key: o, label: EFFORT_LABELS[o], note: o === opts.fallback ? 'default' : undefined })),
            activeKey: effortOf(c),
            onPick: (key) => pickEffort(c, key as AgentEffort),
          };
        }}
        getGroup={(c) => c.group}
        getGroupIcon={(group) => {
          const first = choices.find((c) => c.group === group);
          const vendor = first?.groupVendor ?? first?.vendor;
          return vendor ? <VendorLogo vendor={vendor} /> : null;
        }}
        matches={(c, q) => `${c.label} ${c.group} ${c.model} ${c.note ?? ''}`.toLowerCase().includes(q)}
        activeKey={active ? choiceKey(active.provider, active.model) : null}
        triggerLabel={triggerLabel}
        triggerIcon={!unavailable && active ? <VendorLogo vendor={active.vendor} /> : null}
        itemIcon={null}
        placeholder="Search models…"
        emptyText="No model matches."
        triggerClassName={TRIGGER_CLASS}
        inputClassName={INPUT_CLASS}
        listClassName="max-h-72 overflow-y-auto scrollbar-hide py-1"
        onSelect={pick}
        portal={PANEL_PORTAL}
        disabled={unavailable}
        triggerTestId="agent-model-select"
        title={
          reachable === false ? 'Can’t reach the Revyme AI service'
            : unavailable ? 'This AI service runs no engine for the chat'
              : active?.provider === 'opencode' || active?.provider === 'vibe'
                ? `The model the next turn runs on — your local ${ENGINE_GROUPS[active.provider].group} CLI, on ${ENGINE_GROUPS[active.provider].account}; no credits`
                : 'The model the next turn runs on — billed to your workspace’s credits'
        }
      />
    </div>
  );
}
