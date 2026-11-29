// packages/automation-core/src/operations/nodes.ts
import { z } from 'zod';
import type { Operation, FileChange, Snapshot, OperationContext } from '../contracts';
import { defaultRegistry } from '../registry';
import { parseJSXToNodes, type CanvasNode } from '@/code/parsing/parser';
import {
  addNodeInCode,
  addCanvasNodeInCode,
  removeNodeInCode,
  updateNodeInCode,
  moveNodeInCode,
  reorderNodeInCode,
  updateNodeNameInCode,
  type AddNodeDef,
} from '@/code/generation/generator-crud';
import { parseCanvasConfig } from '@/code/project/canvas-config';
import { parseVariantConfig } from '@/code/variants/variant-config';
import { extractVariantBoxes } from '@/code/variants/variant-ops';
import { parseOptionalPx, resolveBesidePlacement, type PlacedBox, type PlacementSide } from '@/shared/spatial-placement';
import { normalizeStylePatch } from '../ingestion/styles';
import { mergeNodeVariantStyles, resolveTargetNode } from './styles';

const DEFAULT_VIEWPORT_WIDTH = 1200;
const DEFAULT_VIEWPORT_HEIGHT = 900;
const DEFAULT_CANVAS_NODE_SIZE = 200;

function buildCanvasPlacementBoxes(code: string): {
  boxes: PlacedBox[];
  resolveAnchorId: (beside?: string) => string | undefined;
} {
  const boxes: PlacedBox[] = [];
  const parsedNodes = parseJSXToNodes(code);
  const rootNode = Array.from(parsedNodes.values()).find((n) => !n.parentId && !n.isCanvasNode);
  const rootWidth = parseOptionalPx(rootNode?.styles.width) ?? DEFAULT_VIEWPORT_WIDTH;
  const rootHeight =
    parseOptionalPx(rootNode?.styles.height) ??
    parseOptionalPx(rootNode?.styles.minHeight) ??
    DEFAULT_VIEWPORT_HEIGHT;

  const aliasMap = new Map<string, string>();
  const canvas = parseCanvasConfig(code);

  if (canvas && canvas.viewports.length > 0) {
    const sortedViewports = [...canvas.viewports].sort((a, b) => {
      if (a.isPrimary && !b.isPrimary) return -1;
      if (!a.isPrimary && b.isPrimary) return 1;
      return (a.order ?? 0) - (b.order ?? 0);
    });
    for (const vp of sortedViewports) {
      const pos = canvas.positions[vp.id] ?? { x: vp.x ?? 0, y: vp.y ?? 0 };
      const width = vp.designWidth && vp.designWidth > 0 ? vp.designWidth : vp.width;
      const height = typeof vp.height === 'number' && vp.height > 0 ? vp.height : rootHeight;
      boxes.push({ id: vp.id, x: pos.x, y: pos.y, width, height });
      aliasMap.set(vp.label.toLowerCase(), vp.id);
    }
    const primaryVp = sortedViewports[0];
    if (primaryVp) {
      aliasMap.set('root', primaryVp.id);
      if (rootNode && !boxes.some((b) => b.id === rootNode.id)) {
        aliasMap.set(rootNode.id.toLowerCase(), primaryVp.id);
      }
    }
  } else if (/\bconst\s+variantConfig\s*=/.test(code)) {
    const variants = parseVariantConfig(code);
    const sortedVariants = [...variants].sort((a, b) => (a.isPrimary ? -1 : b.isPrimary ? 1 : 0));
    boxes.push(...extractVariantBoxes(code, sortedVariants).boxes);
    const primaryVariant = sortedVariants[0];
    if (primaryVariant) {
      aliasMap.set('root', primaryVariant.name);
      if (rootNode && !boxes.some((b) => b.id === rootNode.id)) {
        aliasMap.set(rootNode.id.toLowerCase(), primaryVariant.name);
      }
    }
  } else if (rootNode) {
    boxes.push({
      id: rootNode.id,
      x: 0,
      y: 0,
      width: rootWidth,
      height: rootHeight,
    });
  }

  for (const node of parsedNodes.values()) {
    if (!node.isCanvasNode || node.parentId || node.componentInstanceId) continue;
    boxes.push({
      id: node.id,
      x: parseOptionalPx(node.styles.left) ?? 0,
      y: parseOptionalPx(node.styles.top) ?? 0,
      width: parseOptionalPx(node.styles.width) ?? DEFAULT_CANVAS_NODE_SIZE,
      height: parseOptionalPx(node.styles.height) ?? DEFAULT_CANVAS_NODE_SIZE,
    });
  }

  const resolveAnchorId = (beside?: string): string | undefined => {
    if (!beside) return undefined;
    if (boxes.some((b) => b.id === beside)) return beside;
    return aliasMap.get(beside.toLowerCase()) ?? beside;
  };

  return { boxes, resolveAnchorId };
}

