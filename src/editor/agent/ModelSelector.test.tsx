// The composer's model chip: lists exactly what the connected service runs,
// grouped like the old Vibe model chip, and writes the stored choice.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { ModelSelector, modelChoices, currentChoice } from './ModelSelector';
import {
  agentConfigAtom, agentEnginesAtom, agentServiceReachableAtom, agentEffortAtom, effortFor, effortWire, type AgentProviderConfig,
} from '@/code/stores/agent-chat-store';
import { FALLBACK_MODELS, FALLBACK_DEFAULT, FALLBACK_RETIRED, type VibeModelCatalog } from '@/ai/vibe-models';

/** What the local CLIs answer with (the bridge's own catalogs, in short). */
const OPENCODE: VibeModelCatalog = {
  models: [
    { id: 'mistral/zai-glm-5-4', label: 'Zai GLM 5.4', vendor: 'mistral', tier: 'standard' },
    { id: 'opencode/tinsel-alpha-free', label: 'Tinsel Alpha Free', vendor: 'opencode', tier: 'standard' },
  ],
  defaultModel: 'mistral/zai-glm-5-4',
};
const VIBE: VibeModelCatalog = {
  models: [
    { id: '', label: 'Vibe default', vendor: 'mistral', tier: 'standard' },
    { id: 'mistral-large-4-0', label: 'Mistral Large 4', vendor: 'mistral', tier: 'standard' },
  ],
  defaultModel: '',
};

vi.mock('@/ai/vibe-models', async (orig) => {
  const real = await orig<typeof import('@/ai/vibe-models')>();
  return {
    ...real,
    fetchVibeModels: vi.fn(async () => ({ models: real.FALLBACK_MODELS, defaultModel: real.FALLBACK_DEFAULT })),
    fetchEngineModels: vi.fn(async (engine: string) => (engine === 'opencode' ? OPENCODE : VIBE)),
  };
});

const CATALOG = { models: FALLBACK_MODELS, defaultModel: FALLBACK_DEFAULT, retired: FALLBACK_RETIRED };
const cfg = (provider: AgentProviderConfig['provider'], model = '', apiKey = ''): AgentProviderConfig => ({ provider, model, apiKey });

beforeEach(() => { cleanup(); localStorage.clear(); });

function mount(engines: AgentProviderConfig['provider'][] | null, config: AgentProviderConfig) {
  const store = createStore();
  store.set(agentEnginesAtom, engines);
  store.set(agentServiceReachableAtom, engines === null ? null : true);
  store.set(agentConfigAtom, config);
  render(<Provider store={store}><ModelSelector /></Provider>);
  return store;
}

describe('modelChoices', () => {
  it('the credit catalog grouped by vendor — nothing else (no local CLI, no pasted keys)', () => {
    const rows = modelChoices(['revyme', 'claude-cli', 'anthropic'], CATALOG);
    expect(rows.every((r) => r.provider === 'revyme')).toBe(true);
    expect([...new Set(rows.map((r) => r.group))]).toEqual(['Claude', 'ChatGPT', 'Gemini']);
    expect(rows.find((r) => r.model === 'anthropic/claude-sonnet-5')?.note).toBe('standard');
  });

  it('a service without credits: no models', () => {
    expect(modelChoices(['claude-cli', 'anthropic'], CATALOG)).toEqual([]);
  });

  it('an off-catalog credits id reads as the model the service runs it on: a retired one\'s successor, else the default', () => {
    const rows = modelChoices(['revyme'], CATALOG);
    expect(currentChoice(rows, cfg('revyme', 'some/unknown-model'), CATALOG)?.model).toBe(FALLBACK_DEFAULT);
    // Picked Opus 4.8 before it left the catalog — still an Opus, not Flash.
    expect(currentChoice(rows, cfg('revyme', 'anthropic/claude-opus-4.8'), CATALOG)?.label).toBe('Claude Opus 5.5');
  });

  it('an installed local CLI adds its models under one header of its own, after the credit vendors', () => {
    const rows = modelChoices(['revyme', 'opencode', 'vibe'], CATALOG, { opencode: OPENCODE, vibe: VIBE });
    expect([...new Set(rows.map((r) => r.group))]).toEqual(['Claude', 'ChatGPT', 'Gemini', 'OpenCode', 'Vibe (Mistral)']);
    const openCode = rows.filter((r) => r.provider === 'opencode');
    expect(openCode.map((r) => r.model)).toEqual(['mistral/zai-glm-5-4', 'opencode/tinsel-alpha-free']);
    // The provider a model comes through, since the row itself does not say.
    expect(openCode.map((r) => r.note)).toEqual(['mistral', 'opencode']);
    const vibe = rows.filter((r) => r.provider === 'vibe');
    expect(vibe.map((r) => r.label)).toEqual(['Vibe default', 'Mistral Large 4']);
    expect(vibe[1]!.note).toBe('mistral-large-4-0');
  });

  it('a local CLI is listed only when the service runs it, and only once its models have arrived', () => {
    expect(modelChoices(['revyme'], CATALOG, { opencode: OPENCODE }).some((r) => r.provider === 'opencode')).toBe(false);
    expect(modelChoices(['revyme', 'opencode'], CATALOG).some((r) => r.provider === 'opencode')).toBe(false);
    expect(modelChoices(['revyme', 'opencode'], CATALOG, { opencode: OPENCODE }).filter((r) => r.provider === 'opencode')).toHaveLength(2);
  });

  it('a local model the CLI no longer lists reads as that CLI\'s default', () => {
    const rows = modelChoices(['revyme', 'opencode'], CATALOG, { opencode: OPENCODE });
    expect(currentChoice(rows, cfg('opencode', 'gone/model'), CATALOG, { opencode: OPENCODE })?.model).toBe('mistral/zai-glm-5-4');
    expect(currentChoice(rows, cfg('opencode', 'opencode/tinsel-alpha-free'), CATALOG, { opencode: OPENCODE })?.label).toBe('Tinsel Alpha Free');
  });
});

