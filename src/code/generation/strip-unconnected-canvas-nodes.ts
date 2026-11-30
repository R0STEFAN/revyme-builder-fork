// strip-unconnected-canvas-nodes.ts — Strip editor-only, unconnected canvas nodes
// (`const canvasNodes`, unreferenced `data-canvas-node="true"` consts, and
// unconnected `data-canvas-node="true"` siblings in returned JSXFragments) from
// exported / previewed source files while keeping slot-connected `const cn_*` intact.

import * as t from '@babel/types';
import type { NodePath } from '@babel/traverse';
import { parseJSX, traverse } from '@/code/parsing/ast-utils';
import { trace } from '@/shared/debug-trace';
import { escapeRegExp } from '@/shared/regex-utils';

interface SourceRange {
  start: number;
  end: number;
}

function unwrapParens(node: t.Node | null | undefined): t.Node | null | undefined {
  let cur = node;
  while (cur && t.isParenthesizedExpression(cur)) {
    cur = cur.expression;
  }
  return cur;
}

function hasCanvasNodeAttr(el: t.JSXElement): boolean {
  for (const attr of el.openingElement.attributes) {
    if (!t.isJSXAttribute(attr) || !t.isJSXIdentifier(attr.name)) continue;
    if (attr.name.name !== 'data-canvas-node') continue;
    if (!attr.value) return true;
    if (t.isStringLiteral(attr.value)) return attr.value.value === 'true';
    if (t.isJSXExpressionContainer(attr.value)) {
      if (t.isBooleanLiteral(attr.value.expression)) return attr.value.expression.value === true;
      if (t.isStringLiteral(attr.value.expression)) return attr.value.expression.value === 'true';
    }
  }
  return false;
}

function collectDataIdsFromNode(root: t.Node, out: Set<string>): void {
  const visit = (node: unknown): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const n = node as t.Node;
    if (t.isJSXOpeningElement(n)) {
      for (const attr of n.attributes) {
        if (
          t.isJSXAttribute(attr) &&
          t.isJSXIdentifier(attr.name) &&
          attr.name.name === 'data-id' &&
          t.isStringLiteral(attr.value) &&
          attr.value.value
        ) {
          out.add(attr.value.value);
        }
      }
    }
    const keys = (t.VISITOR_KEYS as Record<string, string[]>)[n.type];
    if (!keys) return;
    for (const key of keys) {
      visit((n as unknown as Record<string, unknown>)[key]);
    }
  };
  visit(root);
}

function isReturnedFromFunction(fragPath: NodePath<t.JSXFragment>): boolean {
  let cur: NodePath | null = fragPath.parentPath;
  while (cur && cur.isParenthesizedExpression()) {
    cur = cur.parentPath;
  }
  if (!cur) return false;
  return cur.isReturnStatement() || cur.isArrowFunctionExpression();
}

function expandLineRemoval(code: string, start: number, end: number): SourceRange {
  let s = start;
  let e = end;

  // Trim leading horizontal whitespace if nothing precedes `start` on its line.
  let lineStart = s;
  while (lineStart > 0 && (code[lineStart - 1] === ' ' || code[lineStart - 1] === '\t')) {
    lineStart--;
  }
  const atLineStart = lineStart === 0 || code[lineStart - 1] === '\n' || code[lineStart - 1] === '\r';

  // Trim trailing horizontal whitespace + single newline if nothing follows `end` on its line.
  let lineEnd = e;
  while (lineEnd < code.length && (code[lineEnd] === ' ' || code[lineEnd] === '\t')) {
    lineEnd++;
  }
  const atLineEnd = lineEnd === code.length || code[lineEnd] === '\n' || code[lineEnd] === '\r';

  if (atLineStart && atLineEnd) {
    s = lineStart;
    e = lineEnd;
    if (code[e] === '\r' && code[e + 1] === '\n') e += 2;
    else if (code[e] === '\n' || code[e] === '\r') e += 1;
    // Also collapse an extra leading newline if we're at EOF or preceded by blank line
    while (s > 0 && (code[s - 1] === '\n' || code[s - 1] === '\r') && (s - 1 === 0 || code[s - 2] === '\n' || code[s - 2] === '\r')) {
      if (e === code.length) {
        s--;
      } else {
        break;
      }
    }
  }
  return { start: s, end: e };
}