function getTargetFile(snapshot: Snapshot, filePath?: string): { path: string; code: string } {
  let target = filePath;
  if (!target) {
    // Default to first page client file or homepage
    for (const key of snapshot.files.keys()) {
      if (key.endsWith('page.client.tsx')) {
        target = key;
        break;
      }
    }
  }
  if (!target || !snapshot.files.has(target)) {
    throw new Error(`FILE_NOT_FOUND: Target file "${target || 'default page'}" not found in snapshot`);
  }
  return { path: target, code: snapshot.files.get(target)! };
}

/** New direct children of CSS flow containers need explicit order values for
 *  the builder's reorder engine. Fill only missing values and leave explicit
 *  user-authored orders intact. */
function ensureFlowChildOrder(code: string, parentId: string): string {
  const nodes = parseJSXToNodes(code);
  const parent = nodes.get(parentId);
  const display = parent?.styles.display;
  if (!parent || !['flex', 'inline-flex', 'grid', 'inline-grid'].includes(display || '')) return code;

  const flowChildren = parent.children
    .map((childId) => nodes.get(childId))
    .filter((child): child is CanvasNode => !!child && child.styles.position !== 'absolute' && child.styles.position !== 'fixed');
  const explicitOrders = flowChildren
    .map((child) => Number(child.styles.order))
    .filter(Number.isFinite);
  let nextCode = code;
  let flowOrder = explicitOrders.length ? Math.max(...explicitOrders) + 1 : 0;
  for (const child of flowChildren) {
    if (child.styles.order === undefined || child.styles.order === '') {
      nextCode = updateNodeInCode(nextCode, child.id, { order: String(flowOrder) });
      flowOrder++;
    }
  }
  return nextCode;
}

// 1. nodes.get
export const nodesGetOperation: Operation<
  { filePath?: string; nodeId: string },
  {
    node: CanvasNode & {
      variantStyles?: Record<string, Record<string, string>>;
      variantTexts?: Record<string, string>;
    };
  }
> = {
  name: 'nodes.get',
  description: 'Get parsed CanvasNode by data-id from JSX source',
  category: 'nodes',
  kind: 'read',
  permit: 'read',
  environment: 'headless',
  ownerTask: 'T07',
  inputSchema: z.object({
    filePath: z.string().optional(),
    nodeId: z.string().min(1),
  }),
  async execute(snapshot, input) {
    const { code } = getTargetFile(snapshot, input.filePath);
    const nodes = parseJSXToNodes(code);
    const { node, effectiveNodeId } = resolveTargetNode(nodes, input.nodeId);
    if (!node) {
      throw new Error(`NODE_NOT_FOUND: Node with id "${input.nodeId}" not found in source`);
    }
    const variantStyles = mergeNodeVariantStyles(node);
    return {
      node: {
        ...node,
        id: effectiveNodeId,
        ...(Object.keys(variantStyles).length > 0 ? { variantStyles } : {}),
        ...(node.conditionalText ? { variantTexts: node.conditionalText } : {}),
        ...(node.hiddenOnVariants && node.hiddenOnVariants.size > 0
          ? { hiddenOnVariants: Array.from(node.hiddenOnVariants) as unknown as Set<string> }
          : {}),
      },
    };
  },
};

