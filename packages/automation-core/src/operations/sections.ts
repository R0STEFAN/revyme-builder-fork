// packages/automation-core/src/operations/sections.ts
import { z } from 'zod';
import type { Operation, FileChange, Snapshot } from '../contracts';
import { defaultRegistry } from '../registry';
import {
  SECTION_BLUEPRINTS,
  VARIATION_AXES,
  formatLayoutGuide,
  getSectionBlueprint,
  isLayoutBlueprint,
  listSectionPatterns,
  missingDesignTokens,
  missingTokensMessage,
  type SectionBlueprint,
} from '@/shared/sections-library';
import { findJSXDataIdIndex, findMatchingCloseTagIndex } from '@/code/generation/generator-utils';
import { fragmentsInsertOperation } from './fragments';

function insertSectionJsx(code: string, parentId: string, sectionJsx: string, insertIndex?: number): string {
  const idIdx = findJSXDataIdIndex(code, parentId);
  if (idIdx === -1) {
    throw new Error(`PARENT_NOT_FOUND: Parent element "${parentId}" not found in file`);
  }

  const beforeId = code.lastIndexOf('<', idIdx);
  if (beforeId === -1) throw new Error('MALFORMED_PARENT: Cannot find opening tag for parent');
  const tagMatch = code.slice(beforeId + 1, idIdx).match(/^(\w+)/);
  if (!tagMatch) throw new Error('MALFORMED_PARENT: Cannot extract tag name for parent');
  const tagName = tagMatch[1];

  const openingEnd = code.indexOf('>', idIdx);
  if (openingEnd === -1) throw new Error('MALFORMED_PARENT: Cannot find end of opening tag');

  const closeIdx = findMatchingCloseTagIndex(code, tagName, openingEnd + 1);
  if (closeIdx === -1) throw new Error('MALFORMED_PARENT: Cannot find closing tag for parent');

  // Insert before closing tag
  return code.slice(0, closeIdx) + '\n' + sectionJsx + '\n' + code.slice(closeIdx);
}

/** The page's root container: the first id that names itself root/page. */
function detectPageRootId(code: string): string | undefined {
  const pageRootMatch = code.match(/data-id="([^"]*(?:root|page)[^"]*)"/i) || code.match(/return\s*\(\s*<[A-Za-z0-9_.]+\s+[^>]*data-id="([^"]+)"/);
  return pageRootMatch ? pageRootMatch[1] : undefined;
}

/** Font imports a blueprint needs in globals.css, as a file change (or none). */
function fontImportChange(snapshot: Snapshot, fonts: string[]): FileChange | null {
  const cssPath = 'app/globals.css';
  let css = snapshot.files.get(cssPath);
  if (!css || fonts.length === 0) return null;
  let cssUpdated = false;
  for (const fontName of fonts) {
    const escaped = fontName.replace(/ /g, '\\+');
    if (!css.includes(escaped)) {
      const importLine = `@import url('https://fonts.googleapis.com/css2?family=${fontName.replace(/ /g, '+')}:wght@400;500;600;700&display=swap');`;
      css = importLine + '\n' + css;
      cssUpdated = true;
    }
  }
  return cssUpdated ? { path: cssPath, beforeHash: null, content: css } : null;
}

const blueprintSummary = (b: SectionBlueprint) => ({
  id: b.id,
  name: b.name,
  category: b.category,
  description: b.description,
  fonts: b.fonts,
  ...(b.baseLayout ? { baseLayout: b.baseLayout, axes: b.axes ?? {}, slots: b.slots ?? [] } : {}),
});

// 1. sections.list
export const sectionsListOperation: Operation<
  { category?: string; kind?: 'blueprints' | 'layouts' | 'patterns' | 'guide' },
  {
    kind: 'blueprints' | 'layouts' | 'patterns' | 'guide';
    /** Blueprint summaries; empty for the patterns / guide kinds. */
    sections: Array<{
      id: string;
      name: string;
      category: string;
      description?: string;
      fonts: string[];
      baseLayout?: string;
      axes?: Record<string, string>;
      slots?: string[];
    }>;
    /** Section patterns; empty for the other kinds. */
    patterns: ReturnType<typeof listSectionPatterns>;
    guide?: string;
    axes?: Array<{ id: string; target: string; options: Array<{ value: string; snippet: string; responsive?: string }> }>;
  }
> = {
  name: 'sections.list',
  description:
    'List the Sections library. kind "blueprints" (default): ready-made sections and the base layouts; "layouts": the base layouts with their variation axes and slots; "patterns": marketing section patterns mapped to a base layout; "guide": the layout guide (layouts, axis snippets, rules, examples). Optional category filter.',
  category: 'sections',
  kind: 'read',
  permit: 'read',
  environment: 'headless',
  ownerTask: 'T11',
  inputSchema: z.object({
    category: z.string().optional(),
    kind: z.enum(['blueprints', 'layouts', 'patterns', 'guide']).optional(),
  }),
  async execute(_snapshot, input) {
    const kind = input.kind ?? 'blueprints';
    if (kind === 'guide') {
      return {
        kind,
        sections: [],
        patterns: [],
        guide: formatLayoutGuide(),
        axes: VARIATION_AXES.map((a) => ({ id: a.id, target: a.target, options: a.options.map((o) => ({ value: o.value, snippet: o.snippet, responsive: o.responsive })) })),
      };
    }
    if (kind === 'patterns') return { kind, sections: [], patterns: listSectionPatterns() };
    const sections = SECTION_BLUEPRINTS.filter(
      (b) => (kind === 'layouts' ? isLayoutBlueprint(b) : true) && (!input.category || b.category === input.category)
    ).map(blueprintSummary);
    return { kind, sections, patterns: [] };
  },
};

