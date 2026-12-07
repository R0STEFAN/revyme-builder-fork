// The local CLI engines: where their binary is, where their models come from,
// and how their output reads as the bridge's turn events.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import {
  detectLocalEngines,
  mcpCallHint,
  openCodeCatalog,
  openCodeRunArgs,
  openCodeToolName,
  parseOpenCodeModels,
  parseVibeCatalog,
  prettifyModelId,
  readVibeCatalog,
  resolveCliFromPath,
  resetCliCache,
  translateAgentOutput,
  translateOpenCodeEvent,
  translateVibeEntry,
  vibeRunArgs,
  writeOpenCodeProjectConfig,
  writeVibeProjectConfig,
} from './agent-engines';

beforeEach(() => { resetCliCache(); });
afterEach(() => { vi.restoreAllMocks(); });

describe('finding the CLI', () => {
  it('finds a bare executable on PATH, first directory first', () => {
    const first = path.join('/usr/local/bin', 'opencode');
    const second = path.join('/usr/bin', 'opencode');
    expect(resolveCliFromPath('opencode', '/usr/local/bin:/usr/bin', 'linux', (p) => p === first || p === second))
      .toEqual({ command: first, args: [] });
    expect(resolveCliFromPath('opencode', '/usr/bin', 'linux', (p) => p === second))
      .toEqual({ command: second, args: [] });
  });

  it('is not installed: null, whatever else the directories hold', () => {
    const other = path.join('/usr/bin', 'other');
    expect(resolveCliFromPath('vibe', '/usr/bin:/usr/local/bin', 'linux', (p) => p === other)).toBeNull();
  });

  it('Windows: an .exe is taken as is', () => {
    const dir = 'C:\\tools\\bin';
    const have = new Set([path.join(dir, 'vibe.exe')]);
    expect(resolveCliFromPath('vibe', `"${dir}";C:\\Windows`, 'win32', (p) => have.has(p)))
      .toEqual({ command: path.join(dir, 'vibe.exe'), args: [] });
  });

  it('Windows: an npm shim is followed to what it runs — its executable directly, its script under node', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'revyme-npm-'));
    try {
      const exe = path.join(dir, 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe');
      const script = path.join(dir, 'node_modules', 'flint', 'bin', 'cli.js');
      for (const file of [exe, script]) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, '');
      }
      fs.writeFileSync(path.join(dir, 'opencode.cmd'), '@ECHO off\r\n"%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.exe"   %*\r\n');
      fs.writeFileSync(path.join(dir, 'flint.cmd'), '@ECHO off\r\n"%~dp0%\\node_modules\\flint\\bin\\cli.js" %*\r\n');
      expect(resolveCliFromPath('opencode', dir, 'win32')).toEqual({ command: exe, args: [] });
      expect(resolveCliFromPath('flint', dir, 'win32')).toEqual({ command: process.execPath, args: [script] });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Windows: a shim that names nothing runnable is not an engine', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'revyme-npm-'));
    try {
      fs.writeFileSync(path.join(dir, 'opencode.cmd'), '@ECHO off\r\necho broken\r\n');
      expect(resolveCliFromPath('opencode', dir, 'win32')).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a directory outside PATH (where uv installs) is looked at too', () => {
    const localBin = path.join('home', '.local', 'bin');
    const have = new Set([path.join(localBin, 'vibe.exe')]);
    expect(resolveCliFromPath('vibe', 'C:\\Windows', 'win32', (p) => have.has(p), [localBin]))
      .toEqual({ command: path.join(localBin, 'vibe.exe'), args: [] });
  });

  it('an engine is offered exactly when its CLI is there', () => {
    expect(detectLocalEngines((name) => (name === 'opencode' ? { command: 'opencode', args: [] } : null))).toEqual(['opencode']);
  });
});

