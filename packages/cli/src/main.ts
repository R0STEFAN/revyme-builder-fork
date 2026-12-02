// packages/cli/src/main.ts
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { defaultRegistry } from '@revyme/automation-core';
import type { Scope } from '@revyme/automation-core';
import { loadConfig, initProjectConfig, findProjectRoot } from './config';
import { AutomationClient } from './client';
import {
  startStdioServer,
  createMcpServer,
  resolveBridgeUrl,
  resolveCallScope,
  createBridgeScreenshotService,
  createBridgeAuditSnapshotService,
  createBridgeViewportSummaryService,
  sanitizeWrapperArgs,
} from './mcp';

export * from './config';
export * from './client';
export * from './mcp';

function parseCliTokens(args: string[]): { flags: Record<string, any>; positionals: string[] } {
  const flags: Record<string, any> = {};
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === '-') {
      flags.stdin = true;
      positionals.push(token);
    } else if (token.startsWith('--')) {
      const raw = token.slice(2);
      if (raw.includes('=')) {
        const [k, ...v] = raw.split('=');
        flags[k] = v.join('=');
      } else {
        const next = args[i + 1];
        if (raw === 'dry-run' || raw === 'stdin' || raw === 'headless') {
          flags[raw] = true;
        } else if (next !== undefined && (!next.startsWith('-') || next === '-')) {
          flags[raw] = next;
          i++;
        } else {
          flags[raw] = true;
        }
      }
    } else if (token.startsWith('-') && token.length > 1) {
      const raw = token.slice(1);
      const next = args[i + 1];
      if (next !== undefined && (!next.startsWith('-') || next === '-')) {
        flags[raw] = next;
        i++;
      } else {
        flags[raw] = true;
      }
    } else {
      positionals.push(token);
    }
  }

  return { flags, positionals };
}

function kebabToCamel(str: string): string {
  return str.replace(/-([a-z0-9])/g, (_, g) => g.toUpperCase());
}

function coerceInputToSchema(input: Record<string, unknown>, schema: z.ZodType): Record<string, unknown> {
  let properties: Record<string, any>;
  try {
    const jsonSchema = z.toJSONSchema(schema) as { properties?: Record<string, any> };
    properties = jsonSchema.properties ?? {};
  } catch {
    return input;
  }

  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    const camel = kebabToCamel(key);
    const resolvedKey = properties[camel] ? camel : (properties[key] ? key : camel);
    normalized[resolvedKey] = value;
  }

  return Object.fromEntries(Object.entries(normalized).map(([key, value]) => {
    if (typeof value !== 'string') return [key, value];
    const property = properties[key];
    const types = new Set<string>([
      ...(typeof property?.type === 'string' ? [property.type] : Array.isArray(property?.type) ? property.type : []),
      ...(property?.anyOf ?? []).map((option: any) => option?.type).filter((type: unknown): type is string => typeof type === 'string'),
      ...(property?.oneOf ?? []).map((option: any) => option?.type).filter((type: unknown): type is string => typeof type === 'string'),
    ]);

    if (types.has('boolean')) {
      if (value === 'true') return [key, true];
      if (value === 'false') return [key, false];
    }
    if (types.has('number') || types.has('integer')) {
      const number = Number(value);
      if (value.trim() !== '' && Number.isFinite(number)) return [key, number];
    }
    if (types.has('object') || types.has('array')) {
      try {
        const parsed = JSON.parse(value);
        if (types.has(Array.isArray(parsed) ? 'array' : 'object')) return [key, parsed];
      } catch {
        // Keep ordinary string values intact; schema validation will explain the mismatch.
      }
    }
    return [key, value];
  }));
}

export interface CliOptions {
  argv?: string[];
  stdout?: (msg: string) => void;
  stderr?: (msg: string) => void;
  stdinData?: string;
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', (err) => reject(err));
  });
}

