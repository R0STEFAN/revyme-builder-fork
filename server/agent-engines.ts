// agent-engines.ts — the local CLI engines the chat can run a turn on next to
// the credits service: OpenCode (`opencode run`) and Mistral Vibe
// (`vibe --prompt`).
//
// Each engine answers three questions for mcp-bridge.ts: where its binary is,
// where its model list comes from, and how one line of its output maps onto
// the bridge's turn events (the ones agent-client.ts reads). The turn itself
// — the worktree, the prompt, the SSE reply — stays in mcp-bridge.ts.
//
// Both engines reach the canvas the same way the agy CLI does: through the
// "revyme-builder" MCP server. It is configured per worktree (the directory
// the agent runs in), so nothing is written to the user's own CLI config.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export type LocalEngine = 'opencode' | 'vibe';
export const LOCAL_ENGINES: readonly LocalEngine[] = ['opencode', 'vibe'];

/** The CLI whose event stream a turn reads. */
export type AgentHarness = 'agy' | LocalEngine;

export type EngineVendor = 'google' | 'anthropic' | 'openai' | 'mistral' | 'opencode' | 'other';
export interface EngineModel {
  id: string;
  label: string;
  vendor: EngineVendor;
  tier: 'fast' | 'standard' | 'best';
}
export interface EngineCatalog {
  models: EngineModel[];
  /** '' = the engine's own configured default (the turn passes no --model). */
  defaultModel: string;
}

export function isLocalEngine(value: unknown): value is LocalEngine {
  return value === 'opencode' || value === 'vibe';
}

/** The MCP server the agents edit the canvas through. */
export const MCP_SERVER_NAME = 'revyme-builder';

// ─── Finding the binary ──────────────────────────────────────────────────────

/** What to spawn — a real executable, never a shell. */
export interface CliCommand {
  command: string;
  /** Words that go before the caller's own (an npm shim's script entry). */
  args: string[];
}

const RESOLVE_TTL_MS = 30_000;
const resolvedClis = new Map<string, { at: number; cmd: CliCommand | null }>();

/** The npm `.cmd` shim runs one quoted path under `%dp0%`; when that path is
 *  an executable (or a script `node` can run) the shim is skipped and the
 *  target spawned directly — a prompt on the command line cannot survive a
 *  shell, and Node will not spawn a `.cmd` without one. */
function npmShimTarget(shim: string, dir: string, exists: (p: string) => boolean): CliCommand | null {
  let text: string;
  try {
    text = fs.readFileSync(shim, 'utf8');
  } catch {
    return null;
  }
  const m = text.match(/"%~?dp0%\\([^"\r\n]+)"/);
  if (!m) return null;
  const target = path.resolve(dir, m[1]);
  if (!exists(target)) return null;
  if (/\.(exe|com)$/i.test(target)) return { command: target, args: [] };
  if (/\.[cm]?js$/i.test(target)) return { command: process.execPath, args: [target] };
  return null;
}

/** `name` on a PATH value → what to spawn, or null when it is not installed.
 *  The first directory that has it wins, like the shell. */
export function resolveCliFromPath(
  name: string,
  pathValue: string,
  platform: string,
  exists: (p: string) => boolean = fs.existsSync,
  extraDirs: string[] = [],
): CliCommand | null {
  const win = platform === 'win32';
  for (const entry of [...pathValue.split(win ? ';' : ':'), ...extraDirs]) {
    // A Windows PATH entry may be quoted; a trailing backslash would escape the quote.
    const dir = entry.replace(/^"(.*)"$/, '$1').trim();
    if (!dir) continue;
    const exe = win ? path.join(dir, `${name}.exe`) : path.join(dir, name);
    if (exists(exe)) return { command: exe, args: [] };
    if (!win) continue;
    for (const ext of ['.cmd', '.bat']) {
      const shim = path.join(dir, `${name}${ext}`);
      if (!exists(shim)) continue;
      return npmShimTarget(shim, dir, exists);
    }
  }
  return null;
}

/** resolveCliFromPath on this process, remembered briefly so an engine
 *  installed while the builder runs shows up without a restart. `~/.local/bin`
 *  is looked at too: `uv tool` and the like install there, and a process
 *  started before the install does not have it on PATH yet. */