describe('OpenCode models', () => {
  it('one provider/model per line, labelled readably and filed under its provider', () => {
    const models = parseOpenCodeModels([
      'mistral/zai-glm-5-4',
      'mistral/mistral-large-latest',
      'opencode/tinsel-alpha-free',
      'anthropic/claude-sonnet-5',
      'weird/thing',
      'mistral/zai-glm-5-4', // listed twice
      '',
      'Fetching available models…',
      'novendor',
    ].join('\r\n'));
    expect(models.map((m) => m.id)).toEqual([
      'mistral/zai-glm-5-4', 'mistral/mistral-large-latest', 'opencode/tinsel-alpha-free', 'anthropic/claude-sonnet-5', 'weird/thing',
    ]);
    expect(models[0]).toMatchObject({ label: 'Zai GLM 5.4', vendor: 'mistral' });
    expect(models[1]).toMatchObject({ label: 'Mistral Large Latest', vendor: 'mistral' });
    expect(models[2]).toMatchObject({ vendor: 'opencode' });
    expect(models[3]).toMatchObject({ vendor: 'anthropic' });
    expect(models[4]).toMatchObject({ vendor: 'other' });
  });

  it('a version reads as one: 5-4 is 5.4, 14b is not', () => {
    expect(prettifyModelId('claude-sonnet-4-6')).toBe('Claude Sonnet 4.6');
    expect(prettifyModelId('deepseek-v4-1-flash-1017')).toBe('Deepseek V4.1 Flash 1017');
    expect(prettifyModelId('ministral-14b-2512')).toBe('Ministral 14b 2512');
    expect(prettifyModelId('gpt-oss-120b-medium')).toBe('GPT OSS 120b Medium');
  });

  it('the default is the configured model when it is installed, else the first one', async () => {
    const spawnFn = ((_cmd: string, _args: string[]) => {
      const cp = new EventEmitter() as any;
      cp.stdout = new EventEmitter();
      queueMicrotask(() => { cp.stdout.emit('data', Buffer.from('mistral/a\nopencode/b\n')); cp.emit('close', 0); });
      return cp;
    }) as never;
    const cmd = { command: 'opencode', args: [] };
    expect(await openCodeCatalog(cmd, { configuredModel: 'opencode/b', spawnFn })).toEqual({ models: expect.any(Array), defaultModel: 'opencode/b' });
    expect((await openCodeCatalog(cmd, { configuredModel: 'gone/x', spawnFn })).defaultModel).toBe('mistral/a');
  });
});

describe('Vibe models', () => {
  it('reads the catalog the CLI cached: an alias per model, each account once', () => {
    const models = parseVibeCatalog({
      'oidc:v1:abc': { stored_at_timestamp: 1, payload: { models: [
        { id: 'mistral-large-4-0', label: 'Mistral Large 4', aliases: ['mistral-large-4'], capabilities: { completion_chat: true } },
        { id: 'mistral-embed', label: 'Mistral Embed', capabilities: { completion_chat: false } },
        { label: 'no id' },
      ] } },
      'key-two': { payload: { models: [{ id: 'mistral-large-4-0', label: 'Mistral Large 4' }, { id: 'zai-glm-5-3' }] } },
      broken: { payload: 'not a catalog' },
    });
    expect(models).toEqual([
      { id: 'mistral-large-4-0', label: 'Mistral Large 4', vendor: 'mistral', tier: 'standard' },
      { id: 'zai-glm-5-3', label: 'zai-glm-5-3', vendor: 'mistral', tier: 'standard' },
    ]);
  });

  it("the default row comes first and asks for no model; it is the whole list before there is a catalog", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'revyme-vibe-home-'));
    try {
      expect(readVibeCatalog(home)).toEqual({ models: [{ id: '', label: 'Vibe default', vendor: 'mistral', tier: 'standard' }], defaultModel: '' });
      fs.writeFileSync(path.join(home, 'model_catalog_cache.json'), JSON.stringify({ k: { payload: { models: [{ id: 'mistral-large-4-0', label: 'Mistral Large 4' }] } } }));
      const catalog = readVibeCatalog(home);
      expect(catalog.models.map((m) => m.id)).toEqual(['', 'mistral-large-4-0']);
      expect(catalog.defaultModel).toBe('');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('the command a turn runs', () => {
  it('OpenCode: JSON events, auto-approved, the model and session when asked for, the message last', () => {
    expect(openCodeRunArgs({ prompt: 'Make the hero blue', model: 'mistral/zai-glm-5-4', sessionId: 'ses_1' }, 'Revyme · main'))
      .toEqual(['run', '--format', 'json', '--auto', '--model', 'mistral/zai-glm-5-4', '--session', 'ses_1', '--title', 'Revyme · main', 'Make the hero blue']);
    expect(openCodeRunArgs({ prompt: '--not a flag' })).toEqual(['run', '--format', 'json', '--auto', '--not a flag']);
  });

  it('Vibe: streaming entries, auto-approved, the worktree trusted; the model for a new session only — a resumed one keeps its own', () => {
    expect(vibeRunArgs({ prompt: 'Make the hero blue', model: 'mistral-large-4-0', sessionId: 's-1' }))
      .toEqual(['--prompt', 'Make the hero blue', '--output', 'streaming', '--auto-approve', '--trust', '--resume', 's-1']);
    expect(vibeRunArgs({ prompt: 'Make the hero blue', model: 'mistral-large-4-0' }))
      .toEqual(['--prompt', 'Make the hero blue', '--output', 'streaming', '--auto-approve', '--trust', '--model', 'mistral-large-4-0']);
    expect(vibeRunArgs({ prompt: 'Hi' })).not.toContain('--model');
  });
});

describe('the MCP server, per worktree', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'revyme-engine-worktree-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('OpenCode: .opencode/opencode.json names the server, its command and the project it edits — merged, not replacing', () => {
    fs.mkdirSync(path.join(dir, '.opencode'));
    fs.writeFileSync(path.join(dir, '.opencode', 'opencode.json'), JSON.stringify({ model: 'mistral/x', mcp: { servers: { other: { type: 'remote', url: 'https://x' } } } }));
    const file = writeOpenCodeProjectConfig(dir, { command: ['node', '/cli/main.js', 'mcp'], environment: { REVYME_PROJECT_ID: 'p1', REVYME_BRANCH_ID: 'main' } });
    const config = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(config.model).toBe('mistral/x');
    expect(config.mcp.servers.other).toBeTruthy();
    expect(config.mcp.servers['revyme-builder']).toEqual({
      type: 'local', command: ['node', '/cli/main.js', 'mcp'], environment: { REVYME_PROJECT_ID: 'p1', REVYME_BRANCH_ID: 'main' },
    });
  });

  it('Vibe: .vibe/config.toml holds the server as one entry of the list, added once', () => {
    const server = { command: ['node', 'C:\\cli main\\m.js', 'mcp'], environment: { REVYME_PROJECT_ID: 'p1', REVYME_BRANCH_ID: 'feat/x' } };
    const file = writeVibeProjectConfig(dir, server);
    const toml = fs.readFileSync(file, 'utf8');
    expect(toml).toContain('[[mcp_servers]]');
    expect(toml).toContain('name = "revyme-builder"');
    expect(toml).toContain('transport = "stdio"');
    expect(toml).toContain('args = ["C:\\\\cli main\\\\m.js", "mcp"]');
    expect(toml).toContain('REVYME_BRANCH_ID = "feat/x"');
    writeVibeProjectConfig(dir, server);
    expect(fs.readFileSync(file, 'utf8').match(/\[\[mcp_servers\]\]/g)).toHaveLength(1);
  });
});

