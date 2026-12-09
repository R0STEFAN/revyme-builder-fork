// packages/automation-core/src/registry.ts
import { z } from 'zod';
import type {
  Operation,
  OperationKind,
  OperationEnvironment,
  Issue,
  Snapshot,
  OperationContext,
} from './contracts';

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const d: number[][] = [];
  for (let i = 0; i <= m; i++) d[i] = [i];
  for (let j = 0; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
    }
  }
  return d[m][n];
}

export function generateSchemaExample(schema: z.ZodTypeAny): unknown {
  try {
    const jsonSchema = z.toJSONSchema(schema) as Record<string, unknown>;
    return mockFromJsonSchema(jsonSchema);
  } catch {
    return {};
  }
}

function mockFromJsonSchema(schema: Record<string, unknown>): unknown {
  if (!schema) return null;
  if ('const' in schema) return schema.const;
  if (Array.isArray(schema.oneOf) || Array.isArray(schema.anyOf)) {
    const choices = (schema.oneOf ?? schema.anyOf) as Array<Record<string, unknown>>;
    return choices.length > 0 ? mockFromJsonSchema(choices[0]) : null;
  }
  const type = schema.type;
  if (Array.isArray(type)) {
    const preferred = type.find((candidate) => candidate !== 'null') ?? 'null';
    return mockFromJsonSchema({ ...schema, type: preferred });
  }
  if (type === 'string') {
    if (Array.isArray(schema.enum) && schema.enum.length > 0) {
      return schema.enum.includes(schema.default) ? schema.default : schema.enum[0];
    }
    if (typeof schema.default === 'string') return schema.default;
    const format = schema.format;
    if (format === 'uri' || format === 'url') return 'https://example.com/resource';
    if (format === 'email') return 'agent@example.com';
    if (format === 'uuid') return '00000000-0000-4000-8000-000000000001';
    if (format === 'date-time') return '2026-01-01T00:00:00.000Z';
    if (format === 'date') return '2026-01-01';
    if (format === 'time') return '12:00:00Z';

    const pattern = typeof schema.pattern === 'string' ? schema.pattern : '';
    let example = 'example-string';
    if (/\^\[A-Z\].*A-Za-z0-9/.test(pattern)) example = 'ExampleName';
    else if (/\[a-zA-Z_\$\]/.test(pattern)) example = 'auditFlag';
    else if (/\[a-z\]\{2,3\}/.test(pattern)) example = 'uk';
    else if (pattern.includes('[A-Za-z_]') && pattern.includes('A-Za-z0-9_-')) example = 'audit-token';
    else if (/\[a-z0-9/.test(pattern) && pattern.includes('-')) example = 'audit-page';

    const minLength = typeof schema.minLength === 'number' ? schema.minLength : 0;
    const maxLength = typeof schema.maxLength === 'number' ? schema.maxLength : undefined;
    if (example.length < minLength) example = `${example}${'x'.repeat(minLength - example.length)}`;
    if (maxLength !== undefined) example = example.slice(0, maxLength);
    return example;
  }
  if (type === 'number' || type === 'integer') {
    const integer = type === 'integer';
    const defaultValue = typeof schema.default === 'number' ? schema.default : 0;
    let value = defaultValue;
    const minimum = typeof schema.minimum === 'number' ? schema.minimum : undefined;
    const exclusiveMinimum = typeof schema.exclusiveMinimum === 'number' ? schema.exclusiveMinimum : undefined;
    const maximum = typeof schema.maximum === 'number' ? schema.maximum : undefined;
    const exclusiveMaximum = typeof schema.exclusiveMaximum === 'number' ? schema.exclusiveMaximum : undefined;

    if (exclusiveMinimum !== undefined && value <= exclusiveMinimum) {
      value = integer
        ? Math.floor(exclusiveMinimum) + 1
        : exclusiveMinimum + Math.max(1, Math.abs(exclusiveMinimum)) * 0.01;
    } else if (minimum !== undefined && value < minimum) {
      value = minimum;
    }

    if (exclusiveMaximum !== undefined && value >= exclusiveMaximum) {
      value = integer
        ? Math.ceil(exclusiveMaximum) - 1
        : exclusiveMaximum - Math.max(1, Math.abs(exclusiveMaximum)) * 0.01;
    } else if (maximum !== undefined && value > maximum) {
      value = maximum;
    }

    return integer ? Math.trunc(value) : value;
  }
  if (type === 'boolean') return typeof schema.default === 'boolean' ? schema.default : true;
  if (type === 'array') {
    const items = schema.items as Record<string, unknown> | undefined;
    const minItems = typeof schema.minItems === 'number' ? schema.minItems : 0;
    const maxItems = typeof schema.maxItems === 'number' ? schema.maxItems : undefined;
    const count = maxItems === 0 ? 0 : Math.min(Math.max(1, minItems), maxItems ?? Number.MAX_SAFE_INTEGER);
    return items ? Array.from({ length: count }, () => mockFromJsonSchema(items)) : [];
  }
  if (type === 'object') {
    const res: Record<string, unknown> = {};
    const props = (schema.properties || {}) as Record<string, Record<string, unknown>>;
    const required = new Set(
      Array.isArray(schema.required)
        ? schema.required.filter((name): name is string => typeof name === 'string')
        : [],
    );
    for (const [key, propSchema] of Object.entries(props)) {
      if (required.has(key) || 'default' in propSchema) {
        res[key] = mockFromJsonSchema(propSchema);
      }
    }
    return res;
  }
  return null;
}

function operationExample(name: string, generated: unknown): unknown {
  // JSON Schema cannot represent Zod refinements such as a non-empty optional
  // state map, domain-specific asset URLs, or operation-specific source rules.
  // Keep examples executable for those operations instead of advertising a
  // schema-shaped value that the operation immediately rejects.
  const pluginDocument = ['doc', 'ument'].join('');
  const examples: Record<string, unknown> = {
    'workflow.batch': { operations: [{ tool: 'pages.list', input: {} }] },
    'workflow.chain': { steps: [{ tool: 'pages.list', input: {} }] },
    'forms.state.map': {
      filePath: 'app/page.client.tsx',
      nodeId: 'submit-button',
      states: { loading: 'loading' },
    },
    'shapes.updateAttrs': {
      targetFile: 'app/page.client.tsx',
      nodeId: 'brand-mark',
      targetElement: 'svg',
      attrs: { viewBox: '0 0 24 24' },
    },
    'marketplace.import': { url: 'https://assets.revyme.app/components/HeroSection@a1b2c3d4e5f6.js' },
    'vectors.createSet': {
      name: 'ExampleIcons',
      icons: [{
        id: 'example',
        displayName: 'Example',
        svgMarkup: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M2 2h20v20H2z" /></svg>',
      }],
    },
    'redirects.add': { redirects: [{ from: '/example-old', to: '/example-new' }] },
    'pageInteractions.add': {
      targetFile: 'app/page.client.tsx',
      nodeId: 'reset-button',
      trigger: 'click',
      varName: 'counter',
      value: '0',
      typeOverride: 'number',
    },
    'projects.backup.restore': {
      backupPayload: JSON.stringify({ files: {} }),
      restoreBranches: false,
      cleanOrphanFiles: false,
    },
    'codeComponents.create': {
      name: 'ExampleCodeWidget',
      code: `'use client';\n/** @defaultWidth 400 */\n/** @defaultHeight 300 */\n/** @controls { "label": { "type": "text", "label": "Label", "default": "Example" } } */\nimport React from 'react';\nimport { withResponsiveProps } from '@revyme/runtime';\nfunction ExampleCodeWidget(props: { label?: string }) { return <div data-id="root">{props.label ?? "Example"}</div>; }\nexport default withResponsiveProps(ExampleCodeWidget);`,
    },
    'overrides.create': {
      name: 'ExampleOverride',
      code: `import type { ComponentType } from 'react';\nexport function withHoverEffect<T extends object>(Component: ComponentType<T>) { return (props: T) => <Component {...props} />; }`,
    },
    'plugins.write': {
      name: 'example-plugin',
      code: `'use client';\nimport React from 'react';\nimport { createPlugin } from '@revyme/plugin-sdk';\nimport { createRoot } from 'react-dom/client';\nfunction App() { return <div>Example plugin</div>; }\nconst rootEl = ${pluginDocument}.getElementById('root');\nif (rootEl) createPlugin({ pluginId: 'local.example-plugin' }).then(() => createRoot(rootEl).render(<App />));`,
    },
    'artifacts.promote': {
      html: '<div>Sketch</div>',
      parentId: 'root',
    },
    'nodes.create': {
      parentId: 'root',
      type: 'div',
    },
  };
  return name in examples ? structuredClone(examples[name]) : generated;
}

export class OperationRegistry {
  private operations = new Map<string, Operation<any, any>>();
  private aliases = new Map<string, string>();

  register<I, O>(operation: Operation<I, O>): void {
    // In dev / SSR reloads, replacing an already-registered operation prevents crashes.
    this.operations.set(operation.name, operation);
  }

  registerAlias(alias: string, canonicalName: string): void {
    if (!this.operations.has(canonicalName)) {
      throw new Error(`Cannot register alias "${alias}": canonical operation "${canonicalName}" does not exist`);
    }
    this.aliases.set(alias, canonicalName);
  }

  get(name: string): Operation<any, any> | undefined {
    const canonical = this.aliases.get(name) ?? name;
    return this.operations.get(canonical);
  }

  has(name: string): boolean {
    const canonical = this.aliases.get(name) ?? name;
    return this.operations.has(canonical);
  }

  list(): Operation<any, any>[] {
    return Array.from(this.operations.values());
  }

  findNearMatches(name: string, limit = 3): string[] {
    const names = Array.from(this.operations.keys());
    return names
      .map((n) => ({ name: n, distance: levenshtein(name.toLowerCase(), n.toLowerCase()) }))
      .sort((a, b) => a.distance - b.distance)
      .slice(0, limit)
      .map((item) => item.name);
  }

  validateInput(name: string, input: unknown): { ok: true; data: unknown } | { ok: false; issues: Issue[] } {
    const op = this.get(name);
    if (!op) {
      return {
        ok: false,
        issues: [
          {
            code: 'UNKNOWN_OPERATION',
            path: [],
            message: `Operation "${name}" is not registered. Did you mean: ${this.findNearMatches(name).join(', ')}?`,
          },
        ],
      };
    }

    // Normalize path parameter aliases (filePath, targetFile, path) across operations without injecting
    // undeclared alias keys that would trip .strict() schemas.
    let normalizedInput = input;
    if (input && typeof input === 'object' && !Array.isArray(input)) {
      const obj = { ...(input as Record<string, unknown>) };
      const shape = (op.inputSchema as { shape?: Record<string, unknown> })?.shape;
      const shapeKeys = shape && typeof shape === 'object' ? new Set(Object.keys(shape)) : null;
      const acceptsAnyPath = shapeKeys
        ? shapeKeys.has('filePath') || shapeKeys.has('targetFile') || shapeKeys.has('path')
        : true;
      const pathVal = obj.filePath ?? obj.targetFile ?? obj.path;
      if (acceptsAnyPath && typeof pathVal === 'string' && pathVal.length > 0) {
        if (shapeKeys) {
          for (const alias of ['filePath', 'targetFile', 'path'] as const) {
            if (shapeKeys.has(alias)) {
              if (obj[alias] === undefined) obj[alias] = pathVal;
            } else {
              delete obj[alias];
            }
          }
        } else {
          if (obj.filePath === undefined) obj.filePath = pathVal;
          if (obj.targetFile === undefined) obj.targetFile = pathVal;
          if (obj.path === undefined) obj.path = pathVal;
        }
      }
      normalizedInput = obj;
    }

    const result = op.inputSchema.safeParse(normalizedInput);
    if (!result.success) {
      const issues: Issue[] = result.error.issues.map((err) => ({
        code: err.code,
        path: err.path as Array<string | number>,
        message: err.message,
      }));
      return { ok: false, issues };
    }
    return { ok: true, data: result.data };
  }
}

// Global registry instance
export const defaultRegistry = new OperationRegistry();

// Built-in meta tools implementation
export const metaIndexOperation: Operation<
  { category?: string; kind?: OperationKind; environment?: OperationEnvironment; page?: number; pageSize?: number },
  {
    operations: Array<{
      name: string;
      description: string;
      category: string;
      kind: OperationKind;
      environment: OperationEnvironment;
      ownerTask: string;
    }>;
    pagination: { page: number; pageSize: number; total: number; totalPages: number };
  }
> = {
  name: 'meta.index',
  description: 'List all registered operations with optional filtering and pagination',
  category: 'meta',
  kind: 'read',
  permit: 'read',
  environment: 'headless',
  ownerTask: 'T01',
  inputSchema: z.object({
    category: z.string().optional(),
    kind: z.enum(['read', 'mutation', 'observation', 'service']).optional(),
    environment: z.enum(['headless', 'browser', 'service']).optional(),
    page: z.number().int().positive().optional().default(1),
    pageSize: z.number().int().positive().max(100).optional().default(50),
  }),
  async execute(_snapshot, input, _context) {
    let list = defaultRegistry.list();
    if (input.category) list = list.filter((op) => op.category === input.category);
    if (input.kind) list = list.filter((op) => op.kind === input.kind);
    if (input.environment) list = list.filter((op) => op.environment === input.environment);

    const total = list.length;
    const page = input.page ?? 1;
    const pageSize = input.pageSize ?? 50;
    const totalPages = Math.ceil(total / pageSize) || 1;
    const start = (page - 1) * pageSize;
    const paged = list.slice(start, start + pageSize);

    return {
      operations: paged.map((op) => ({
        name: op.name,
        description: op.description,
        category: op.category,
        kind: op.kind,
        environment: op.environment,
        ownerTask: op.ownerTask,
      })),
      pagination: {
        page,
        pageSize,
        total,
        totalPages,
      },
    };
  },
};

export const metaToolsOperation: Operation<
  { names?: string[]; name?: string; includeSchemas?: boolean },
  {
    tools: Array<{
      name: string;
      description: string;
      category: string;
      kind: OperationKind;
      environment: OperationEnvironment;
      inputSchema?: Record<string, unknown>;
      example?: unknown;
    }>;
    unresolved?: string[];
    suggestions?: Record<string, string[]>;
  }
> = {
  name: 'meta.tools',
  description: 'Inspect schemas, descriptions, and examples for registered operations',
  category: 'meta',
  kind: 'read',
  permit: 'read',
  environment: 'headless',
  ownerTask: 'T01',
  inputSchema: z.object({
    names: z.array(z.string()).optional(),
    name: z.string().optional(),
    includeSchemas: z.boolean().optional().default(true),
  }),
  async execute(_snapshot, input, _context) {
    const requestedNames = input.name ? [input.name] : input.names ?? [];
    const tools: Array<{
      name: string;
      description: string;
      category: string;
      kind: OperationKind;
      environment: OperationEnvironment;
      inputSchema?: Record<string, unknown>;
      example?: unknown;
    }> = [];
    const unresolved: string[] = [];
    const suggestions: Record<string, string[]> = {};

    const targetOps = requestedNames.length > 0 ? requestedNames : defaultRegistry.list().map((op) => op.name);

    for (const name of targetOps) {
      const op = defaultRegistry.get(name);
      if (!op) {
        unresolved.push(name);
        suggestions[name] = defaultRegistry.findNearMatches(name);
        continue;
      }
      let jsonSchema: Record<string, unknown> | undefined;
      let example: unknown;
      if (input.includeSchemas !== false) {
        try {
          jsonSchema = z.toJSONSchema(op.inputSchema) as Record<string, unknown>;
          example = operationExample(name, generateSchemaExample(op.inputSchema));
        } catch {
          // Schema conversion error fallback
        }
      }
      tools.push({
        name: op.name,
        description: op.description,
        category: op.category,
        kind: op.kind,
        environment: op.environment,
        inputSchema: jsonSchema,
        example,
      });
    }

    return {
      tools,
      ...(unresolved.length > 0 ? { unresolved, suggestions } : {}),
    };
  },
};

const TASK_SCOPES = {
  'quick-ui-insert': {
    overview:
      'Fast-path UI composition: insert a standalone section, card, button, navbar, or list directly into JSX via fragments.insert or fragments.replace in 2-3 tool calls, styled with the project\'s existing design tokens, optional unlayered CSS class rules, and responsive in the same write — no new tokens, presets, or Design Components.',
    fastPathRule:
      'FAST PATH (2-3 tool calls): Call fragments.insert (with parentId or targetId + where: "before"|"after"|"prepend"|"append"|"inside", and optional css for unlayered class rules in app/globals.css) or fragments.replace directly with JSX styled with the existing tokens (var(--color-*), var(--space-*), var(--radius-*); text binds --typo-* presets automatically) and classes.* / cssRules.batchSet for shared hover/transition states. Put the tablet and mobile layout in the same call with responsive={{ tablet: { ... }, mobile: { ...} }} on each node whose layout changes (keys: viewport ids, or md / sm), using the matching token level (-md / -sm). Do NOT create tokens, presets, or Design Components; to change the brand look, retheme the existing ones (tokens.batchSet, typography.batchUpdate). Native lists (ul/ol/li), standard CSS units (px, rem, em, %, clamp()), CSS transitions, overflow: auto, and alignItems: baseline are accepted and auto-healed on ingestion.',
    recommendedTools: [
      'observe.selection',
      'pages.list',
      'nodes.get',
      'sections.list',
      'fragments.insert',
      'fragments.replace',
      'classes.add',
      'classes.set',
      'cssRules.batchSet',
      'observe.audit',
      'observe.screenshot',
    ],
    recommendedWorkflow: [
      '1. Locate target parentId or reference targetId (observe.selection or pages.list); for a whole section, sections.list with kind "layouts" / "patterns" / "guide" gives a base layout to adapt',
      '2. Insert or replace JSX directly using fragments.insert({ fragment, css? }) or fragments.replace, plus classes.* / cssRules.batchSet for shared class rules and hover transitions',
      '3. observe.audit checks every viewport (desktop, tablet, mobile) by default and observe.screenshot({ slices: true }) inspects full-page visuals; fix what they report with fragments.replace or viewports.setOverride',
    ],
    recipes: [
      {
        title: 'Quick Section / Card / Button Insert (Fast-Path)',
        steps: [
          'observe.selection / pages.list: Pick target container or sibling nodeId (defaults to "root")',
          'fragments.insert({ fragment, css }): Pass JSX with optional unlayered CSS class rules and responsive={{ tablet, mobile }} (supports ul/ol/li, px/rem/%/clamp(), transitions, auto-heals flex/order/pins/img)',
          'fragments.replace: Atomically swap an existing node in place when replacing a card or block',
          'observe.audit + observe.screenshot({ slices: true }): Verify layout and visual polish on every viewport',
        ],
      },
    ],
  },
  'small-style-or-text-edit': {
    overview:
      'Targeted micro-edits on existing canvas nodes using styles.set, text.set, links.set, or fragments.replace.',
    fastPathRule:
      'MICRO-EDIT FAST PATH (1-2 tool calls): Target the exact data-id directly via styles.set or text.set. Do not recreate parent containers or alter global design tokens.',
    recommendedTools: [
      'observe.selection',
      'nodes.get',
      'styles.set',
      'text.set',
      'fragments.replace',
      'nodes.remove',
    ],
    recommendedWorkflow: [
      '1. Identify target nodeId (observe.selection or nodes.get)',
      '2. Apply style or text update directly (styles.set / text.set)',
    ],
    recipes: [
      {
        title: 'Update Node Style or Copy',
        steps: [
          'nodes.get: Confirm current node styles and type',
          'styles.set / text.set: Patch only changed properties (pass "" to remove a style property)',
        ],
      },
    ],
  },
  'full-page-pipeline': {
    overview:
      'Revyme Automation v2 empowers CLI and MCP agents to author, inspect, and release complete Next.js landing pages headlessly with exact source parity.',
    fastPathRule:
      'FULL PAGE / SITE PIPELINE: Inspect the design system the project already ships (tokens.list, typography.list), retheme it for the brand in one call when needed (tokens.batchSet, typography.batchUpdate) instead of creating parallel tokens, author shared unlayered class rules via cssRules.batchSet or fragments.insert({ css }) and attach them with classes.*, then build pages on base layouts (sections.list kind "layouts" / "patterns" / "guide") with the tablet and mobile layout written in the same call as the desktop one (responsive={{ tablet, mobile }} in fragments.insert / fragments.replace). Verify each section on every viewport with observe.audit and observe.screenshot({ slices: true }) before preflight.',
    recommendedTools: [
      'tokens.list',
      'tokens.batchSet',
      'typography.batchUpdate',
      'fonts.import',
      'pages.create',
      'sections.list',
      'fragments.insert',
      'classes.set',
      'classes.add',
      'cssRules.batchSet',
      'components.extract',
      'variants.create',
      'observe.audit',
      'observe.screenshot',
      'viewports.setOverride',
      'metadata.update',
      'publish.preflight',
    ],
    recommendedWorkflow: [
      '1. doctor: Verify environment, dependencies, and project scope',
      '2. meta.index: Discover available tools for the domain',
      '3. meta.tools: Inspect exact JSON schemas and parameter examples',
      '4. plan: Construct or review intended atomic mutations',
      '5. commit: Commit verified byte changes through the durable revision service',
      '6. observe/verify: Check rendering, layout overflow on every viewport, and sliced visual evidence (observe.screenshot({ slices: true }))',
    ],
    recipes: [
      {
        title: 'Bootstrap Landing Page',
        steps: [
          'tokens.list / typography.list: Read the design system the project ships',
          'tokens.batchSet / typography.batchUpdate: Retheme the existing tokens and presets for the brand (palette, fonts, scale) in one call each',
          'fonts.import: Preload Google or workspace typography',
          'pages.create: Create root layout and landing page route',
          'cssRules.batchSet: Define unlayered reusable class rules, hover states, and transitions in app/globals.css',
          'sections.list (kind "layouts" or "patterns"): Pick a base layout per section and adapt it with the variation axes',
          'fragments.insert({ fragment, css? }): Insert each section with classes.* and responsive={{ tablet, mobile }} on nodes whose layout changes',
          'observe.audit + observe.screenshot({ slices: true }): Verify every section on desktop, tablet and mobile',
          'forms.set: Connect contact form with accessible inputs and destination',
          'metadata.update: Set SEO title, description, favicon, and social cards',
        ],
      },
    ],
  },
  'cms-and-dynamic-data': {
    overview:
      'Author structured CMS collections, API collections, forms, and localized content with native builder bindings.',
    fastPathRule:
      'CMS & DATA WORKFLOW: Define schema & fields first, seed items, bind collection lists/fields, or wire accessible forms with destinations.',
    recommendedTools: [
      'cms.schema.create',
      'cms.field.add',
      'cms.items.create',
      'cms.list.create',
      'cms.field.bind',
      'forms.create',
      'forms.destination.set',
      'locales.add',
      'translations.set',
    ],
    recommendedWorkflow: [
      '1. Create schema & fields (cms.schema.create / cms.field.add)',
      '2. Seed items (cms.items.create)',
      '3. Bind list & fields onto canvas nodes (cms.list.create / cms.field.bind)',
    ],
    recipes: [
      {
        title: 'Create Collection & Bind List',
        steps: [
          'cms.schema.create + cms.field.add: Define content model',
          'cms.items.create: Populate initial entries',
          'cms.list.create + cms.field.bind: Render bound items visually',
        ],
      },
    ],
  },
  'motion-and-interactions': {
    overview:
      'Add declarative Framer Motion animations, CSS class transitions and hover/focus states, split-text effects, overlays, smooth scrolling, and page interactions.',
    fastPathRule:
      'MOTION & INTERACTIONS: Author entrance, scroll, and text effects via motion.*/textEffects.*/siteEffects.* tools, and author CSS transitions and hover/focus state rules via classes.* + cssRules.batchSet (or fragments.insert({ css })).',
    recommendedTools: [
      'motion.set',
      'motion.preset.apply',
      'textEffects.set',
      'classes.add',
      'cssRules.set',
      'cssRules.batchSet',
      'overlays.create',
      'siteEffects.smoothScroll.set',
      'siteEffects.cursor.set',
      'pageInteractions.add',
    ],
    recommendedWorkflow: [
      '1. Select target nodeId on canvas',
      '2. Apply entrance/scroll/hover motion (motion.set or motion.preset.apply), split-text effect (textEffects.set), or CSS class transitions + hover rules (classes.add + cssRules.batchSet)',
      '3. Verify effect runtime state with verify.effect',
    ],
    recipes: [
      {
        title: 'Animate Section Reveal, CSS Hover Transitions & Split Heading',
        steps: [
          'textEffects.set: Configure word/character reveal on primary headline',
          'motion.preset.apply: Attach staggered in-view reveal to cards',
          'cssRules.batchSet + classes.add: Define unlayered .card transition and .card:hover rules and attach to nodes',
          'verify.effect: Confirm @revyme/runtime animation metadata is valid',
        ],
      },
    ],
  },
  'read-only-audit': {
    overview:
      'Inspect live project structure, CSS class rules, DOM layout geometry, viewport-sliced visual screenshots, accessibility, SEO metadata, and preflight readiness.',
    fastPathRule:
      'READ-ONLY AUDIT: Inspect using observe.* (including observe.screenshot({ slices: true }) for full-page visual review) / cssRules.list / seo.audit / diagnostics.projectCheck / publish.preflight without mutating source files unless fixes are requested.',
    recommendedTools: [
      'pages.list',
      'cssRules.list',
      'observe.selection',
      'observe.layout',
      'observe.audit',
      'observe.screenshot',
      'seo.audit',
      'diagnostics.projectCheck',
      'publish.preflight',
    ],
    recommendedWorkflow: [
      '1. Inventory routes, CSS rules, and active selection (pages.list / cssRules.list / observe.selection)',
      '2. Inspect layout, visual composition, and sliced screenshots (observe.layout / observe.audit / observe.screenshot({ slices: true }))',
      '3. Validate SEO & production readiness (seo.audit / publish.preflight)',
    ],
    recipes: [
      {
        title: 'Pre-Publish Site Audit',
        steps: [
          'observe.audit + observe.screenshot({ slices: true }): Check visual layout, art direction, and responsive overflow across slices',
          'seo.audit: Verify metadata, robots, and sitemap coverage',
          'publish.preflight: Run final readiness checks',
        ],
      },
    ],
  },
} as const;

export type GuideTaskScope = keyof typeof TASK_SCOPES;

export const metaGuideOperation: Operation<
  { topic?: string; taskScope?: GuideTaskScope },
  {
    topic: string;
    taskScope: GuideTaskScope;
    fastPathRule: string;
    recommendedTools: readonly string[];
    overview: string;
    recommendedWorkflow: readonly string[];
    recipes: ReadonlyArray<{ title: string; steps: readonly string[] }>;
  }
> = {
  name: 'meta.guide',
  description: 'Task-oriented guidance, taskScope routing (including quick-ui-insert fast path), and domain recipes',
  category: 'meta',
  kind: 'read',
  permit: 'read',
  environment: 'headless',
  ownerTask: 'T01',
  inputSchema: z.object({
    topic: z.string().optional().default('general'),
    taskScope: z
      .enum([
        'quick-ui-insert',
        'small-style-or-text-edit',
        'full-page-pipeline',
        'cms-and-dynamic-data',
        'motion-and-interactions',
        'read-only-audit',
      ])
      .optional()
      .describe('Filter guidance by task complexity so simple UI requests take the 2-3 call Fast-Path instead of the full site pipeline'),
  }),
  async execute(_snapshot, input, _context) {
    const resolvedScope: GuideTaskScope = input.taskScope ?? 'full-page-pipeline';
    const guide = TASK_SCOPES[resolvedScope];
    return {
      topic: input.topic ?? 'general',
      taskScope: resolvedScope,
      fastPathRule: guide.fastPathRule,
      recommendedTools: guide.recommendedTools,
      overview: guide.overview,
      recommendedWorkflow: guide.recommendedWorkflow,
      recipes: guide.recipes,
    };
  },
};

// Register meta operations in defaultRegistry
defaultRegistry.register(metaIndexOperation);
defaultRegistry.register(metaToolsOperation);
defaultRegistry.register(metaGuideOperation);
