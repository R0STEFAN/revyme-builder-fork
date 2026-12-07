import { describe, it, expect } from 'vitest';
import { createStore } from 'jotai';
import { agentConfigAtom, isAgentConfiguredAtom, providerNeedsKey, DEFAULT_MODELS } from './agent-chat-store';

describe('agent provider config', () => {
  it('defaults to Revyme credits on the default model — usable with no setup', () => {
    const store = createStore();
    const cfg = store.get(agentConfigAtom);
    expect(cfg).toEqual({ provider: 'revyme', model: DEFAULT_MODELS.revyme, apiKey: '' });
    expect(store.get(isAgentConfiguredAtom)).toBe(true);   // no key needed
  });

  it('the local CLIs are keyless too; every BYOK provider needs one', () => {
    for (const p of ['claude-cli', 'opencode', 'vibe'] as const) {
      expect(providerNeedsKey(p)).toBe(false);
    }
    for (const p of ['anthropic', 'openai', 'google', 'openrouter'] as const) {
      expect(providerNeedsKey(p)).toBe(true);
    }
  });

  it('a stored pasted-key engine runs as credits — no key to wait for', () => {
    const store = createStore();
    store.set(agentConfigAtom, { provider: 'anthropic', model: DEFAULT_MODELS.anthropic, apiKey: '' });
    expect(store.get(isAgentConfiguredAtom)).toBe(true);
  });

  it('every provider has a default model except the CLIs, which follow their own', () => {
    expect(DEFAULT_MODELS['claude-cli']).toBe('');
    expect(DEFAULT_MODELS.opencode).toBe('');
    expect(DEFAULT_MODELS.vibe).toBe('');
    for (const p of ['anthropic', 'openai', 'google', 'openrouter'] as const) {
      expect(DEFAULT_MODELS[p].length).toBeGreaterThan(0);
    }
  });
});