describe('how the prompt says to call the MCP tools', () => {
  it('each engine in the form its model makes the call', () => {
    expect(mcpCallHint('agy').example('styles_set', { nodeId: 'a' })).toBe("call_mcp_tool({ ServerName: 'revyme-builder', ToolName: 'styles_set', Arguments: {\"nodeId\":\"a\"} })");
    expect(mcpCallHint('opencode').example('styles_set', { nodeId: 'a' })).toBe('tools["revyme-builder"].styles_set({"nodeId":"a"})');
    expect(mcpCallHint('vibe').example('styles_set', { nodeId: 'a' })).toBe('tools.mcp_revyme_builder.styles_set({"nodeId":"a"})');
    expect(mcpCallHint('vibe').intro).toContain('run_typescript');
  });
});

describe('OpenCode output', () => {
  const base = { timestamp: 1, sessionID: 'ses_1' };

  it('text and reasoning, each line under its session', () => {
    expect(translateOpenCodeEvent({ ...base, type: 'text', part: { type: 'text', text: 'Done.' } }))
      .toEqual([{ type: 'conversation_id', conversationId: 'ses_1' }, { type: 'text', text: 'Done.' }]);
    expect(translateOpenCodeEvent({ ...base, type: 'reasoning', part: { type: 'reasoning', text: 'Thinking' } })[1])
      .toEqual({ type: 'reasoning', text: 'Thinking' });
  });

  it('a tool arrives as its call and its result; a Code Mode call names the MCP tool it ran', () => {
    const events = translateOpenCodeEvent({
      ...base, type: 'tool_use',
      part: {
        type: 'tool', id: 'call_1', tool: 'execute',
        state: { status: 'completed', input: { code: 'return await tools["revyme-builder"].meta_index({page: 1});' }, output: '{"ok":true,"data":{}}' },
      },
    });
    expect(events[0]).toEqual({ type: 'conversation_id', conversationId: 'ses_1' });
    expect(events[1]).toMatchObject({ type: 'tool_call', id: 'call_1', name: 'revyme-builder.meta_index', input: { code: expect.any(String) } });
    expect(events[2]).toEqual({ type: 'tool_result', id: 'call_1', ok: true, content: '{"ok":true,"data":{}}' });
  });

  it('a failed call, and a call the server answered { ok: false }', () => {
    expect(translateOpenCodeEvent({ ...base, type: 'tool_use', part: { type: 'tool', id: 'c', tool: 'shell', state: { status: 'error', error: { message: 'boom' }, input: { command: 'ls' } } } })[2])
      .toMatchObject({ type: 'tool_result', ok: false, content: '' });
    expect(translateOpenCodeEvent({ ...base, type: 'tool_use', part: { type: 'tool', id: 'c', tool: 'shell', state: { status: 'completed', input: {}, output: '{"ok":false,"error":"nope"}' } } })[2])
      .toMatchObject({ type: 'tool_result', ok: false });
  });

  it('a call still running has no result yet; the other steps show nothing', () => {
    const pending = translateOpenCodeEvent({ ...base, type: 'tool_use', part: { type: 'tool', id: 'c', tool: 'read', state: { status: 'pending', input: {} } } });
    expect(pending.map((e) => e.type)).toEqual(['conversation_id', 'tool_call']);
    expect(translateOpenCodeEvent({ ...base, type: 'step_finish', part: { type: 'step-finish', reason: 'stop' } }).map((e) => e.type)).toEqual(['conversation_id']);
  });

  it('an error event carries its message', () => {
    expect(translateOpenCodeEvent({ ...base, type: 'error', part: { type: 'error', error: { message: 'Provider is out of credits.' } } })[1])
      .toEqual({ type: 'error', message: 'Provider is out of credits.' });
  });

  it('what a call hit: Code Mode, a server tool listed directly, a built-in', () => {
    expect(openCodeToolName('execute', { code: 'tools.revyme_builder.styles_set({nodeId:"a"})' })).toBe('revyme_builder.styles_set');
    expect(openCodeToolName('revyme-builder_text_set', {})).toBe('revyme-builder.text_set');
    expect(openCodeToolName('execute', { code: '1 + 1' })).toBe('execute');
    expect(openCodeToolName('edit', {})).toBe('edit');
  });
});