describe('ModelSelector', () => {
  it('shows the model on the chip, lists the credit models under vendor headers, and picking one stores it', () => {
    const store = mount(['revyme', 'claude-cli'], cfg('revyme', 'anthropic/claude-sonnet-5'));
    const chip = screen.getByTestId('agent-model-select');
    expect(chip.textContent).toContain('Claude Sonnet 5');
    // The chip carries the model maker's logo.
    expect(chip.querySelector('svg[data-vendor="anthropic"]')).toBeTruthy();
    fireEvent.click(chip);
    expect(screen.getByText('Gemini')).toBeTruthy();
    // Each vendor header has its logo beside the name.
    for (const [name, vendor] of [['Claude', 'anthropic'], ['ChatGPT', 'openai'], ['Gemini', 'google']]) {
      expect(screen.getByText(name).parentElement!.querySelector(`svg[data-vendor="${vendor}"]`)).toBeTruthy();
    }
    expect(screen.queryByText(/Claude Code/)).toBeNull();
    // No settings entry under the list any more.
    expect(screen.queryByText(/Agent settings/)).toBeNull();
    fireEvent.click(screen.getByText('GPT-6 Sol'));
    expect(store.get(agentConfigAtom)).toEqual({ provider: 'revyme', model: 'openai/gpt-6-sol', apiKey: '' });
    expect(screen.getByTestId('agent-model-select').textContent).toContain('GPT-6 Sol');
  });

  it('a stored non-credits engine (the old CLI default) shows as the default credit model', () => {
    mount(['revyme'], cfg('claude-cli'));
    expect(screen.getByTestId('agent-model-select').textContent).toContain('Claude Sonnet 5');
  });

  it('no engine at all on the service: a disabled "No agent" chip', () => {
    mount([], cfg('revyme', 'anthropic/claude-sonnet-5'));
    const chip = screen.getByTestId('agent-model-select') as HTMLButtonElement;
    expect(chip.disabled).toBe(true);
    expect(chip.textContent).toContain('No agent');
  });

  it('OpenCode installed: its models under an OpenCode header, each with its provider; picking one stores it and the chip shows it', async () => {
    const store = mount(['revyme', 'opencode'], cfg('revyme', 'anthropic/claude-sonnet-5'));
    fireEvent.click(screen.getByTestId('agent-model-select'));
    const row = await screen.findByText('Zai GLM 5.4');
    // The header carries the engine's own mark, not the model maker's.
    const header = screen.getByText('OpenCode').parentElement!;
    expect(header.querySelector('svg[data-vendor="opencode"]')).toBeTruthy();
    expect(row.closest('button')!.textContent).toContain('mistral');
    expect(screen.getByText('Tinsel Alpha Free').closest('button')!.textContent).toContain('opencode');
    // The credit models are still there, above (the chip shows one of them too).
    expect(screen.getAllByText('Claude Sonnet 5').length).toBeGreaterThan(0);
    fireEvent.click(row);
    expect(store.get(agentConfigAtom)).toEqual({ provider: 'opencode', model: 'mistral/zai-glm-5-4', apiKey: '' });
    const chip = screen.getByTestId('agent-model-select');
    expect(chip.textContent).toContain('Zai GLM 5.4');
    expect(chip.querySelector('svg[data-vendor="mistral"]')).toBeTruthy();
    expect(chip.getAttribute('title')).toContain('local OpenCode CLI');
  });

  it('Vibe installed: its default first, then its catalog, under a Mistral-marked header', async () => {
    const store = mount(['revyme', 'vibe'], cfg('vibe'));
    // The stored default needs no catalog to be shown.
    expect(screen.getByTestId('agent-model-select').textContent).toContain('Default');
    fireEvent.click(screen.getByTestId('agent-model-select'));
    await screen.findByText('Mistral Large 4');
    expect(screen.getByText('Vibe (Mistral)').parentElement!.querySelector('svg[data-vendor="mistral"]')).toBeTruthy();
    fireEvent.click(screen.getByText('Mistral Large 4'));
    expect(store.get(agentConfigAtom)).toEqual({ provider: 'vibe', model: 'mistral-large-4-0', apiKey: '' });
    expect(screen.getByTestId('agent-model-select').textContent).toContain('Mistral Large 4');
  });

  it('a service with a local CLI but no credits still runs the chat, on that CLI alone', async () => {
    mount(['opencode'], cfg('revyme', 'anthropic/claude-sonnet-5'));
    const chip = screen.getByTestId('agent-model-select') as HTMLButtonElement;
    expect(chip.disabled).toBe(false);
    fireEvent.click(chip);
    await screen.findByText('Zai GLM 5.4');
    expect(screen.queryByText('Claude')).toBeNull();
    expect(screen.getByText('OpenCode')).toBeTruthy();
  });
});