export function resolveCli(name: string): CliCommand | null {
  const hit = resolvedClis.get(name);
  if (hit && Date.now() - hit.at < RESOLVE_TTL_MS) return hit.cmd;
  const cmd = resolveCliFromPath(name, process.env.PATH ?? '', process.platform, fs.existsSync, [path.join(os.homedir(), '.local', 'bin')]);
  resolvedClis.set(name, { at: Date.now(), cmd });
  return cmd;
}

/** Test seam. */
export function resetCliCache(): void {
  resolvedClis.clear();
}

/** Run a CLI to completion and return its stdout. */
export function runCli(cmd: CliCommand, args: string[], timeoutMs: number, spawnFn: typeof spawn = spawn): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = '';
    try {
      const cp = spawnFn(cmd.command, [...cmd.args, ...args], { timeout: timeoutMs });
      cp.stdout?.on('data', (d: Buffer | string) => { out += d.toString(); });
      cp.on('error', reject);
      cp.on('close', (code) => {
        if (code === 0) resolve(out);
        else reject(new Error(`${path.basename(cmd.command)} exited with code ${code}`));
      });
    } catch (err) {
      reject(err);
    }
  });
}

/** The engines whose CLI is installed. */
export function detectLocalEngines(resolve: (name: string) => CliCommand | null = resolveCli): LocalEngine[] {
  return LOCAL_ENGINES.filter((engine) => resolve(engine) !== null);
}

// ─── Models ──────────────────────────────────────────────────────────────────

const KNOWN_PROVIDERS: EngineVendor[] = ['anthropic', 'openai', 'google', 'mistral', 'opencode'];

function vendorForProvider(provider: string): EngineVendor {
  if (provider === 'gemini') return 'google';
  return (KNOWN_PROVIDERS as string[]).includes(provider) ? (provider as EngineVendor) : 'other';
}

const ACRONYMS = new Set(['ai', 'api', 'css', 'glm', 'gpt', 'html', 'http', 'json', 'js', 'llm', 'mcp', 'oss', 'sql', 'ts', 'ui', 'vl']);

/** `zai-glm-5-4` → "Zai GLM 5.4": the model half of an OpenCode id, readable. */
export function prettifyModelId(model: string): string {
  return model
    // 5-4 → 5.4: a version, not a list.
    .replace(/(\d)-(?=\d(?:-|$))/g, '$1.')
    .split(/[-_]+/)
    .filter(Boolean)
    .map((word) => (ACRONYMS.has(word.toLowerCase()) ? word.toUpperCase() : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(' ');
}

/** `opencode models` prints one `provider/model` per line. */
export function parseOpenCodeModels(stdout: string): EngineModel[] {
  const models: EngineModel[] = [];
  const seen = new Set<string>();
  for (const raw of stdout.split(/\r?\n/)) {
    const id = raw.trim();
    const slash = id.indexOf('/');
    // A variant (`#high`) is not a model of its own.
    if (!id || /\s|#/.test(id) || slash <= 0 || slash === id.length - 1 || seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      label: prettifyModelId(id.slice(slash + 1)),
      vendor: vendorForProvider(id.slice(0, slash).toLowerCase()),
      tier: 'standard',
    });
  }
  return models;
}

/** The model the user's global OpenCode config picks by default, when it is
 *  one of the installed ones. Only the `model` key is read. */
export function openCodeConfiguredModel(home: string = os.homedir()): string | null {
  for (const file of ['opencode.json', 'opencode.jsonc']) {
    try {
      const m = fs.readFileSync(path.join(home, '.config', 'opencode', file), 'utf8').match(/"model"\s*:\s*"([^"\r\n]+)"/);
      // The root default does not retain a `#variant`.
      const model = m?.[1]?.split('#')[0].trim();
      if (model) return model;
    } catch {
      // no global config
    }
  }
  return null;
}

/** The list is re-read on demand: a provider connected after the builder
 *  started shows up on the next open of the model select. */
export async function openCodeCatalog(
  cmd: CliCommand,
  opts: { configuredModel?: string | null; spawnFn?: typeof spawn; timeoutMs?: number } = {},
): Promise<EngineCatalog> {
  const out = await runCli(cmd, ['models'], opts.timeoutMs ?? 10_000, opts.spawnFn);
  const models = parseOpenCodeModels(out);
  const configured = opts.configuredModel ?? openCodeConfiguredModel();
  const defaultModel = configured && models.some((m) => m.id === configured) ? configured : (models[0]?.id ?? '');
  return { models, defaultModel };
}