describe('Vibe output', () => {
  const entry = { sessionId: 's-1', turnId: 't-1', generationStatus: 'completed', outcome: { type: 'committed' } };

  it('the assistant message, not the prompt echoed back as the user entry', () => {
    expect(translateVibeEntry({ ...entry, type: 'message', role: 'user', content: [{ type: 'text', text: 'Make it blue' }] }))
      .toEqual([{ type: 'conversation_id', conversationId: 's-1' }]);
    expect(translateVibeEntry({ ...entry, type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Done.' }] }))
      .toEqual([{ type: 'conversation_id', conversationId: 's-1' }, { type: 'text', text: 'Done.' }]);
    // A draft a hook sent back.
    expect(translateVibeEntry({ ...entry, outcome: { type: 'discarded' }, type: 'message', role: 'assistant', content: [{ type: 'text', text: 'nope' }] })).toEqual([]);
  });

  it('reasoning', () => {
    expect(translateVibeEntry({ ...entry, type: 'reasoning', text: 'Let me look.' })[1]).toEqual({ type: 'reasoning', text: 'Let me look.' });
  });

  it('a tool call and how it settled — the server prefix read as the server name', () => {
    const ok = translateVibeEntry({
      ...entry, id: 'effect-1', type: 'effect',
      detail: { toolName: 'mcp_revyme_builder.meta_index', kind: 'tool', input: { page: 1 } },
      state: { status: 'completed', outputText: '{"ok":true}' },
    });
    expect(ok[1]).toEqual({ type: 'tool_call', id: 'effect-1', name: 'revyme-builder.meta_index', input: { page: 1 }, label: 'revyme-builder.meta_index' });
    expect(ok[2]).toEqual({ type: 'tool_result', id: 'effect-1', ok: true, content: '{"ok":true}' });

    const failed = translateVibeEntry({
      ...entry, id: 'effect-2', type: 'effect', detail: { toolName: 'bash', input: { command: 'ls' } },
      state: { status: 'failed', error: { message: 'denied' } },
    });
    expect(failed[1]).toMatchObject({ type: 'tool_call', name: 'bash' });
    expect(failed[2]).toMatchObject({ type: 'tool_result', ok: false });
  });

  it('the engine picks the translator', () => {
    expect(translateAgentOutput('opencode', { type: 'text', sessionID: 'o', part: { text: 'a' } })[1]).toEqual({ type: 'text', text: 'a' });
    expect(translateAgentOutput('vibe', { ...entry, type: 'reasoning', text: 'r' })[1]).toEqual({ type: 'reasoning', text: 'r' });
    expect(translateAgentOutput('agy', { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'a' } })).toEqual([{ type: 'text', text: 'a' }]);
  });
});
