// src/ai/agent/tools/skills.ts
//
// The KNOWLEDGE tools — `load_manual` (the manual for a kind of work),
// `component_example` (a reference design-component master) and `get_dialect`
// (the whole-file dialect card). Backed by pure offline manuals from
// `@/ai/instructions` so both the in-app agent and offline capability tests
// resolve them deterministically without a remote service roundtrip.

import { z } from 'zod';
import type { AgentTool, AgentToolResult } from '@/ai/agent';
import { getOfflineManual } from '@/ai/instructions';
import { trace } from '@/shared/debug-trace';

function resolveOfflineKnowledge(tool: string, topic: string, missingMessage: string): AgentToolResult {
  const manual = getOfflineManual(topic);
  if (manual) {
    trace.action('agent-knowledge-tool:manual-loaded', { tool, topic, chars: manual.length });
    return {
      content: [{ type: 'text' as const, text: manual }],
      isError: false,
    };
  }
  trace.action('agent-knowledge-tool:manual-missing', { tool, topic });
  return {
    content: [{ type: 'text' as const, text: JSON.stringify({ error: missingMessage }) }],
    isError: true,
  };
}

export const SKILL_NAMES = ['code-component', 'cms', 'plugin'] as const;

export const loadSkillTool: AgentTool = {
  name: 'load_manual',
  description:
    'Load the detailed manual for a kind of work BEFORE doing it, when the context does not already carry it ("# Manual: …"). ' +
    '`code-component`: writing or editing a code component file — required annotations, the two render modes, controls, what may be imported. ' +
    '`cms`: building or filling a CMS collection — field types, content rules, translations. ' +
    '`plugin`: writing an editor plugin (plugins/<Name>.tsx) — the plugin SDK surface, the authoring shape, idioms. ' +
    'One call, a few KB; it saves a rejected write.',
  inputSchema: { name: z.enum(SKILL_NAMES) },
  category: 'meta',
  async execute(args) {
    const name = typeof args.name === 'string' ? args.name.trim() : '';
    return resolveOfflineKnowledge(
      'load_manual',
      name,
      `Could not load manual "${name || '(empty)'}" — available manuals: ${SKILL_NAMES.join(', ')}.`,
    );
  },
};

/**
 * `component_example` — a REAL design-component master as reference before
 * hand-writing one with `apply_file_edit`. Backed by offline manuals in
 * `@/ai/instructions`.
 */
export const componentExampleTool: AgentTool = {
  name: 'component_example',
  description:
    'Show a REAL design-component master as reference before writing or restructuring a components/*.tsx file by hand (apply_file_edit). ' +
    'The shape cannot be guessed — variantConfig, initialVariant in the signature, a variant root, connections, AnimatePresence. ' +
    "Patterns: 'two-state-toggle', 'hover-state', 'animate-presence', 'declared-props', 'motion-variants', 'many-variants', 'minimal'. Omit to list them. " +
    'Read the shape, then write your own — never copy the content. Prefer create_component / extract_component when a declaration is enough.',
  inputSchema: { pattern: z.string().optional() },
  category: 'meta',
  async execute(args) {
    const raw = typeof args.pattern === 'string' ? args.pattern.trim() : '';
    const topic = raw || 'patterns';
    return resolveOfflineKnowledge(
      'component_example',
      topic,
      `Unknown component example pattern "${topic}". Available patterns: two-state-toggle, hover-state, animate-presence, declared-props, motion-variants, many-variants, minimal.`,
    );
  },
};

/**
 * `get_dialect` — the whole-file DIALECT card for a kind of file: what a
 * page / design component / code component must look like for the builder
 * to resolve it (the same card the MCP `revyme_get_dialect` returns). For
 * `apply_file_edit` / `create_component` work; the semantic tools never
 * need it.
 */
export const getDialectTool: AgentTool = {
  name: 'get_dialect',
  description:
    'The builder\'s whole-file DIALECT for a kind of file — page | component | code-component: the exact source shape the editor resolves (data-ids, style objects, variant plumbing, annotations, allowed imports). ' +
    'Read it BEFORE writing a whole file with apply_file_edit; the semantic tools write the dialect for you and never need it.',
  inputSchema: { kind: z.enum(['page', 'component', 'code-component']) },
  category: 'meta',
  async execute(args) {
    const kind = typeof args.kind === 'string' ? args.kind.trim() : '';
    return resolveOfflineKnowledge(
      'get_dialect',
      kind,
      `Unknown dialect kind "${kind || '(empty)'}". Available kinds: page, component, code-component.`,
    );
  },
};