export async function runCli(options: CliOptions = {}): Promise<number> {
  const argv = options.argv || process.argv.slice(2);
  const printOut = options.stdout || ((msg: string) => console.log(msg));
  const printErr = options.stderr || ((msg: string) => console.error(msg));

  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    printOut(`
Revyme Headless CLI & MCP v2

USAGE:
  revyme <command|tool> [options]

COMMANDS:
  doctor                     Verify environment, paths, config, and API status
  init <projectId>           Link current directory to a Revyme project
  mcp                        Start the Model Context Protocol (MCP) stdio server
  <toolName> [args]          Execute any automation tool directly

OPTIONS:
  --project-id <id>          Target project ID override
  --branch-id <branch>       Target branch ID override (default: main)
  --api <url>                Revyme server API URL (default: http://localhost:3000)
  --input-file <file>        Read JSON input from specified file path
  --stdin, -                 Read JSON input from standard input
  --dry-run                  Generate and validate plan without committing
  --format <json|text>       Output format (default: json)
  -v, --version              Print CLI version
  -h, --help                 Print this help guide

EXAMPLES:
  revyme doctor
  revyme init my-portfolio
  revyme meta.index --category meta
  revyme meta.tools --name pages.create
  revyme pages.create --input-file ./page.json --dry-run
  revyme mcp
`);
    return 0;
  }

  if (argv[0] === '--version' || argv[0] === '-v' || argv[0] === 'version') {
    printOut(JSON.stringify({ name: '@revyme/cli', version: '2.0.0' }, null, 2));
    return 0;
  }

  const firstArg = argv[0];

  // 1. doctor command
  if (firstArg === 'doctor') {
    const projectDir = findProjectRoot();
    const config = loadConfig(projectDir);
    const hasUnicode = /[^\u0000-\u007F]/.test(projectDir);
    const hasSpaces = /\s/.test(projectDir);

    const client = new AutomationClient({ apiUrl: config.apiUrl });
    let apiStatus: { ok: boolean; status?: any; error?: string } = { ok: false };

    if (config.projectId) {
      const res = await client.getStatus({ projectId: config.projectId, branchId: config.branchId });
      apiStatus = {
        ok: res.ok,
        status: res.data,
        error: res.error?.message,
      };
    }

    const report = {
      nodeVersion: process.version,
      projectDir,
      pathChecks: {
        hasUnicode,
        hasSpaces,
        valid: true,
      },
      config: {
        projectId: config.projectId || null,
        branchId: config.branchId,
        apiUrl: config.apiUrl,
        linked: Boolean(config.projectId),
      },
      registry: {
        registeredToolsCount: defaultRegistry.list().length,
      },
      api: apiStatus,
      doctorOk: true,
    };

    printOut(JSON.stringify(report, null, 2));
    return 0;
  }

  // 2. init command
  if (firstArg === 'init') {
    const projectId = argv[1];
    if (!projectId || projectId.startsWith('-')) {
      printErr(JSON.stringify({ ok: false, error: 'Usage: revyme init <projectId> [--branch <branch>] [--api <url>]' }, null, 2));
      return 1;
    }
    const { flags } = parseCliTokens(argv.slice(2));
    const currentConfig = loadConfig();
    const branchId = flags.branch || flags['branch-id'] || 'main';
    const apiUrl = flags.api || flags.apiUrl || currentConfig.apiUrl || 'http://localhost:3333';
    const config = initProjectConfig(process.cwd(), projectId, branchId, apiUrl);
    printOut(JSON.stringify({ ok: true, message: `Project ${projectId} linked successfully`, config }, null, 2));
    return 0;
  }

  // 3. mcp command
  if (firstArg === 'mcp') {
    const config = loadConfig();
    const client = new AutomationClient({ apiUrl: config.apiUrl });
    await startStdioServer({ client, config, cwd: process.cwd(), dynamicConfig: true });
    return 0;
  }

  // 4. Tool execution
  const toolName = firstArg;
  const toolArgs = argv.slice(1);

  const { flags, positionals } = parseCliTokens(toolArgs);

  const config = loadConfig(undefined, {
    projectId: flags.projectId || flags['project-id'],
    branchId: flags.branchId || flags['branch-id'],
    apiUrl: flags.api || flags.apiUrl,
  });

  // Collect input data
  let inputData: Record<string, unknown> = {};

  if (flags['input-file'] === '-' || flags.stdin || toolArgs.includes('-')) {
    let stdinStr = options.stdinData;
    if (stdinStr === undefined) {
      stdinStr = await readStdin();
    }
    try {
      inputData = stdinStr.trim() ? JSON.parse(stdinStr) : {};
    } catch (err: any) {
      printErr(
        JSON.stringify(
          {
            ok: false,
            error: {
              code: 'INVALID_JSON_INPUT',
              message: `Failed to parse stdin JSON: ${err.message}`,
              issues: [{ code: 'JSON_SYNTAX_ERROR', path: ['stdin'], message: err.message }],
            },
            meta: { commitStatus: 'not_committed', revision: 0 },
          },
          null,
          2
        )
      );
      return 1;
    }
  } else if (flags['input-file'] || flags.inputFile) {
    const inputFileVal = flags['input-file'] ?? flags.inputFile;
    if (typeof inputFileVal !== 'string') {
      printErr(
        JSON.stringify(
          {
            ok: false,
            error: {
              code: 'INVALID_CLI_FLAG',
              message: 'Flag --input-file requires a file path or "-" for stdin',
              issues: [{ code: 'INVALID_ARGUMENT', path: ['input-file'], message: 'Missing file path for --input-file' }],
            },
            meta: { commitStatus: 'not_committed', revision: 0 },
          },
          null,
          2
        )
      );
      return 1;
    }
    const filePath = path.resolve(process.cwd(), inputFileVal);
    if (!fs.existsSync(filePath)) {
      printErr(
        JSON.stringify(
          {
            ok: false,
            error: {
              code: 'INPUT_FILE_NOT_FOUND',
              message: `Input file not found at: ${filePath}`,
              issues: [{ code: 'FILE_NOT_FOUND', path: ['input-file'], message: `File not found: ${filePath}` }],
            },
            meta: { commitStatus: 'not_committed', revision: 0 },
          },
          null,
          2
        )
      );
      return 1;
    }
    try {
      inputData = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (err: any) {
      printErr(
        JSON.stringify(
          {
            ok: false,
            error: {
              code: 'INVALID_JSON_INPUT',
              message: `Failed to parse input file JSON: ${err.message}`,
              issues: [{ code: 'JSON_SYNTAX_ERROR', path: ['input-file'], message: err.message }],
            },
            meta: { commitStatus: 'not_committed', revision: 0 },
          },
          null,
          2
        )
      );
      return 1;
    }
  } else if (positionals.length > 0 && positionals[0].trim().startsWith('{')) {
    try {
      inputData = JSON.parse(positionals[0].trim());
    } catch (err: any) {
      printErr(
        JSON.stringify(
          {
            ok: false,
            error: {
              code: 'INVALID_JSON_INPUT',
              message: `Failed to parse positional JSON: ${err.message}`,
              issues: [{ code: 'JSON_SYNTAX_ERROR', path: ['positional'], message: err.message }],
            },
            meta: { commitStatus: 'not_committed', revision: 0 },
          },
          null,
          2
        )
      );
      return 1;
    }
  }

  // Gather key-value arguments from flags
  const reservedFlags = new Set([
    'project-id', 'projectId',
    'branch-id', 'branchId',
    'api', 'apiUrl',
    'input-file', 'inputFile',
    'stdin',
    'dry-run', 'dryRun',
    'format',
  ]);
  for (const [key, val] of Object.entries(flags)) {
    if (!reservedFlags.has(key)) {
      if (inputData[key] === undefined) inputData[key] = val;
      const camel = kebabToCamel(key);
      if (camel !== key && inputData[camel] === undefined) {
        inputData[camel] = val;
      }
    }
  }

  const op = defaultRegistry.get(toolName);
  if (!op) {
    const suggestions = defaultRegistry.findNearMatches(toolName);
    printErr(
      JSON.stringify(
        {
          ok: false,
          error: {
            code: 'UNKNOWN_OPERATION',
            message: `Operation "${toolName}" is not registered. Did you mean: ${suggestions.join(', ')}?`,
            issues: [{ code: 'UNKNOWN_OPERATION', path: [], message: `Unknown operation "${toolName}"` }],
          },
          meta: { commitStatus: 'not_committed', revision: 0 },
        },
        null,
        2
      )
    );
    return 1;
  }

  inputData = coerceInputToSchema(inputData, op.inputSchema);

  let scope: Scope;
  try {
    scope = resolveCallScope(inputData, op, process.cwd(), config);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.startsWith('MISSING_PROJECT_ID')) {
      printErr(
        JSON.stringify(
          {
            ok: false,
            error: {
              code: 'MISSING_PROJECT_ID',
              message: `projectId is required to execute "${toolName}". Provide it via --project-id, in .revymelocal/automation.json, or via REVYME_PROJECT_ID.`,
              issues: [{ code: 'MISSING_PROJECT_ID', path: ['project-id'], message: 'Missing project ID' }],
            },
            meta: { commitStatus: 'not_committed', revision: 0 },
          },
          null,
          2
        )
      );
      return 1;
    }
    throw err;
  }

  const headless = Boolean(flags.headless || inputData.headless);
  const sanitizedInput = sanitizeWrapperArgs(inputData, op.inputSchema);
  const bridgeUrl = resolveBridgeUrl();
  const screenshotService = createBridgeScreenshotService(bridgeUrl, { headless });
  const auditSnapshotService = createBridgeAuditSnapshotService(bridgeUrl);
  const viewportSummaryService = createBridgeViewportSummaryService(bridgeUrl);
  const client = new AutomationClient({ apiUrl: config.apiUrl });
  const result = await client.execute(scope, toolName, sanitizedInput, {
    dryRun: Boolean(flags['dry-run']),
    context: {
      adapters: {
        screenshotService,
        auditSnapshotService,
        viewportSummaryService,
      },
    },
  });

  if (result.ok) {
    printOut(JSON.stringify(result, null, 2));
    return 0;
  } else {
    printErr(JSON.stringify(result, null, 2));
    return 1;
  }
}

// Auto-run if executed directly as entrypoint
const cliGlobal = globalThis as { __REVYME_CLI_RAN__?: boolean };
if (
  !cliGlobal.__REVYME_CLI_RAN__ &&
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  cliGlobal.__REVYME_CLI_RAN__ = true;
  runCli().then((code) => {
    if (code !== 0) process.exit(code);
  });
}