describe('thinking effort, per model', () => {
  it('each OpenRouter model row shows its tier and effort; hovering opens the efforts it takes', () => {
    mount(['revyme'], cfg('revyme', 'google/gemini-3.8-flash'));
    fireEvent.click(screen.getByTestId('agent-model-select'));
    const sonnet = screen.getByText('Claude Sonnet 5').closest('button')!;
    expect(sonnet.textContent).toContain('standard · Low');
    fireEvent.mouseEnter(sonnet);
    const flyout = screen.getByTestId('searchable-dropdown-submenu');
    // Always thinking: Low is the least, and it is Claude's default.
    expect([...flyout.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Lowdefault', 'Medium', 'High']);
    // Gemini: its levels only — a level is what makes it send its thinking.
    // The chip also reads "Gemini 3.8 Flash" — take the LIST row.
    fireEvent.mouseEnter(screen.getAllByText('Gemini 3.8 Flash').map((e) => e.closest('button')!).find((b) => b.dataset.testid !== 'agent-model-select')!);
    expect([...screen.getByTestId('searchable-dropdown-submenu').querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Low', 'Medium', 'Highdefault']);
  });

  it('picking an effort stores it for THAT model and switches to it; the chip names a non-default effort', () => {
    const store = mount(['revyme'], cfg('revyme', 'google/gemini-3.8-flash'));
    fireEvent.click(screen.getByTestId('agent-model-select'));
    fireEvent.mouseEnter(screen.getByText('Claude Sonnet 5').closest('button')!);
    fireEvent.click(screen.getByText('High'));
    expect(store.get(agentEffortAtom)).toEqual({ 'anthropic/claude-sonnet-5': 'high' });
    expect(store.get(agentConfigAtom).model).toBe('anthropic/claude-sonnet-5');
    expect(screen.getByTestId('agent-model-select').textContent).toContain('Claude Sonnet 5 · High');
  });
});

describe('what a turn sends', () => {
  it('every OpenRouter model always sends a level — Low at the least; no control sends nothing', () => {
    expect(effortWire(effortFor({ 'anthropic/claude-sonnet-5': 'medium' }, 'revyme', 'anthropic/claude-sonnet-5'))).toBe('medium');
    expect(effortWire(effortFor({}, 'revyme', 'anthropic/claude-sonnet-5'))).toBe('low');
    expect(effortWire(effortFor({}, 'revyme', 'openai/gpt-6-sol'))).toBe('medium');
    // An "Off" stored before thinking became mandatory runs at the default.
    expect(effortFor({ 'anthropic/claude-sonnet-5': 'off' }, 'revyme', 'anthropic/claude-sonnet-5')).toBe('low');
    expect(effortFor({ 'x': 'high' }, 'claude-cli', 'opus')).toBeNull();
    // A stored level the model does not take falls back to its default —
    // and Gemini's default is a level that IS sent (it hides its thinking otherwise).
    expect(effortFor({ 'google/gemini-3.8-flash': 'auto' }, 'revyme', 'google/gemini-3.8-flash')).toBe('high');
    expect(effortWire(effortFor({}, 'revyme', 'google/gemini-3.8-flash'))).toBe('high');
  });
});