function mergeAndApplyRemovals(code: string, ranges: SourceRange[]): string {
  if (ranges.length === 0) return code;
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: SourceRange[] = [];
  for (const r of sorted) {
    const prev = merged[merged.length - 1];
    if (prev && r.start <= prev.end) {
      prev.end = Math.max(prev.end, r.end);
    } else {
      merged.push({ start: r.start, end: r.end });
    }
  }
  let out = code;
  for (let i = merged.length - 1; i >= 0; i--) {
    out = out.slice(0, merged[i].start) + out.slice(merged[i].end);
  }
  return out;
}

function stripCssRulesForRemovedIds(code: string, removedIds: Set<string>): string {
  if (removedIds.size === 0) return code;
  const styleBlockRegex = /(<style\b[^>]*>\s*\{[`'])([\s\S]*?)([`']\}\s*<\/style>)/g;
  const idAlternation = Array.from(removedIds).map(escapeRegExp).join('|');
  const ruleLineRe = new RegExp(
    `^[ \\t]*\\[data-id="(?:${idAlternation})"\\][^\\n]*\\{[^\\n]*\\}[ \\t]*(?:\\r?\\n|$)`,
    'gm',
  );
  const emptyMediaRe = /^[ \t]*@media\b[^{]*\{\s*\}[ \t]*(?:\r?\n|$)/gm;

  return code.replace(styleBlockRegex, (full, prefix: string, cssBody: string, suffix: string) => {
    const nextCss = cssBody.replace(ruleLineRe, '').replace(emptyMediaRe, '');
    if (nextCss === cssBody) return full;
    if (nextCss.trim() === '') return '';
    return `${prefix}${nextCss}${suffix}`;
  });
}

function isInsideRanges(pos: number | null | undefined, ranges: SourceRange[]): boolean {
  if (typeof pos !== 'number') return false;
  return ranges.some((r) => pos >= r.start && pos < r.end);
}

/**
 * Remove unconnected canvas nodes (`const canvasNodes`, unreferenced
 * `data-canvas-node="true"` module-level consts, and unconnected
 * `data-canvas-node="true"` siblings inside a component's returned JSXFragment)
 * from exported/previewed source code.
 *
 * Slot-connected canvas nodes (e.g. `const cn_card_1 = ...` referenced in JSX)
 * are preserved untouched.
 */
export function stripUnconnectedCanvasNodesInCode(code: string): string {
  if (!code || (!code.includes('data-canvas-node') && !/\bcanvasNodes\b/.test(code))) {
    return code;
  }

  let ast: t.File | null;
  try {
    ast = parseJSX(code);
  } catch (err) {
    trace.error('strip-unconnected-canvas-nodes:parse-failed', err);
    return code;
  }
  if (!ast) {
    return code;
  }

  interface CandidateBinding {
    name: string;
    stmtPath: NodePath<t.VariableDeclaration>;
    declPath: NodePath<t.VariableDeclarator>;
    range: SourceRange;
    referencePositions: number[];
  }

  const removalRanges: SourceRange[] = [];
  const rawNodeRanges: SourceRange[] = [];
  const removedIds = new Set<string>();
  const candidates: CandidateBinding[] = [];
  const returnedCanvasRanges: SourceRange[] = [];

  traverse(ast, {
    Program(programPath) {
      for (const stmtPath of programPath.get('body')) {
        if (!stmtPath.isVariableDeclaration()) continue;
        for (const declPath of stmtPath.get('declarations')) {
          const idNode = declPath.node.id;
          if (!t.isIdentifier(idNode)) continue;

          const unwrappedInit = unwrapParens(declPath.node.init);
          const isCanvasNodesVar = idNode.name === 'canvasNodes';
          const isCanvasNodeConst = t.isJSXElement(unwrappedInit) && hasCanvasNodeAttr(unwrappedInit);
          if (!isCanvasNodesVar && !isCanvasNodeConst) continue;
          if (typeof declPath.node.start !== 'number' || typeof declPath.node.end !== 'number') continue;

          const binding = programPath.scope.getBinding(idNode.name);
          if (!binding) continue;

          const referencePositions = binding.referencePaths
            .map((ref) => ref.node.start)
            .filter((pos): pos is number => typeof pos === 'number');

          candidates.push({
            name: idNode.name,
            stmtPath,
            declPath,
            range: { start: declPath.node.start, end: declPath.node.end },
            referencePositions,
          });
        }
      }
    },

    JSXFragment(fragPath) {
      if (!isReturnedFromFunction(fragPath)) return;
      const children = fragPath.node.children;
      const elementChildren = children.filter((c): c is t.JSXElement => t.isJSXElement(c));
      if (elementChildren.length < 2) return;

      const canvasChildren = elementChildren.filter((el) => hasCanvasNodeAttr(el));
      const liveChildren = elementChildren.filter((el) => !hasCanvasNodeAttr(el));
      if (canvasChildren.length === 0 || liveChildren.length === 0) return;

      for (const el of canvasChildren) {
        if (typeof el.start !== 'number' || typeof el.end !== 'number') continue;
        collectDataIdsFromNode(el, removedIds);
        const range = { start: el.start, end: el.end };
        returnedCanvasRanges.push(range);
        rawNodeRanges.push(range);
        removalRanges.push(expandLineRemoval(code, el.start, el.end));
      }
    },
  });

  // Fixed-point reachability: a canvas-node binding is LIVE only if it is
  // referenced outside all candidate/canvas ranges, or inside another LIVE
  // candidate (supports arbitrarily deep slot chains `cn_title -> cn_card -> Page`,
  // while pruning disconnected chains `cn_title -> cn_card` not used on the page).
  const candidateRanges = candidates.map((c) => c.range);
  const liveCandidates = new Set<string>();

  for (const cand of candidates) {
    if (cand.name === 'canvasNodes') continue;
    const hasExternalRef = cand.referencePositions.some(
      (pos) => !isInsideRanges(pos, candidateRanges) && !isInsideRanges(pos, returnedCanvasRanges),
    );
    if (hasExternalRef) {
      liveCandidates.add(cand.name);
    }
  }

  let changedLive = true;
  while (changedLive) {
    changedLive = false;
    for (const cand of candidates) {
      if (cand.name === 'canvasNodes' || liveCandidates.has(cand.name)) continue;
      const referencedByLive = cand.referencePositions.some((pos) =>
        candidates.some(
          (owner) =>
            liveCandidates.has(owner.name) &&
            pos >= owner.range.start &&
            pos < owner.range.end,
        ),
      );
      if (referencedByLive) {
        liveCandidates.add(cand.name);
        changedLive = true;
      }
    }
  }

  // Group dead candidates by their parent VariableDeclaration statement
  const deadDeclsByStmt = new Map<NodePath<t.VariableDeclaration>, CandidateBinding[]>();
  for (const cand of candidates) {
    if (liveCandidates.has(cand.name)) continue;
    const list = deadDeclsByStmt.get(cand.stmtPath) ?? [];
    list.push(cand);
    deadDeclsByStmt.set(cand.stmtPath, list);
  }

  for (const [stmtPath, deadList] of deadDeclsByStmt.entries()) {
    const decls = stmtPath.get('declarations');
    if (deadList.length === decls.length && typeof stmtPath.node.start === 'number' && typeof stmtPath.node.end === 'number') {
      collectDataIdsFromNode(stmtPath.node, removedIds);
      rawNodeRanges.push({ start: stmtPath.node.start, end: stmtPath.node.end });
      removalRanges.push(expandLineRemoval(code, stmtPath.node.start, stmtPath.node.end));
    } else {
      const deadSet = new Set(deadList.map((d) => d.declPath.node));
      for (let di = 0; di < decls.length; di++) {
        const declNode = decls[di].node;
        if (!deadSet.has(declNode)) continue;
        if (typeof declNode.start !== 'number' || typeof declNode.end !== 'number') continue;
        collectDataIdsFromNode(declNode, removedIds);
        rawNodeRanges.push({ start: declNode.start, end: declNode.end });
        let s = declNode.start;
        let e = declNode.end;
        if (di < decls.length - 1) {
          const nextComma = code.indexOf(',', e);
          if (nextComma !== -1) {
            e = nextComma + 1;
            while (e < code.length && code[e] === ' ') e++;
          }
        } else {
          const prevComma = code.lastIndexOf(',', s);
          if (prevComma !== -1) s = prevComma;
        }
        removalRanges.push({ start: s, end: e });
      }
    }
  }

  if (removalRanges.length === 0) {
    return code;
  }

  // Prune import specifiers whose ONLY remaining references were inside the removed subtrees.
  traverse(ast, {
    Program(programPath) {
      for (const stmtPath of programPath.get('body')) {
        if (!stmtPath.isImportDeclaration()) continue;
        const specPaths = stmtPath.get('specifiers');
        if (specPaths.length === 0) continue; // preserve side-effect imports

        const orphanedSpecs: NodePath[] = [];
        for (const specPath of specPaths) {
          const localName = specPath.node.local.name;
          const binding = programPath.scope.getBinding(localName);
          if (!binding) continue;
          const refs = binding.referencePaths;
          if (refs.length === 0) continue; // already unused before us — leave untouched
          const allRefsRemoved = refs.every((ref) => isInsideRanges(ref.node.start, rawNodeRanges));
          if (allRefsRemoved) {
            orphanedSpecs.push(specPath);
          }
        }

        if (orphanedSpecs.length === 0) continue;

        if (
          orphanedSpecs.length === specPaths.length &&
          typeof stmtPath.node.start === 'number' &&
          typeof stmtPath.node.end === 'number'
        ) {
          removalRanges.push(expandLineRemoval(code, stmtPath.node.start, stmtPath.node.end));
        } else {
          const orphanedSet = new Set(orphanedSpecs.map((sp) => sp.node));
          const namedSpecs = specPaths.filter((sp) => sp.isImportSpecifier());
          const defaultSpec = specPaths.find((sp) => sp.isImportDefaultSpecifier());
          const allNamedOrphaned = namedSpecs.length > 0 && namedSpecs.every((sp) => orphanedSet.has(sp.node));

          if (allNamedOrphaned && defaultSpec && !orphanedSet.has(defaultSpec.node) && typeof defaultSpec.node.end === 'number') {
            // `import Default, { A, B } from '...'` where all named specifiers are orphaned → `import Default from '...'`
            const closeBraceIdx = code.indexOf('}', namedSpecs[namedSpecs.length - 1].node.end ?? defaultSpec.node.end);
            if (closeBraceIdx !== -1) {
              removalRanges.push({ start: defaultSpec.node.end, end: closeBraceIdx + 1 });
              continue;
            }
          }

          for (const specPath of orphanedSpecs) {
            const specNode = specPath.node;
            if (typeof specNode.start !== 'number' || typeof specNode.end !== 'number') continue;
            // Remove specifier together with its adjacent comma/space inside named import braces
            let s = specNode.start;
            let e = specNode.end;
            let after = e;
            while (after < code.length && (code[after] === ' ' || code[after] === '\t')) after++;
            if (code[after] === ',') {
              e = after + 1;
              while (e < code.length && code[e] === ' ') e++;
            } else {
              let before = s;
              while (before > 0 && (code[before - 1] === ' ' || code[before - 1] === '\t')) before--;
              if (before > 0 && code[before - 1] === ',') {
                s = before - 1;
              }
            }
            removalRanges.push({ start: s, end: e });
          }
        }
      }
    },
  });

  let nextCode = mergeAndApplyRemovals(code, removalRanges);
  nextCode = stripCssRulesForRemovedIds(nextCode, removedIds);

  if (nextCode !== code) {
    trace.action('export:strip-unconnected-canvas-nodes', {
      removedCount: rawNodeRanges.length,
      removedDataIds: [...removedIds],
    });
  }

  return nextCode;
}