export const VIBE_CATALOG_FILE = 'model_catalog_cache.json';

export function vibeHome(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  return env.VIBE_HOME?.trim() || path.join(home, '.vibe');
}

/** Vibe's model catalog, as its CLI caches it: one record per account, each
 *  holding `{ models: [{ id, label, capabilities }] }`. `id` is the alias
 *  `--model` takes. */
export function parseVibeCatalog(json: unknown): EngineModel[] {
  if (!json || typeof json !== 'object') return [];
  const byId = new Map<string, EngineModel>();
  for (const record of Object.values(json as Record<string, unknown>)) {
    const models = (record as { payload?: { models?: unknown } } | null)?.payload?.models;
    if (!Array.isArray(models)) continue;
    for (const m of models) {
      const entry = m as { id?: unknown; label?: unknown; capabilities?: { completion_chat?: unknown } } | null;
      if (typeof entry?.id !== 'string' || !entry.id || byId.has(entry.id)) continue;
      // Not a chat model (an embedder, a transcription model).
      if (entry.capabilities?.completion_chat === false) continue;
      byId.set(entry.id, {
        id: entry.id,
        label: typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : entry.id,
        vendor: 'mistral',
        tier: 'standard',
      });
    }
  }
  return [...byId.values()];
}

/** The first row is always Vibe's own default: whatever `active_model` its
 *  config names, asked for by passing no `--model`. Before the first sign-in
 *  there is no catalog yet, and that row is the whole list. */
export function readVibeCatalog(home: string = vibeHome()): EngineCatalog {
  let models: EngineModel[] = [];
  try {
    models = parseVibeCatalog(JSON.parse(fs.readFileSync(path.join(home, VIBE_CATALOG_FILE), 'utf8')));
  } catch {
    // not signed in yet, or no catalog cached
  }
  return {
    models: [{ id: '', label: 'Vibe default', vendor: 'mistral', tier: 'standard' }, ...models],
    defaultModel: '',
  };
}

// ─── The command a turn runs ─────────────────────────────────────────────────

export interface TurnCommand {
  prompt: string;
  /** '' = the engine's own default. */
  model?: string;
  /** Resume this conversation; a new one when absent. */
  sessionId?: string;
}

/** `opencode run --format json`: one event per line (see translateOpenCodeEvent). */
export function openCodeRunArgs(turn: TurnCommand, title?: string): string[] {
  const args = ['run', '--format', 'json', '--auto'];
  if (turn.model) args.push('--model', turn.model);
  if (turn.sessionId) args.push('--session', turn.sessionId);
  if (title) args.push('--title', title);
  // The message is positional and last: it may start with a dash.
  args.push(turn.prompt);
  return args;
}

/** `vibe --output streaming`: one completed history entry per line (see
 *  translateVibeEntry), each carrying the session id. `--trust` loads the
 *  worktree's `.vibe/config.toml`, which holds the MCP server. A resumed
 *  session keeps the model it started on: Vibe takes `--model` for a new
 *  session only. */
export function vibeRunArgs(turn: TurnCommand): string[] {
  const args = ['--prompt', turn.prompt, '--output', 'streaming', '--auto-approve', '--trust'];
  if (turn.model && !turn.sessionId) args.push('--model', turn.model);
  if (turn.sessionId) args.push('--resume', turn.sessionId);
  return args;
}

// ─── The MCP server, per worktree ────────────────────────────────────────────

/** The builder's CLI entry (`packages/cli/dist/main.js`), which serves the
 *  MCP tools. */
export function resolveRevymeCliEntry(): string | null {
  const candidates: string[] = [];
  try {
    candidates.push(fileURLToPath(new URL('../packages/cli/dist/main.js', import.meta.url)));
  } catch {
    // not loaded from a file URL
  }
  candidates.push(path.resolve(process.cwd(), 'packages', 'cli', 'dist', 'main.js'));
  return candidates.find((c) => fs.existsSync(c)) ?? null;
}