// 2. sections.get
export const sectionsGetOperation: Operation<
  { id: string },
  {
    section: {
      id: string;
      name: string;
      category: string;
      description?: string;
      fonts: string[];
      source: string;
      baseLayout?: string;
      axes?: Record<string, string>;
      slots?: string[];
    } | null;
  }
> = {
  name: 'sections.get',
  description: 'Get full blueprint specification and JSX source of a section',
  category: 'sections',
  kind: 'read',
  permit: 'read',
  environment: 'headless',
  ownerTask: 'T11',
  inputSchema: z.object({
    id: z.string().min(1),
  }),
  async execute(_snapshot, input) {
    const bp = getSectionBlueprint(input.id);
    if (!bp) return { section: null };

    return {
      section: {
        id: bp.id,
        name: bp.name,
        category: bp.category,
        description: bp.description,
        fonts: bp.fonts,
        source: bp.source,
        ...(bp.baseLayout ? { baseLayout: bp.baseLayout, axes: bp.axes ?? {}, slots: bp.slots ?? [] } : {}),
      },
    };
  },
};

// 3. sections.insert
export const sectionsInsertOperation: Operation<
  {
    targetFile: string;
    blueprintId: string;
    parentId?: string;
    insertIndex?: number;
  },
  {
    changes: FileChange[];
    sectionRootId: string;
    fonts: string[];
  }
> = {
  name: 'sections.insert',
  description: 'Insert a pre-designed section blueprint into a page or layout, generating unique IDs and injecting fonts. Base layouts (layout-*) go through fragment ingestion: their responsive overrides land as breakpoint bands.',
  category: 'sections',
  kind: 'mutation',
  permit: 'write',
  environment: 'headless',
  ownerTask: 'T11',
  inputSchema: z.object({
    targetFile: z.string().min(1),
    blueprintId: z.string().min(1),
    parentId: z.string().optional(),
    insertIndex: z.number().int().nonnegative().optional(),
  }),
  async execute(snapshot, input, context) {
    let code = snapshot.files.get(input.targetFile);
    if (!code) {
      throw new Error(`FILE_NOT_FOUND: Target file "${input.targetFile}" not found in project`);
    }

    const bp = getSectionBlueprint(input.blueprintId);
    if (!bp) {
      throw new Error(`BLUEPRINT_NOT_FOUND: Section blueprint "${input.blueprintId}" not found in library`);
    }

    // Find parentId
    let effectiveParentId = input.parentId;
    if (!effectiveParentId) {
      effectiveParentId = detectPageRootId(code);
      if (!effectiveParentId) {
        throw new Error('NO_PARENT_SPECIFIED: Could not automatically detect a root container in target file');
      }
    }

    // Base layouts carry the authoring-only `responsive={{ … }}` attribute
    // and must come out as real nodes with @media bands, so they take the
    // fragment ingestion path (id minting against the page, style
    // auto-healing, preset binding, breakpoint lowering, viewport
    // completion) instead of the raw splice below.
    if (isLayoutBlueprint(bp)) {
      const missing = missingDesignTokens(bp.source, snapshot.files.get('app/globals.css'));
      if (missing.length > 0) throw new Error(`TOKENS_MISSING: ${missingTokensMessage(bp.id, missing)}`);
      const inserted = await fragmentsInsertOperation.execute(
        snapshot,
        { targetFile: input.targetFile, parentId: effectiveParentId, insertIndex: input.insertIndex, fragment: bp.source },
        context
      );
      const fontChange = fontImportChange(snapshot, bp.fonts);
      return {
        changes: fontChange ? [...inserted.changes, fontChange] : inserted.changes,
        sectionRootId: inserted.rootId,
        fonts: bp.fonts,
      };
    }

    // Remap all data-ids in blueprint source to unique ids
    const idMap = new Map<string, string>();
    let sectionJsx = bp.source.replace(/data-id="([^"]+)"/g, (_, oldId) => {
      let fresh = idMap.get(oldId);
      if (!fresh) {
        fresh = context.createId(oldId);
        idMap.set(oldId, fresh);
      }
      return `data-id="${fresh}"`;
    });

    const rootMatch = bp.source.match(/data-id="([^"]+)"/);
    const sectionRootId = rootMatch ? (idMap.get(rootMatch[1]) ?? rootMatch[1]) : context.createId('sec');

    code = insertSectionJsx(code, effectiveParentId, sectionJsx, input.insertIndex);

    const changes: FileChange[] = [
      {
        path: input.targetFile,
        beforeHash: null,
        content: code,
      },
    ];

    // If blueprint specifies fonts, check if globals.css needs @import
    const fontChange = fontImportChange(snapshot, bp.fonts);
    if (fontChange) changes.push(fontChange);

    return {
      changes,
      sectionRootId,
      fonts: bp.fonts,
    };
  },
};

defaultRegistry.register(sectionsListOperation);
defaultRegistry.register(sectionsGetOperation);
defaultRegistry.register(sectionsInsertOperation);
