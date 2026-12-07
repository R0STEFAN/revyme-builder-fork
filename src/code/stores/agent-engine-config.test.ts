// What a turn runs with: the chat runs on Revyme CREDITS, or on a local CLI
// (OpenCode, Mistral Vibe) where the connected service found one installed —
// and the composer's model select lists nothing else. Neither is offered in
// the open-source build, which ships without a service.
import { describe, it, expect } from 'vitest';
import { createStore } from 'jotai';
import {
  effectiveAgentConfig, providerNeedsKey, DEFAULT_MODELS,
  agentConfigAtom, agentEnginesAtom, agentServiceReachableAtom, isAgentConfiguredAtom, effectiveAgentConfigAtom, isChatEngine, type AgentProviderConfig,
} from './agent-chat-store';

describe('effectiveAgentConfig — credits or an installed local CLI', () => {
  it('a credits choice is kept as is', () => {
    const c = { provider: 'revyme' as const, model: 'openai/gpt-6-sol', apiKey: '' };
    expect(effectiveAgentConfig(c)).toBe(c);
  });

  it('an engine stored from before (the old local-CLI default, a pasted key) runs as credits on the default model', () => {
    expect(effectiveAgentConfig({ provider: 'claude-cli', model: '', apiKey: '' }))
      .toEqual({ provider: 'revyme', model: DEFAULT_MODELS.revyme, apiKey: '' });
    expect(effectiveAgentConfig({ provider: 'anthropic', model: 'x', apiKey: 'sk-ant-1' }))
      .toEqual({ provider: 'revyme', model: DEFAULT_MODELS.revyme, apiKey: '' });
  });

  it('a local CLI the service runs is kept; one it does not run falls back to credits', () => {
    const opencode = { provider: 'opencode' as const, model: 'mistral/zai-glm-5-4', apiKey: '' };
    expect(effectiveAgentConfig(opencode)).toBe(opencode);                        // not asked yet: taken as offered
    expect(effectiveAgentConfig(opencode, ['revyme', 'opencode'])).toBe(opencode);
    expect(effectiveAgentConfig(opencode, ['revyme'])).toEqual({ provider: 'revyme', model: DEFAULT_MODELS.revyme, apiKey: '' });
    const vibe = { provider: 'vibe' as const, model: 'mistral-large-4-0', apiKey: '' };
    expect(effectiveAgentConfig(vibe, ['revyme', 'opencode', 'vibe'])).toBe(vibe);
    expect(effectiveAgentConfig(vibe, ['revyme', 'opencode'])).toEqual({ provider: 'revyme', model: DEFAULT_MODELS.revyme, apiKey: '' });
  });

  it('the stored choice follows the engines the service answers with', () => {
    const store = createStore();
    store.set(agentConfigAtom, { provider: 'opencode', model: 'mistral/x', apiKey: '' });
    store.set(agentEnginesAtom, ['revyme', 'opencode']);
    expect(store.get(effectiveAgentConfigAtom).provider).toBe('opencode');
    // The same browser, later on a service without the CLI.
    store.set(agentEnginesAtom, ['revyme']);
    expect(store.get(effectiveAgentConfigAtom)).toEqual({ provider: 'revyme', model: DEFAULT_MODELS.revyme, apiKey: '' });
  });

  it('the chat can run only where the service runs one of its engines', () => {
    const store = createStore();
    store.set(agentConfigAtom, { provider: 'claude-cli', model: '', apiKey: '' });
    store.set(agentEnginesAtom, []); // the open-source build: no service
    expect(store.get(isAgentConfiguredAtom)).toBe(false);
    store.set(agentEnginesAtom, ['claude-cli', 'anthropic']); // a local service with neither credits nor the CLIs
    expect(store.get(isAgentConfiguredAtom)).toBe(false);
    store.set(agentEnginesAtom, ['revyme']);
    expect(store.get(isAgentConfiguredAtom)).toBe(true);
    store.set(agentEnginesAtom, ['opencode']); // no credits there, but OpenCode is installed
    expect(store.get(isAgentConfiguredAtom)).toBe(true);
    store.set(agentServiceReachableAtom, false);
    expect(store.get(isAgentConfiguredAtom)).toBe(false);
  });

  it('credits and the local CLIs need no key', () => {
    expect(providerNeedsKey('revyme')).toBe(false);
    expect(providerNeedsKey('opencode')).toBe(false);
    expect(providerNeedsKey('vibe')).toBe(false);
  });

  it('the engines the select lists: credits and the two local CLIs, nothing else the service may name', () => {
    const named: AgentProviderConfig['provider'][] = ['revyme', 'opencode', 'vibe', 'agy' as AgentProviderConfig['provider'], 'claude-cli', 'codex' as AgentProviderConfig['provider'], 'anthropic'];
    expect(named.filter(isChatEngine)).toEqual(['revyme', 'opencode', 'vibe']);
    expect(named.filter((p) => !isChatEngine(p))).toEqual(['agy', 'claude-cli', 'codex', 'anthropic']);
  });
});
