// packages/automation-core/src/operations/classes.ts
import { z } from 'zod';
import type { Operation, FileChange, Snapshot } from '../contracts';
import { defaultRegistry } from '../registry';
import { parseJSXToNodes } from '@/code/parsing/parser';
import { setNodeClassNameInCode } from '@/code/generation/class-style-gen';
import { resolveTargetNode } from './styles';

function getTargetFile(snapshot: Snapshot, filePath?: string): { path: string; code: string } {
  let target = filePath;
  if (!target) {
    if (snapshot.files.has('app/page.client.tsx')) {
      target = 'app/page.client.tsx';
    } else {
      for (const key of snapshot.files.keys()) {
        if (key.endsWith('page.client.tsx') || key === 'page.client.tsx') {
          target = key;
          break;
        }
      }
      if (!target) {
        for (const key of snapshot.files.keys()) {
          if (key.endsWith('page.tsx') || key === 'page.tsx') {
            target = key;
            break;
          }
        }
      }
    }
  }
  if (!target || !snapshot.files.has(target)) {
    throw new Error(`FILE_NOT_FOUND: Target file "${target || 'default page'}" not found in snapshot`);
  }
  return { path: target, code: snapshot.files.get(target)! };
}

function normalizeClassTokens(rawClasses: readonly string[]): string[] {
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const item of rawClasses) {
    for (const part of item.trim().split(/\s+/)) {
      const clean = part.replace(/^\.+/, '');
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      tokens.push(clean);
    }
  }
  return tokens;
}

// 1. classes.set
export const classesSetOperation: Operation<
  { filePath?: string; nodeId: string; className: string },
  { nodeId: string; className: string; classList: string[]; changes: FileChange[] }
> = {
  name: 'classes.set',
  description: 'Set or clear the static className attribute on a JSX node without altering inline styles',
  category: 'classes',
  kind: 'mutation',
  permit: 'write',
  environment: 'headless',
  ownerTask: 'T26',
  inputSchema: z.object({
    filePath: z.string().optional(),
    nodeId: z.string().min(1),
    className: z.string().describe('Space-separated CSS class list; empty/whitespace removes the className attribute'),
  }).strict(),
  async execute(snapshot, input) {
    const { path, code } = getTargetFile(snapshot, input.filePath);
    const { node, effectiveNodeId } = resolveTargetNode(parseJSXToNodes(code), input.nodeId);
    if (!node) {
      throw new Error(`NODE_NOT_FOUND: Node "${input.nodeId}" not found in source`);
    }

    const normalized = input.className.trim().replace(/\s+/g, ' ');
    const classList = normalized ? normalized.split(' ') : [];
    const nextCode = setNodeClassNameInCode(code, effectiveNodeId, normalized);

    return {
      nodeId: effectiveNodeId,
      className: normalized,
      classList,
      changes: [
        {
          path,
          beforeHash: null,
          content: nextCode,
        },
      ],
    };
  },
};

// 2. classes.add
export const classesAddOperation: Operation<
  { filePath?: string; nodeId: string; classes: string[] },
  { nodeId: string; className: string; classList: string[]; changes: FileChange[] }
> = {
  name: 'classes.add',
  description: 'Add one or more CSS classes to a JSX node, preserving existing classes and deduplicating',
  category: 'classes',
  kind: 'mutation',
  permit: 'write',
  environment: 'headless',
  ownerTask: 'T26',
  inputSchema: z.object({
    filePath: z.string().optional(),
    nodeId: z.string().min(1),
    classes: z.array(z.string().min(1)).min(1),
  }).strict(),
  async execute(snapshot, input) {
    const { path, code } = getTargetFile(snapshot, input.filePath);
    const { node, effectiveNodeId } = resolveTargetNode(parseJSXToNodes(code), input.nodeId);
    if (!node) {
      throw new Error(`NODE_NOT_FOUND: Node "${input.nodeId}" not found in source`);
    }
    if (node.classNameExpression && node.className === undefined) {
      throw new Error(
        `DYNAMIC_CLASSNAME: Node "${effectiveNodeId}" uses a dynamic className expression; use classes.set to replace it explicitly.`,
      );
    }

    const nextList = normalizeClassTokens([...(node.classList ?? []), ...input.classes]);
    const nextClassName = nextList.join(' ');
    const nextCode = setNodeClassNameInCode(code, effectiveNodeId, nextClassName);

    return {
      nodeId: effectiveNodeId,
      className: nextClassName,
      classList: nextList,
      changes: [
        {
          path,
          beforeHash: null,
          content: nextCode,
        },
      ],
    };
  },
};

// 3. classes.remove
export const classesRemoveOperation: Operation<
  { filePath?: string; nodeId: string; classes: string[] },
  { nodeId: string; className: string; classList: string[]; changes: FileChange[] }
> = {
  name: 'classes.remove',
  description: 'Remove one or more CSS classes from a JSX node; removes className when no classes remain',
  category: 'classes',
  kind: 'mutation',
  permit: 'write',
  environment: 'headless',
  ownerTask: 'T26',
  inputSchema: z.object({
    filePath: z.string().optional(),
    nodeId: z.string().min(1),
    classes: z.array(z.string().min(1)).min(1),
  }).strict(),
  async execute(snapshot, input) {
    const { path, code } = getTargetFile(snapshot, input.filePath);
    const { node, effectiveNodeId } = resolveTargetNode(parseJSXToNodes(code), input.nodeId);
    if (!node) {
      throw new Error(`NODE_NOT_FOUND: Node "${input.nodeId}" not found in source`);
    }
    if (node.classNameExpression && node.className === undefined) {
      throw new Error(
        `DYNAMIC_CLASSNAME: Node "${effectiveNodeId}" uses a dynamic className expression; use classes.set to replace it explicitly.`,
      );
    }

    const toRemove = new Set(normalizeClassTokens(input.classes));
    const nextList = (node.classList ?? []).filter((cls) => !toRemove.has(cls));
    const nextClassName = nextList.join(' ');
    const nextCode = setNodeClassNameInCode(code, effectiveNodeId, nextClassName);

    return {
      nodeId: effectiveNodeId,
      className: nextClassName,
      classList: nextList,
      changes: [
        {
          path,
          beforeHash: null,
          content: nextCode,
        },
      ],
    };
  },
};

defaultRegistry.register(classesSetOperation);
defaultRegistry.register(classesAddOperation);
defaultRegistry.register(classesRemoveOperation);