// 2. nodes.create
export const nodesCreateInputSchema = z.object({
  filePath: z.string().optional(),
  parentId: z.string().min(1).optional(),
  type: z.string().optional().default('div'),
  name: z.string().optional(),
  styles: z.record(z.string(), z.string()).optional(),
  attrs: z.record(z.string(), z.string()).optional(),
  textContent: z.string().optional(),
  index: z.number().int().optional(),
  id: z.string().optional(),
  isCanvasNode: z.boolean().optional(),
  beside: z.string().min(1).optional(),
  side: z.enum(['right', 'below', 'left', 'above']).optional(),
}).refine((input) => Boolean(input.isCanvasNode || input.parentId), {
  message: 'MISSING_PARENT_ID: parentId is required unless isCanvasNode is true',
  path: ['parentId'],
});

export const nodesCreateOperation: Operation<
  {
    filePath?: string;
    parentId?: string;
    type?: string;
    name?: string;
    styles?: Record<string, string>;
    attrs?: Record<string, string>;
    textContent?: string;
    index?: number;
    id?: string;
    isCanvasNode?: boolean;
    beside?: string;
    side?: PlacementSide;
  },
  {
    nodeId: string;
    changes: FileChange[];
  }
> = {
  name: 'nodes.create',
  description: 'Create and insert a new JSX node under a parent container or as a freeform canvas node',
  category: 'nodes',
  kind: 'mutation',
  permit: 'write',
  environment: 'headless',
  ownerTask: 'T07',
  inputSchema: nodesCreateInputSchema,
  async execute(snapshot, input, context) {
    if (!input.isCanvasNode && !input.parentId) {
      throw new Error('MISSING_PARENT_ID: parentId is required unless isCanvasNode is true');
    }

    const { path, code } = getTargetFile(snapshot, input.filePath);
    const nodeId = input.id || context.createId(input.type || 'node');
    const normalizedStyles = input.styles ? normalizeStylePatch(input.styles) : {};

    if (input.isCanvasNode) {
      const cleanedStyles: Record<string, string> = {};
      for (const [k, v] of Object.entries(normalizedStyles)) {
        if (v !== '') cleanedStyles[k] = v;
      }

      if (
        input.beside !== undefined ||
        input.side !== undefined ||
        (cleanedStyles.left === undefined && cleanedStyles.top === undefined)
      ) {
        const { boxes, resolveAnchorId } = buildCanvasPlacementBoxes(code);
        const size = {
          width: parseOptionalPx(cleanedStyles.width) ?? DEFAULT_CANVAS_NODE_SIZE,
          height: parseOptionalPx(cleanedStyles.height) ?? DEFAULT_CANVAS_NODE_SIZE,
        };
        const pos = resolveBesidePlacement(
          boxes,
          resolveAnchorId(input.beside),
          input.side ?? 'right',
          size,
        );
        cleanedStyles.left = `${Math.round(pos.x)}px`;
        cleanedStyles.top = `${Math.round(pos.y)}px`;
      }

      if (!cleanedStyles.position) {
        cleanedStyles.position = 'absolute';
      }

      const canvasNodeDef: AddNodeDef = {
        id: nodeId,
        type: input.type || 'div',
        name: input.name || input.type || 'Node',
        styles: cleanedStyles,
        attrs: input.attrs,
        textContent: input.textContent,
      };
      const nextCode = addCanvasNodeInCode(code, canvasNodeDef);

      return {
        nodeId,
        changes: [
          {
            path,
            beforeHash: null,
            content: nextCode,
          },
        ],
      };
    }

    const nodeDef: AddNodeDef = {
      id: nodeId,
      type: input.type || 'div',
      name: input.name || input.type || 'Node',
      styles: normalizedStyles,
      attrs: input.attrs,
      textContent: input.textContent,
    };

    const insertedCode = addNodeInCode(code, input.parentId!, nodeDef, input.index);
    const nextCode = ensureFlowChildOrder(insertedCode, input.parentId!);

    return {
      nodeId,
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

// 3. nodes.update
export const nodesUpdateOperation: Operation<
  {
    filePath?: string;
    nodeId: string;
    name?: string;
    styles?: Record<string, string>;
  },
  {
    nodeId: string;
    changes: FileChange[];
  }
> = {
  name: 'nodes.update',
  description: 'Update a node display name or inline styles in JSX source',
  category: 'nodes',
  kind: 'mutation',
  permit: 'write',
  environment: 'headless',
  ownerTask: 'T07',
  inputSchema: z.object({
    filePath: z.string().optional(),
    nodeId: z.string().min(1),
    name: z.string().min(1).optional(),
    styles: z.record(z.string(), z.string()).optional(),
  }),
  async execute(snapshot, input) {
    const { path, code } = getTargetFile(snapshot, input.filePath);
    let nextCode = code;

    if (input.name) {
      nextCode = updateNodeNameInCode(nextCode, input.nodeId, input.name);
    }

    if (input.styles && Object.keys(input.styles).length > 0) {
      const normalizedStyles = normalizeStylePatch(input.styles);
      nextCode = updateNodeInCode(nextCode, input.nodeId, normalizedStyles);
    }

    return {
      nodeId: input.nodeId,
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

// 4. nodes.move
export const nodesMoveOperation: Operation<
  {
    filePath?: string;
    nodeId: string;
    newParentId: string;
    index?: number;
  },
  {
    nodeId: string;
    changes: FileChange[];
  }
> = {
  name: 'nodes.move',
  description: 'Move an existing node to a new parent container',
  category: 'nodes',
  kind: 'mutation',
  permit: 'write',
  environment: 'headless',
  ownerTask: 'T07',
  inputSchema: z.object({
    filePath: z.string().optional(),
    nodeId: z.string().min(1),
    newParentId: z.string().min(1),
    index: z.number().int().optional(),
  }),
  async execute(snapshot, input) {
    const { path, code } = getTargetFile(snapshot, input.filePath);
    const nextCode = moveNodeInCode(code, input.nodeId, input.newParentId, undefined, input.index);

    return {
      nodeId: input.nodeId,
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

// 5. nodes.reorder
export const nodesReorderOperation: Operation<
  {
    filePath?: string;
    nodeId: string;
    newIndex: number;
  },
  {
    nodeId: string;
    changes: FileChange[];
  }
> = {
  name: 'nodes.reorder',
  description: 'Reorder a sibling node within its parent container',
  category: 'nodes',
  kind: 'mutation',
  permit: 'write',
  environment: 'headless',
  ownerTask: 'T07',
  inputSchema: z.object({
    filePath: z.string().optional(),
    nodeId: z.string().min(1),
    newIndex: z.number().int().nonnegative(),
  }),
  async execute(snapshot, input) {
    const { path, code } = getTargetFile(snapshot, input.filePath);
    const nodes = parseJSXToNodes(code);
    const parentId = nodes.get(input.nodeId)?.parentId || 'root';
    const nextCode = reorderNodeInCode(code, input.nodeId, parentId, input.newIndex);

    return {
      nodeId: input.nodeId,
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

// 6. nodes.duplicate
export const nodesDuplicateOperation: Operation<
  {
    filePath?: string;
    nodeId: string;
  },
  {
    newNodeId: string;
    changes: FileChange[];
  }
> = {
  name: 'nodes.duplicate',
  description: 'Duplicate a node with all its children, generating fresh IDs',
  category: 'nodes',
  kind: 'mutation',
  permit: 'write',
  environment: 'headless',
  ownerTask: 'T07',
  inputSchema: z.object({
    filePath: z.string().optional(),
    nodeId: z.string().min(1),
  }),
  async execute(snapshot, input, context) {
    const { path, code } = getTargetFile(snapshot, input.filePath);
    const nodes = parseJSXToNodes(code);
    const original = nodes.get(input.nodeId);

    if (!original) {
      throw new Error(`NODE_NOT_FOUND: Node "${input.nodeId}" not found to duplicate`);
    }

    const parentId = original.parentId || 'root';
    const newNodeId = context.createId(original.type || 'dup');

    function buildRecursiveDef(node: CanvasNode, newId: string): AddNodeDef {
      const childDefs: AddNodeDef[] = [];
      for (const childId of node.children) {
        const childNode = nodes.get(childId);
        if (childNode) {
          const freshChildId = context.createId(childNode.type || 'child');
          childDefs.push(buildRecursiveDef(childNode, freshChildId));
        }
      }
      return {
        id: newId,
        type: node.type,
        name: `${node.name || node.type} Copy`,
        styles: { ...node.styles },
        attrs: node.attrs ? { ...node.attrs } : undefined,
        textContent: node.textContent,
        children: childDefs.length > 0 ? childDefs : undefined,
      };
    }

    const def = buildRecursiveDef(original, newNodeId);
    const nextCode = addNodeInCode(code, parentId, def);

    return {
      newNodeId,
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

// 7. nodes.wrap
export const nodesWrapOperation: Operation<
  {
    filePath?: string;
    nodeId: string;
    wrapperType?: string;
    wrapperStyles?: Record<string, string>;
  },
  {
    wrapperId: string;
    changes: FileChange[];
  }
> = {
  name: 'nodes.wrap',
  description: 'Wrap an existing node inside a new parent container',
  category: 'nodes',
  kind: 'mutation',
  permit: 'write',
  environment: 'headless',
  ownerTask: 'T07',
  inputSchema: z.object({
    filePath: z.string().optional(),
    nodeId: z.string().min(1),
    wrapperType: z.string().optional().default('div'),
    wrapperStyles: z.record(z.string(), z.string()).optional(),
  }),
  async execute(snapshot, input, context) {
    const { path, code } = getTargetFile(snapshot, input.filePath);
    const nodes = parseJSXToNodes(code);
    const target = nodes.get(input.nodeId);
    if (!target) {
      throw new Error(`NODE_NOT_FOUND: Node "${input.nodeId}" not found`);
    }

    const parentId = target.parentId || 'root';
    const wrapperId = context.createId('wrap');

    const wrapperDef: AddNodeDef = {
      id: wrapperId,
      type: input.wrapperType || 'div',
      name: 'Wrapper',
      styles: input.wrapperStyles || { display: 'flex', flexDirection: 'column' },
    };

    // Step 1: Add wrapper to original parent
    let nextCode = addNodeInCode(code, parentId, wrapperDef);

    // Step 2: Move target node inside wrapper
    nextCode = moveNodeInCode(nextCode, input.nodeId, wrapperId);

    return {
      wrapperId,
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

// 8. nodes.remove
export const nodesRemoveOperation: Operation<
  {
    filePath?: string;
    nodeId: string;
  },
  {
    removedId: string;
    changes: FileChange[];
  }
> = {
  name: 'nodes.remove',
  description: 'Remove a node from JSX source by data-id',
  category: 'nodes',
  kind: 'mutation',
  permit: 'write',
  environment: 'headless',
  ownerTask: 'T07',
  inputSchema: z.object({
    filePath: z.string().optional(),
    nodeId: z.string().min(1),
  }),
  async execute(snapshot, input) {
    const { path, code } = getTargetFile(snapshot, input.filePath);
    const nextCode = removeNodeInCode(code, input.nodeId);

    return {
      removedId: input.nodeId,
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

// Register nodes operations
defaultRegistry.register(nodesGetOperation);
defaultRegistry.register(nodesCreateOperation);
defaultRegistry.register(nodesUpdateOperation);
defaultRegistry.register(nodesMoveOperation);
defaultRegistry.register(nodesReorderOperation);
defaultRegistry.register(nodesDuplicateOperation);
defaultRegistry.register(nodesWrapOperation);
defaultRegistry.register(nodesRemoveOperation);