export interface McpServerProcess {
  command: string[];
  environment: Record<string, string>;
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

/** `.opencode/opencode.json`, merged into whatever the worktree already has. */
export function writeOpenCodeProjectConfig(worktreeDir: string, server: McpServerProcess): string {
  const dir = path.join(worktreeDir, '.opencode');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'opencode.json');
  let config: Record<string, any> = {};
  try {
    const existing = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (existing && typeof existing === 'object') config = existing;
  } catch {
    // none yet, or JSONC the project wrote itself — replaced either way
  }
  const servers = { ...(config.mcp?.servers ?? {}), [MCP_SERVER_NAME]: { type: 'local', command: server.command, environment: server.environment } };
  config.mcp = { ...(config.mcp ?? {}), servers };
  fs.writeFileSync(file, JSON.stringify(config, null, 2), 'utf8');
  return file;
}

/** `.vibe/config.toml`: the server appended as one entry of the list, unless
 *  the file names it already. Vibe prefixes a server's tools with its name. */
export function writeVibeProjectConfig(worktreeDir: string, server: McpServerProcess): string {
  const dir = path.join(worktreeDir, '.vibe');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'config.toml');
  let existing = '';
  try {
    existing = fs.readFileSync(file, 'utf8');
  } catch {
    // none yet
  }
  const named = new RegExp(`^\\[\\[mcp_servers\\]\\][\\s\\S]*?^name\\s*=\\s*${tomlString(MCP_SERVER_NAME)}\\s*$`, 'm');
  if (named.test(existing)) return file;
  const block = [
    existing.trimEnd() ? `\n${existing.trimEnd()}\n` : '',
    '# Written by the Revyme builder: connects Vibe to the canvas for an agent turn.',
    '[[mcp_servers]]',
    `name = ${tomlString(MCP_SERVER_NAME)}`,
    'transport = "stdio"',
    `command = ${tomlString(server.command[0] ?? '')}`,
    `args = [${server.command.slice(1).map(tomlString).join(', ')}]`,
    '',
    '[mcp_servers.env]',
    ...Object.entries(server.environment).map(([key, value]) => `${key} = ${tomlString(value)}`),
    '',
  ].join('\n');
  fs.writeFileSync(file, block, 'utf8');
  return file;
}

// ─── How the prompt tells the model to call the MCP tools ────────────────────

export interface McpCallHint {
  /** The sentence that introduces the server's operations. */
  intro: string;
  /** One call, in the form the engine's model makes it. */
  example: (tool: string, args: Record<string, unknown>) => string;
  /** How a resumed turn's one-line reminder names a call. */
  mention: string;
  /** The same for the shared harness directive ("execute changes through …"). */
  directive: string;
}

/** What the Code Mode engines call an MCP tool from: the tool that runs code,
 *  and the path a server's tools sit at in it. */
const CODE_MODE_CALLERS = {
  opencode: { tool: 'execute', path: 'tools["revyme-builder"]' },
  vibe: { tool: 'run_typescript', path: 'tools.mcp_revyme_builder' },
} as const;

function codeModeHint(engine: 'opencode' | 'vibe'): McpCallHint {
  const { tool, path } = CODE_MODE_CALLERS[engine];
  return {
    intro:
      'You have direct access to 280+ operations on the "revyme-builder" Model Context Protocol (MCP) server. ' +
      `They are exposed through Code Mode: from the \`${tool}\` tool's code, call them as ${path}.<tool_name>({ ... }) ` +
      '(underscore "_" tool names, matching the server tool list). When they are listed as tools of their own instead, they are named revyme-builder_<tool_name>:',
    example: (name, args) => `${path}.${name}(${JSON.stringify(args)})`,
    mention: `${path}.<tool_name>(...) from the \`${tool}\` tool`,
    directive: `\`${path}.<tool_name>(...)\` from the \`${tool}\` tool (Code Mode)`,
  };
}

export function mcpCallHint(engine: AgentHarness): McpCallHint {
  if (engine === 'opencode' || engine === 'vibe') return codeModeHint(engine);
  return {
    intro:
      'You have direct access to 280+ operations on the "revyme-builder" Model Context Protocol (MCP) server via call_mcp_tool ' +
      '(use underscore "_" tool names in call_mcp_tool, matching the server tool list):',
    example: (tool, args) => `call_mcp_tool({ ServerName: 'revyme-builder', ToolName: '${tool}', Arguments: ${JSON.stringify(args)} })`,
    mention: 'call_mcp_tool',
    // The directive's own default wording.
    directive: '`call_mcp_tool`',
  };
}

// ─── Output → turn events ────────────────────────────────────────────────────

export type BridgeEvent =
  | { type: 'conversation_id'; conversationId: string }
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool_call'; id: string; name: string; input: Record<string, unknown>; label: string }
  | { type: 'tool_result'; id: string; ok: boolean; content: string }
  | { type: 'error'; message: string };

function toolPair(id: string, name: string, input: unknown, settled: { ok: boolean; content: string } | null): BridgeEvent[] {
  const events: BridgeEvent[] = [{ type: 'tool_call', id, name, input: input && typeof input === 'object' ? (input as Record<string, unknown>) : {}, label: name }];
  if (settled) events.push({ type: 'tool_result', id, ...settled });
  return events;
}

function outputText(output: unknown): string {
  if (typeof output === 'string') return output;
  if (output === undefined || output === null) return '';
  return JSON.stringify(output);
}

/** An MCP reply of `{ ok: false }` is a failure, whatever the transport says. */
function toolOk(ok: boolean, output: string): boolean {
  if (!ok) return false;
  try {
    const parsed = JSON.parse(output);
    return !(parsed && typeof parsed === 'object' && (parsed as { ok?: unknown }).ok === false);
  } catch {
    return true;
  }
}

const CODE_MODE_CALL = /tools\s*(?:\[\s*["'`]([\w.-]+)["'`]\s*\]|\.(\w+))\s*\.\s*([\w$]+)/;

/** What a tool call hit. A Code Mode call names the MCP tool in its code; a
 *  server tool listed directly is `revyme-builder_<tool>`. */
export function openCodeToolName(tool: string, input: unknown): string {
  const code = (input as { code?: unknown } | null)?.code;
  if (tool === 'execute' && typeof code === 'string') {
    const m = code.match(CODE_MODE_CALL);
    if (m) return `${m[1] ?? m[2]}.${m[3]}`;
  }
  if (tool.startsWith(`${MCP_SERVER_NAME}_`)) return `${MCP_SERVER_NAME}.${tool.slice(MCP_SERVER_NAME.length + 1)}`;
  return tool;
}

/** One `opencode run --format json` line. The session id rides every event;
 *  a tool arrives once, already settled. */
export function translateOpenCodeEvent(ev: unknown): BridgeEvent[] {
  if (!ev || typeof ev !== 'object') return [];
  const event = ev as { type?: unknown; sessionID?: unknown; part?: Record<string, any> };
  const part = event.part ?? {};
  const out: BridgeEvent[] = [];
  if (typeof event.sessionID === 'string' && event.sessionID) {
    out.push({ type: 'conversation_id', conversationId: event.sessionID });
  }
  switch (event.type) {
    case 'text':
      if (typeof part.text === 'string' && part.text) out.push({ type: 'text', text: part.text });
      break;
    case 'reasoning':
      if (typeof part.text === 'string' && part.text) out.push({ type: 'reasoning', text: part.text });
      break;
    case 'tool_use': {
      if (part.type !== 'tool' || typeof part.tool !== 'string') break;
      const state = part.state ?? {};
      const settled = state.status === 'pending' ? null : { ok: toolOk(state.status !== 'error' && !state.error, outputText(state.output)), content: outputText(state.output) };
      out.push(...toolPair(String(part.id ?? part.partID ?? ''), openCodeToolName(part.tool, state.input), state.input, settled));
      break;
    }
    case 'error': {
      const err = part.error;
      out.push({
        type: 'error',
        message: typeof err?.message === 'string' ? err.message
          : typeof err?.data?.message === 'string' ? err.data.message
            : typeof part.message === 'string' ? part.message
              : typeof err === 'string' ? err : 'OpenCode reported an error.',
      });
      break;
    }
    default:
      // step_start / step_finish: nothing the transcript shows.
      break;
  }
  return out;
}

/** One completed history entry from `vibe --output streaming`. */
export function translateVibeEntry(entry: unknown): BridgeEvent[] {
  if (!entry || typeof entry !== 'object') return [];
  const e = entry as Record<string, any>;
  // A draft a hook sent back is not the answer.
  if (e.outcome?.type === 'discarded') return [];
  // The session every entry belongs to: what the next turn resumes.
  const out: BridgeEvent[] = typeof e.sessionId === 'string' && e.sessionId
    ? [{ type: 'conversation_id', conversationId: e.sessionId }]
    : [];
  const events = vibeEntryEvents(e);
  return out.concat(events);
}

function vibeEntryEvents(e: Record<string, any>): BridgeEvent[] {
  switch (e.type) {
    case 'message': {
      // The user's entry is the prompt echoed back.
      if (e.role !== 'assistant') return [];
      const text = (Array.isArray(e.content) ? e.content : [])
        .filter((c: { type?: string; text?: unknown }) => c?.type === 'text' && typeof c.text === 'string')
        .map((c: { text: string }) => c.text)
        .join('\n');
      return text.trim() ? [{ type: 'text', text }] : [];
    }
    case 'reasoning':
      return typeof e.text === 'string' && e.text.trim() ? [{ type: 'reasoning', text: e.text }] : [];
    case 'effect': {
      const detail = e.detail ?? {};
      const state = e.state ?? {};
      // `mcp_revyme_builder.meta_index`: the server's prefix, underscores for its dash.
      const rawName = typeof detail.toolName === 'string' && detail.toolName ? detail.toolName : 'tool';
      const name = rawName.replace(/^mcp_revyme_builder\./, `${MCP_SERVER_NAME}.`);
      const id = String(e.toolCallId ?? e.id ?? rawName);
      const content = state.outputText || outputText(state.output);
      return toolPair(id, name, detail.input, { ok: state.status === 'completed' && !state.error, content });
    }
    case 'notice':
      return e.level === 'error' && typeof e.message === 'string' ? [{ type: 'reasoning', text: `[vibe] ${e.message}\n` }] : [];
    default:
      return [];
  }
}

/** The agy CLI's `stream-json`: an event wrapper around a step update. */
export function translateAgyEvent(ev: unknown): BridgeEvent[] {
  if (!ev || typeof ev !== 'object') return [];
  const event = ev as { conversation_id?: unknown; result?: { conversation_id?: unknown }; step_update?: Record<string, any> };
  const out: BridgeEvent[] = [];
  const convId = event.conversation_id ?? event.result?.conversation_id;
  if (typeof convId === 'string' && convId) out.push({ type: 'conversation_id', conversationId: convId });
  const su = event.step_update;
  if (!su) return out;
  if (su.step_type === 'agent_response' && su.text_delta) {
    out.push({ type: 'text', text: su.text_delta });
  } else if (su.step_type === 'thought' || su.step_type === 'reasoning' || su.thinking_delta) {
    out.push({ type: 'reasoning', text: su.thinking_delta || su.text_delta || su.content || '' });
  } else if (su.step_type === 'tool') {
    const id = String(su.step_index ?? Date.now());
    const rawTool = su.tool_name || su.tool_info?.name || 'tool';
    let name = rawTool;
    let input: unknown = su.tool_info?.parameters ?? {};
    if (rawTool === 'call_mcp_tool' && su.tool_info?.parameters?.ToolName) {
      name = String(su.tool_info.parameters.ToolName).replace(/^"|"$/g, '');
      const rawArgs = su.tool_info.parameters.Arguments;
      if (typeof rawArgs === 'string') {
        try {
          input = JSON.parse(rawArgs);
        } catch {
          input = {};
        }
      } else {
        input = rawArgs || {};
      }
    }
    if (su.state === 'ACTIVE') {
      out.push({ type: 'tool_call', id, name, input: input && typeof input === 'object' ? (input as Record<string, unknown>) : {}, label: name });
    } else if (su.state === 'DONE' || su.state === 'ERROR') {
      const rawOutput = su.tool_info?.output;
      const content = typeof rawOutput === 'string' ? rawOutput : JSON.stringify(rawOutput || su.error || '');
      out.push({ type: 'tool_result', id, ok: toolOk(su.state !== 'ERROR' && !su.error, content), content });
    }
  }
  return out;
}

export function translateAgentOutput(engine: AgentHarness, line: unknown): BridgeEvent[] {
  if (engine === 'opencode') return translateOpenCodeEvent(line);
  if (engine === 'vibe') return translateVibeEntry(line);
  return translateAgyEvent(line);
}
