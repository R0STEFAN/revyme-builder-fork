// cms-gen.ts — CMS collection code generation.
// Pure functions: code string in → code string out.
// Handles collection list creation, field binding/unbinding, and filter/sort/limit config.

import { trace } from '@/shared/debug-trace';
import { escapeJsxText } from '@/code/parsing/rich-text-runs';
import { findTagClose, findMatchingCloseTagIndex, findStyleObjectEnd, insertAfterLastImportLine, ensureNamedImport, stripTagAttrBalanced, readTagAttrRaw, findJSXDataIdIndex } from './generator-utils';
import type { FilterGroup, SortConfig } from '@/shared/types';

// ─── Helpers ────────────────────────────────────────────────────────────────

/**
 * Find the JSX opening tag for an element by data-id.
 * Returns the index of `<` for the opening tag, or -1 if not found.
 * Skips CSS selectors like [data-id="..."] in <style> blocks.
 */
export function findJSXElementByDataId(code: string, nodeId: string): number {
  const idIdx = findJSXDataIdIndex(code, nodeId);
  if (idIdx === -1) return -1;
  return code.lastIndexOf('<', idIdx);
}

/**
 * Find the matching closing tag for an element starting at `openTagStart`.
 * Returns the end index (after `</tag>`), or -1 if not found.
 */
export function findClosingTag(code: string, openTagStart: number): { tagStart: number; contentStart: number; closeTagStart: number; closeTagEnd: number } | null {
  if (openTagStart === -1) return null;
  // Extract tag name
  const tagMatch = code.slice(openTagStart + 1).match(/^(\w[\w.-]*)/);
  if (!tagMatch) return null;
  const tagName = tagMatch[1];

  // Find end of opening tag
  const openTagEnd = findTagClose(code, openTagStart + 1);
  if (openTagEnd === -1) return null;

  // Self-closing?
  if (code[openTagEnd - 1] === '/') {
    return {
      tagStart: openTagStart,
      contentStart: openTagEnd,
      closeTagStart: openTagEnd,
      closeTagEnd: openTagEnd,
    };
  }

  const contentStart = openTagEnd + 1;

  // Find matching closing tag (handle nesting + self-closing same-tag
  // children) — shared depth matcher from generator-utils.
  const closeTagStart = findMatchingCloseTagIndex(code, tagName, contentStart);
  if (closeTagStart === -1) return null;
  return {
    tagStart: openTagStart,
    contentStart,
    closeTagStart,
    closeTagEnd: closeTagStart + `</${tagName}>`.length,
  };
}

/**
 * Ensure an import line exists at the top of the code.
 * Adds `import <slug> from '@/cms/<slug>.json'` if not already present.
 */
function ensureCmsImport(code: string, slug: string): string {
  const importPath = `@/cms/${slug}.json`;
  if (code.includes(importPath)) return code;
  const importLine = `import ${slug} from '${importPath}';`;
  // Insert after last existing import; no imports at all → at the very top.
  return insertAfterLastImportLine(code, importLine) ?? (importLine + '\n' + code);
}

// ─── Filter/Sort/Limit Code Generation ──────────────────────────────────────

// A date-only string from the date picker: "2026-06-15". When a filter value
// looks like this, the field is compared by its CALENDAR DAY only — `_createdAt`
// /`_updatedAt` hold a full ISO timestamp ("2026-06-15T20:32:00.000Z"), so a
// plain `item._createdAt === "2026-06-15"` would NEVER match. `String(x).slice(0,10)`
// normalizes both a full timestamp and a date-only user field to "YYYY-MM-DD",
// which also lexically compares chronologically for gt/lt/between.
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const isDateVal = (v: any): boolean => typeof v === 'string' && DATE_ONLY_RE.test(v);

/**
 * Infer the referenced CMS collection slug from a relation field name.
 * e.g. "categoriesM2m" -> "categories", "placements_m2m" -> "placements", "category" -> "categories".
 */
export function inferReferencedCollectionSlug(fieldName: string): string {
  if (!fieldName) return '';
  const root = fieldName.includes('.') ? fieldName.split('.')[0] : fieldName;
  const stripped = root.replace(/(?:M2m|_m2m|M2o|_m2o|Ids?|_ids?)$/i, '');
  if (stripped.endsWith('y')) {
    return stripped.slice(0, -1) + 'ies';
  }
  if (!stripped.endsWith('s')) {
    return stripped + 's';
  }
  return stripped;
}

export function buildFilterExpression(fg: FilterGroup, itemParam = 'item'): string {
  const conditions = fg.filters.map(f => {
    const isDeep = f.field.includes('.');
    const rootField = isDeep ? f.field.split('.')[0] : f.field;
    const subPath = isDeep ? f.field.split('.').slice(1).join('?.') : '';
    const refSlug = isDeep ? inferReferencedCollectionSlug(rootField) : '';

    // A component prop or enclosing item field is an exact predicate, including an empty value.
    if (f.valueSource === 'variable') {
      if (!f.valueVar || !/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(f.valueVar) || !/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(f.field)) throw new Error('CMS_FILTER_VARIABLE_INVALID');
      const lhs = `${itemParam}.${f.field}`;
      if (f.operator === 'equals') return `${lhs} === ${f.valueVar}`;
      if (f.operator === 'not_equals') return `${lhs} !== ${f.valueVar}`;
      if (f.operator === 'in') return `(Array.isArray(${f.valueVar}) && ${f.valueVar}.includes(${lhs}))`;
      if (f.operator === 'not_in') return `!(Array.isArray(${f.valueVar}) && ${f.valueVar}.includes(${lhs}))`;
      throw new Error(`CMS_FILTER_VARIABLE_OPERATOR_UNSUPPORTED: ${f.operator}`);
    }

    // Dynamic value (Phase 4) — the predicate reads a page variable (search input /
    // date picker) at runtime, with an empty-guard so a blank input matches all.
    if (f.valueSource === 'searchField' && f.valueVar) {
      if (isDeep && refSlug) {
        return `(${f.valueVar} === '' || (Array.isArray(${itemParam}.${rootField}) ? ${itemParam}.${rootField}.some((x: any) => { if (typeof x === 'object' && x !== null) return String(x?.${subPath}).toLowerCase().includes(${f.valueVar}.toLowerCase()) || JSON.stringify(x).toLowerCase().includes(${f.valueVar}.toLowerCase()); const str = String(x).toLowerCase(); if (str.includes(${f.valueVar}.toLowerCase())) return true; const found = (typeof ${refSlug} !== 'undefined' ? ${refSlug} : []).find((c: any) => String(c._id).toLowerCase() === str || String(c.id).toLowerCase() === str || String(c.slug).toLowerCase() === str || String(c._slug).toLowerCase() === str); return found ? String(found?.${subPath} ?? found?.slug ?? found?.name).toLowerCase().includes(${f.valueVar}.toLowerCase()) : false; }) : (typeof ${itemParam}.${rootField} === 'object' && ${itemParam}.${rootField} !== null ? String(${itemParam}.${rootField}?.${subPath}).toLowerCase().includes(${f.valueVar}.toLowerCase()) : (typeof ${refSlug} !== 'undefined' ? ${refSlug} : []).some((c: any) => (String(c._id) === String(${itemParam}.${rootField}) || String(c.id) === String(${itemParam}.${rootField})) && String(c?.${subPath} ?? c?.slug).toLowerCase().includes(${f.valueVar}.toLowerCase())))))`;
      }
      return `(${f.valueVar} === '' || (Array.isArray(${itemParam}.${rootField}) ? JSON.stringify(${itemParam}.${rootField}).toLowerCase().includes(${f.valueVar}.toLowerCase()) : String(${itemParam}.${f.field}).toLowerCase().includes(${f.valueVar}.toLowerCase())))`;
    }
    if (f.valueSource === 'dateField' && f.valueVar) {
      return `(!${f.valueVar} || ${itemParam}.${f.field} >= ${f.valueVar})`;
    }
    if (f.valueSource === 'routeParam' && f.valueVar) {
      if (f.operator === 'contains') {
        if (isDeep && refSlug) {
          return `(!params?.${f.valueVar} || (Array.isArray(${itemParam}.${rootField}) ? ${itemParam}.${rootField}.some((x: any) => { if (typeof x === 'object' && x !== null) return String(x?.${subPath}).toLowerCase().includes(String(params.${f.valueVar}).toLowerCase()) || JSON.stringify(x).toLowerCase().includes(String(params.${f.valueVar}).toLowerCase()); const str = String(x).toLowerCase(); if (str.includes(String(params.${f.valueVar}).toLowerCase())) return true; const found = (typeof ${refSlug} !== 'undefined' ? ${refSlug} : []).find((c: any) => String(c._id).toLowerCase() === str || String(c.id).toLowerCase() === str || String(c.slug).toLowerCase() === str || String(c._slug).toLowerCase() === str); return found ? String(found?.${subPath} ?? found?.slug ?? found?.name).toLowerCase().includes(String(params.${f.valueVar}).toLowerCase()) : false; }) : (typeof ${itemParam}.${rootField} === 'object' && ${itemParam}.${rootField} !== null ? String(${itemParam}.${rootField}?.${subPath}).toLowerCase().includes(String(params.${f.valueVar}).toLowerCase()) : (typeof ${refSlug} !== 'undefined' ? ${refSlug} : []).some((c: any) => (String(c._id) === String(${itemParam}.${rootField}) || String(c.id) === String(${itemParam}.${rootField})) && String(c?.${subPath} ?? c?.slug).toLowerCase().includes(String(params.${f.valueVar}).toLowerCase())))))`;
        }
        return `(!params?.${f.valueVar} || (Array.isArray(${itemParam}.${rootField}) ? JSON.stringify(${itemParam}.${rootField}).toLowerCase().includes(String(params.${f.valueVar}).toLowerCase()) : (typeof ${itemParam}.${f.field} === 'object' && ${itemParam}.${f.field} !== null ? JSON.stringify(${itemParam}.${f.field}).toLowerCase().includes(String(params.${f.valueVar}).toLowerCase()) : String(${itemParam}.${f.field}).toLowerCase().includes(String(params.${f.valueVar}).toLowerCase()))))`;
      }
      if (f.operator === 'not_equals') {
        if (isDeep && refSlug) {
          return `(!params?.${f.valueVar} || !(Array.isArray(${itemParam}.${rootField}) ? ${itemParam}.${rootField}.some((x: any) => { if (typeof x === 'object' && x !== null) return String(x?.${subPath}).toLowerCase() === String(params.${f.valueVar}).toLowerCase(); const str = String(x).toLowerCase(); if (str === String(params.${f.valueVar}).toLowerCase()) return true; const found = (typeof ${refSlug} !== 'undefined' ? ${refSlug} : []).find((c: any) => String(c._id).toLowerCase() === str || String(c.id).toLowerCase() === str || String(c.slug).toLowerCase() === str || String(c._slug).toLowerCase() === str); return found ? String(found?.${subPath} ?? found?.slug ?? found?.name).toLowerCase() === String(params.${f.valueVar}).toLowerCase() : false; }) : (typeof ${itemParam}.${rootField} === 'object' && ${itemParam}.${rootField} !== null ? String(${itemParam}.${rootField}?.${subPath}).toLowerCase() === String(params.${f.valueVar}).toLowerCase() : (${itemParam}.${rootField} != null && (typeof ${refSlug} !== 'undefined' ? ${refSlug} : []).some((c: any) => (String(c._id) === String(${itemParam}.${rootField}) || String(c.id) === String(${itemParam}.${rootField})) && String(c?.${subPath} ?? c?.slug).toLowerCase() === String(params.${f.valueVar}).toLowerCase())))))`;
        }
        return `(!params?.${f.valueVar} || (Array.isArray(${itemParam}.${f.field}) ? !${itemParam}.${f.field}.some((x: any) => (typeof x === 'object' ? (x?.slug === params.${f.valueVar} || String(x?.id) === String(params.${f.valueVar}) || x?._slug === params.${f.valueVar} || String(x?.name).toLowerCase() === String(params.${f.valueVar}).toLowerCase()) : String(x).toLowerCase() === String(params.${f.valueVar}).toLowerCase())) : (typeof ${itemParam}.${f.field} === 'object' && ${itemParam}.${f.field} !== null ? (${itemParam}.${f.field}?.slug !== params.${f.valueVar} && String(${itemParam}.${f.field}?.id) !== String(params.${f.valueVar}) && ${itemParam}.${f.field}?._slug !== params.${f.valueVar} && String(${itemParam}.${f.field}?.name).toLowerCase() !== String(params.${f.valueVar}).toLowerCase()) : String(${itemParam}.${f.field}).toLowerCase() !== String(params.${f.valueVar}).toLowerCase())))`;
      }
      if (isDeep && refSlug) {
        return `(!params?.${f.valueVar} || (Array.isArray(${itemParam}.${rootField}) ? ${itemParam}.${rootField}.some((x: any) => { if (typeof x === 'object' && x !== null) return String(x?.${subPath}).toLowerCase() === String(params.${f.valueVar}).toLowerCase(); const str = String(x).toLowerCase(); if (str === String(params.${f.valueVar}).toLowerCase()) return true; const found = (typeof ${refSlug} !== 'undefined' ? ${refSlug} : []).find((c: any) => String(c._id).toLowerCase() === str || String(c.id).toLowerCase() === str || String(c.slug).toLowerCase() === str || String(c._slug).toLowerCase() === str); return found ? String(found?.${subPath} ?? found?.slug ?? found?.name).toLowerCase() === String(params.${f.valueVar}).toLowerCase() : false; }) : (typeof ${itemParam}.${rootField} === 'object' && ${itemParam}.${rootField} !== null ? String(${itemParam}.${rootField}?.${subPath}).toLowerCase() === String(params.${f.valueVar}).toLowerCase() : (${itemParam}.${rootField} != null && (typeof ${refSlug} !== 'undefined' ? ${refSlug} : []).some((c: any) => (String(c._id) === String(${itemParam}.${rootField}) || String(c.id) === String(${itemParam}.${rootField})) && String(c?.${subPath} ?? c?.slug).toLowerCase() === String(params.${f.valueVar}).toLowerCase())))))`;
      }
      const isSlugField = f.field === 'slug' || f.field === '_slug' || f.field === 'id';
      const slugFallback = isSlugField
        ? ` || (String(${itemParam}.slug || ${itemParam}._slug).toLowerCase() === String(params.${f.valueVar}).toLowerCase())`
        : '';
      return `(!params?.${f.valueVar} || (Array.isArray(${itemParam}.${f.field}) ? ${itemParam}.${f.field}.some((x: any) => (typeof x === 'object' ? (x?.slug === params.${f.valueVar} || String(x?.id) === String(params.${f.valueVar}) || x?._slug === params.${f.valueVar} || String(x?.name).toLowerCase() === String(params.${f.valueVar}).toLowerCase()) : String(x).toLowerCase() === String(params.${f.valueVar}).toLowerCase())) : (typeof ${itemParam}.${f.field} === 'object' && ${itemParam}.${f.field} !== null ? (${itemParam}.${f.field}?.slug === params.${f.valueVar} || String(${itemParam}.${f.field}?.id) === String(params.${f.valueVar}) || ${itemParam}.${f.field}?._slug === params.${f.valueVar} || String(${itemParam}.${f.field}?.name).toLowerCase() === String(params.${f.valueVar}).toLowerCase()) : (String(${itemParam}.${f.field}).toLowerCase() === String(params.${f.valueVar}).toLowerCase()${slugFallback}))))`;
    }
    // Date-aware LHS for comparison operators (see DATE_ONLY_RE note above).
    const dateCmp = isDateVal(f.value) || (Array.isArray(f.value) && (isDateVal(f.value[0]) || isDateVal(f.value[1])));
    const lhs = dateCmp ? `String(${itemParam}.${f.field}).slice(0, 10)` : `${itemParam}.${f.field}`;
    switch (f.operator) {
      case 'equals':
        if (isDeep && refSlug) {
          return `(Array.isArray(${itemParam}.${rootField}) ? ${itemParam}.${rootField}.some((x: any) => { if (typeof x === 'object' && x !== null) return String(x?.${subPath}).toLowerCase() === String(${JSON.stringify(f.value)}).toLowerCase(); const str = String(x).toLowerCase(); if (str === String(${JSON.stringify(f.value)}).toLowerCase()) return true; const found = (typeof ${refSlug} !== 'undefined' ? ${refSlug} : []).find((c: any) => String(c._id).toLowerCase() === str || String(c.id).toLowerCase() === str || String(c.slug).toLowerCase() === str || String(c._slug).toLowerCase() === str); return found ? String(found?.${subPath} ?? found?.slug ?? found?.name).toLowerCase() === String(${JSON.stringify(f.value)}).toLowerCase() : false; }) : (typeof ${itemParam}.${rootField} === 'object' && ${itemParam}.${rootField} !== null ? String(${itemParam}.${rootField}?.${subPath}).toLowerCase() === String(${JSON.stringify(f.value)}).toLowerCase() : (${itemParam}.${rootField} != null && (typeof ${refSlug} !== 'undefined' ? ${refSlug} : []).some((c: any) => (String(c._id) === String(${itemParam}.${rootField}) || String(c.id) === String(${itemParam}.${rootField})) && String(c?.${subPath} ?? c?.slug).toLowerCase() === String(${JSON.stringify(f.value)}).toLowerCase()))))`;
        }
        if (/(?:M2m|_m2m|tags|Ids?|_ids?)$/i.test(f.field)) {
          return `(Array.isArray(${itemParam}.${f.field}) ? ${itemParam}.${f.field}.some((x: any) => typeof x === 'object' && x !== null ? (String(x._id) === String(${JSON.stringify(f.value)}) || String(x.id) === String(${JSON.stringify(f.value)}) || String(x.slug).toLowerCase() === String(${JSON.stringify(f.value)}).toLowerCase() || String(x._slug).toLowerCase() === String(${JSON.stringify(f.value)}).toLowerCase() || String(x.name).toLowerCase() === String(${JSON.stringify(f.value)}).toLowerCase()) : String(x).toLowerCase() === String(${JSON.stringify(f.value)}).toLowerCase()) : String(${itemParam}.${f.field}) === String(${JSON.stringify(f.value)}))`;
        }
        return `${lhs} === ${JSON.stringify(f.value)}`;
      case 'not_equals':
        if (isDeep && refSlug) {
          return `!(Array.isArray(${itemParam}.${rootField}) ? ${itemParam}.${rootField}.some((x: any) => { if (typeof x === 'object' && x !== null) return String(x?.${subPath}).toLowerCase() === String(${JSON.stringify(f.value)}).toLowerCase(); const str = String(x).toLowerCase(); if (str === String(${JSON.stringify(f.value)}).toLowerCase()) return true; const found = (typeof ${refSlug} !== 'undefined' ? ${refSlug} : []).find((c: any) => String(c._id).toLowerCase() === str || String(c.id).toLowerCase() === str || String(c.slug).toLowerCase() === str || String(c._slug).toLowerCase() === str); return found ? String(found?.${subPath} ?? found?.slug ?? found?.name).toLowerCase() === String(${JSON.stringify(f.value)}).toLowerCase() : false; }) : (typeof ${itemParam}.${rootField} === 'object' && ${itemParam}.${rootField} !== null ? String(${itemParam}.${rootField}?.${subPath}).toLowerCase() === String(${JSON.stringify(f.value)}).toLowerCase() : (${itemParam}.${rootField} != null && (typeof ${refSlug} !== 'undefined' ? ${refSlug} : []).some((c: any) => (String(c._id) === String(${itemParam}.${rootField}) || String(c.id) === String(${itemParam}.${rootField})) && String(c?.${subPath} ?? c?.slug).toLowerCase() === String(${JSON.stringify(f.value)}).toLowerCase()))))`;
        }
        if (/(?:M2m|_m2m|tags|Ids?|_ids?)$/i.test(f.field)) {
          return `!(Array.isArray(${itemParam}.${f.field}) ? ${itemParam}.${f.field}.some((x: any) => typeof x === 'object' && x !== null ? (String(x._id) === String(${JSON.stringify(f.value)}) || String(x.id) === String(${JSON.stringify(f.value)}) || String(x.slug).toLowerCase() === String(${JSON.stringify(f.value)}).toLowerCase() || String(x._slug).toLowerCase() === String(${JSON.stringify(f.value)}).toLowerCase() || String(x.name).toLowerCase() === String(${JSON.stringify(f.value)}).toLowerCase()) : String(x).toLowerCase() === String(${JSON.stringify(f.value)}).toLowerCase()) : String(${itemParam}.${f.field}) === String(${JSON.stringify(f.value)}))`;
        }
        return `${lhs} !== ${JSON.stringify(f.value)}`;
      case 'contains':
        if (isDeep && refSlug) {
          return `(Array.isArray(${itemParam}.${rootField}) ? ${itemParam}.${rootField}.some((x: any) => { if (typeof x === 'object' && x !== null) return String(x?.${subPath}).toLowerCase().includes(String(${JSON.stringify(f.value)}).toLowerCase()) || JSON.stringify(x).toLowerCase().includes(String(${JSON.stringify(f.value)}).toLowerCase()); const str = String(x).toLowerCase(); if (str.includes(String(${JSON.stringify(f.value)}).toLowerCase())) return true; const found = (typeof ${refSlug} !== 'undefined' ? ${refSlug} : []).find((c: any) => String(c._id).toLowerCase() === str || String(c.id).toLowerCase() === str || String(c.slug).toLowerCase() === str || String(c._slug).toLowerCase() === str); return found ? String(found?.${subPath} ?? found?.slug ?? found?.name).toLowerCase().includes(String(${JSON.stringify(f.value)}).toLowerCase()) : false; }) : (typeof ${itemParam}.${rootField} === 'object' && ${itemParam}.${rootField} !== null ? String(${itemParam}.${rootField}?.${subPath}).toLowerCase().includes(String(${JSON.stringify(f.value)}).toLowerCase()) : (typeof ${refSlug} !== 'undefined' ? ${refSlug} : []).some((c: any) => (String(c._id) === String(${itemParam}.${rootField}) || String(c.id) === String(${itemParam}.${rootField})) && String(c?.${subPath} ?? c?.slug).toLowerCase().includes(String(${JSON.stringify(f.value)}).toLowerCase()))))`;
        }
        return `(Array.isArray(${itemParam}.${rootField}) ? JSON.stringify(${itemParam}.${rootField}).toLowerCase().includes(String(${JSON.stringify(f.value)}).toLowerCase()) : String(${itemParam}.${f.field}).toLowerCase().includes(String(${JSON.stringify(f.value)}).toLowerCase()))`;
      case 'not_contains':
        if (isDeep && refSlug) {
          return `!(Array.isArray(${itemParam}.${rootField}) ? ${itemParam}.${rootField}.some((x: any) => { if (typeof x === 'object' && x !== null) return String(x?.${subPath}).toLowerCase().includes(String(${JSON.stringify(f.value)}).toLowerCase()) || JSON.stringify(x).toLowerCase().includes(String(${JSON.stringify(f.value)}).toLowerCase()); const str = String(x).toLowerCase(); if (str.includes(String(${JSON.stringify(f.value)}).toLowerCase())) return true; const found = (typeof ${refSlug} !== 'undefined' ? ${refSlug} : []).find((c: any) => String(c._id).toLowerCase() === str || String(c.id).toLowerCase() === str || String(c.slug).toLowerCase() === str || String(c._slug).toLowerCase() === str); return found ? String(found?.${subPath} ?? found?.slug ?? found?.name).toLowerCase().includes(String(${JSON.stringify(f.value)}).toLowerCase()) : false; }) : (typeof ${itemParam}.${rootField} === 'object' && ${itemParam}.${rootField} !== null ? String(${itemParam}.${rootField}?.${subPath}).toLowerCase().includes(String(${JSON.stringify(f.value)}).toLowerCase()) : (typeof ${refSlug} !== 'undefined' ? ${refSlug} : []).some((c: any) => (String(c._id) === String(${itemParam}.${rootField}) || String(c.id) === String(${itemParam}.${rootField})) && String(c?.${subPath} ?? c?.slug).toLowerCase().includes(String(${JSON.stringify(f.value)}).toLowerCase()))))`;
        }
        return `!(Array.isArray(${itemParam}.${rootField}) ? JSON.stringify(${itemParam}.${rootField}).toLowerCase().includes(String(${JSON.stringify(f.value)}).toLowerCase()) : String(${itemParam}.${f.field}).toLowerCase().includes(String(${JSON.stringify(f.value)}).toLowerCase()))`;
      case 'gt': return `${lhs} > ${JSON.stringify(f.value)}`;
      case 'gte': return `${lhs} >= ${JSON.stringify(f.value)}`;
      case 'lt': return `${lhs} < ${JSON.stringify(f.value)}`;
      case 'lte': return `${lhs} <= ${JSON.stringify(f.value)}`;
      case 'in': return `${JSON.stringify(f.value)}.includes(${itemParam}.${f.field})`;
      case 'not_in': return `!${JSON.stringify(f.value)}.includes(${itemParam}.${f.field})`;
      case 'exists': return `${itemParam}.${f.field} != null`;
      case 'between': {
        const [lo, hi] = Array.isArray(f.value) ? f.value : [f.value, f.value];
        return `(${lhs} >= ${JSON.stringify(lo)} && ${lhs} <= ${JSON.stringify(hi)})`;
      }
    }
  });

  const joiner = fg.combinator === 'or' ? ' || ' : ' && ';
  return conditions.join(joiner);
}


/** One sort key → a parenthesized 3-branch comparator that returns 0 on a tie so
 *  the next `||`-joined key can break it. asc: `>` ⇒ +1; desc: `>` ⇒ -1. */
export function buildSortKeyExpr(field: string, direction: 'asc' | 'desc'): string {
  const [gt, lt] = direction === 'desc' ? ['-1', '1'] : ['1', '-1'];
  return `(a.${field} > b.${field} ? ${gt} : a.${field} < b.${field} ? ${lt} : 0)`;
}

export function buildChainCode(
  slug: string,
  filterGroup?: FilterGroup,
  sort?: SortConfig | SortConfig[] | null,
  limit?: number,
  /** When set, the chain ends `.slice(0, <paginationVar>)` (pagination's visibleCount
   *  state) INSTEAD of a numeric limit — so editing filter/sort doesn't wipe pagination. */
  paginationVar?: string | null,
  /** Start offset — skip the first N items. `.slice(offset, offset+limit)` (both),
   *  `.slice(offset)` (offset only). Ignored when pagination is on. */
  offset?: number,
  /** Wrap the source in `localizeRows(<slug>, __activeLocale)` so the SOURCE
   *  resolves per-locale CMS field values — on the canvas and on the published
   *  site alike, with no build step. The filter/sort/slice chain stays OUTSIDE
   *  the wrapper so it still operates on whole rows. */
  localized?: boolean,
): string {
  let chain = localized ? `localizeRows(${slug}, __activeLocale)` : slug;

  if (filterGroup && filterGroup.filters.length > 0) {
    const variables = new Set(filterGroup.filters.map(f => f.valueVar?.split('.')[0]));
    let itemParam = 'item';
    for (let suffix = 1; variables.has(itemParam); suffix++) itemParam = suffix === 1 ? 'row' : `row${suffix}`;
    chain += `.filter(${itemParam} => ${buildFilterExpression(filterGroup, itemParam)})`;
  }

  const sortKeys = Array.isArray(sort) ? sort : sort ? [sort] : [];
  if (sortKeys.length > 0) {
    // Imports are shared by every list. filter() already returns a copy;
    // an unfiltered sort must also avoid mutating that shared source array.
    if (!filterGroup?.filters.length) chain += '.slice()';
    const cmp = sortKeys.map(k => buildSortKeyExpr(k.field, k.direction)).join(' || ');
    chain += `.sort((a, b) => ${cmp})`;
  }

  const off = offset && offset > 0 ? offset : 0;
  const hasLimit = limit !== undefined && limit > 0;
  if (paginationVar) {
    chain += `.slice(0, ${paginationVar})`;          // pagination wins over numeric limit
  } else if (off > 0 && hasLimit) {
    chain += `.slice(${off}, ${off + limit!})`;       // end index = offset + count
  } else if (off > 0) {
    chain += `.slice(${off})`;
  } else if (hasLimit) {
    chain += `.slice(0, ${limit})`;
  }

  return chain;
}

/** Deterministic pagination state-var name for a list id — MUST match
 *  cms-pagination-gen.paginationStateVar (kept here to avoid a circular import). */
function paginationVarForId(id: string): string {
  const s = id.replace(/[^a-zA-Z0-9]/g, '');
  return 'vis' + s.charAt(0).toUpperCase() + s.slice(1);
}

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * Create a collection list in code:
 * 1. Add import: import <slug> from '@/cms/<slug>.json'
 * 2. Replace parent's children with {slug.map(item => (<template>))}
 */
export function createCollectionListInCode(
  code: string,
  parentId: string,
  collectionSlug: string,
  templateJSX: string,
  itemVar = 'item',
  templateTargetId?: string,
): string {
  trace.fn('cms-gen:createCollectionList', { parentId, collectionSlug, templateTargetId });
  if (!/^[A-Za-z_$][\w$]*$/.test(itemVar)) throw new Error('Invalid collection iterator');

  // Step 1: Ensure import exists
  let result = ensureCmsImport(code, collectionSlug);
  const collectionVar = new RegExp(`import\\s+([A-Za-z_$][\\w$]*)\\s+from\\s+['"]@/cms/${collectionSlug}\\.json['"]`).exec(result)?.[1] ?? collectionSlug;

  const mapExpr = `\n      {${collectionVar}.map(${itemVar} => (\n        ${templateJSX}\n      ))}\n    `;

  if (templateTargetId) {
    const itemStart = findJSXElementByDataId(result, templateTargetId);
    if (itemStart !== -1) {
      const itemClose = findClosingTag(result, itemStart);
      if (itemClose) {
        result = result.slice(0, itemClose.tagStart) + mapExpr + result.slice(itemClose.closeTagEnd);
        trace.action('cms-gen:createCollectionList:done', { parentId, collectionSlug, templateTargetId });
        return result;
      }
    }
  }

  // Step 2: Find parent element
  const parentStart = findJSXElementByDataId(result, parentId);
  if (parentStart === -1) {
    trace.error('cms-gen:createCollectionList', { message: 'Parent element not found', ...{ parentId } });
    return code;
  }

  const closing = findClosingTag(result, parentStart);
  if (!closing) {
    trace.error('cms-gen:createCollectionList', { message: 'Cannot find closing tag for parent', ...{ parentId } });
    return code;
  }

  // Step 3: Replace children with .map() expression
  result = result.slice(0, closing.contentStart) + mapExpr + result.slice(closing.closeTagStart);

  trace.action('cms-gen:createCollectionList:done', { parentId, collectionSlug });
  return result;
}

/**
 * Bind a field to an element's property. Dispatches to the right rewriter:
 *   'text'                       → child text content {item.fieldName}
 *   'src' | 'href' | 'alt'       → JSX attribute={item.fieldName}
 *   anything else (CSS prop)     → style={{ ...existing, prop: item.fieldName }}
 *
 * The CSS branch is what makes the standard "+" picker work for Fill,
 * Color, Radius, Opacity, etc. — the binding lives inside the existing
 * `style={{ ... }}` object rather than as a separate attribute.
 */
export function bindFieldInCode(
  code: string,
  nodeId: string,
  property: string,
  fieldId: string,
  itemVar: string,
  fieldType?: string,
): string {
  trace.fn('cms-gen:bindField', { nodeId, property, fieldId, itemVar, fieldType });

  if (!property || !property.trim()) {
    trace.error('cms-gen:bindField', { message: 'Empty property', nodeId, fieldId });
    return code;
  }

  if (property === 'text' || property === 'textContent') {
    return bindTextFieldInCode(code, nodeId, fieldId, itemVar);
  }
  if (property === 'src' || property === 'href' || property === 'alt') {
    return bindAttributeFieldInCode(code, nodeId, property, fieldId, itemVar);
  }

  // Fill (`backgroundColor`) accepts both color and image fields. An image
  // field doesn't fit a `background-color: url(...)` slot — CSS would
  // ignore it — so when an image was picked, rewrite the binding to use
  // `backgroundImage: \`url(${item.field})\`` and clear any stale
  // `backgroundColor` entry. Same dispatch applies if other "Fill"-style
  // properties grow image support later.
  if (property === 'backgroundColor' && (fieldType === 'image' || fieldType === 'file')) {
    const cleared = unbindStyleFieldInCode(code, nodeId, 'backgroundColor');
    return bindBackgroundImageFieldInCode(cleared, nodeId, fieldId, itemVar);
  }
  // Binding straight to `backgroundImage` is the same request said plainly.
  // As a generic style binding it produced `backgroundImage: item.cover` — a
  // bare URL where CSS needs `url(...)`, which paints nothing and which the
  // oracle reports as an unreadable member-expression style.
  if (property === 'backgroundImage') {
    return bindBackgroundImageFieldInCode(code, nodeId, fieldId, itemVar);
  }

  // On a React component instance (<ProjectRow />, <ProjectPreviewCard />, etc.),
  // non-placement properties are component props/variables (e.g. `title`, `year`,
  // `image`, `yearColor`), not inline CSS rules on the wrapper.
  const elStart = findJSXElementByDataId(code, nodeId);
  const tagName = elStart !== -1 ? (code.slice(elStart + 1).match(/^([A-Za-z][\w.-]*)/)?.[1] ?? '') : '';
  const isComponentInstance = /^[A-Z]/.test(tagName) && tagName !== 'Link' && tagName !== 'Image' && tagName !== 'MotionLink';
  const INSTANCE_WRAPPER_STYLE_PROPS = new Set([
    'position', 'left', 'top', 'right', 'bottom', 'width', 'height',
    'minWidth', 'maxWidth', 'minHeight', 'maxHeight',
    'margin', 'marginTop', 'marginBottom', 'marginLeft', 'marginRight',
    'flex', 'order', 'alignSelf', 'zIndex', 'opacity', 'display', 'visibility',
  ]);
  if (isComponentInstance && !INSTANCE_WRAPPER_STYLE_PROPS.has(property)) {
    return bindAttributeFieldInCode(code, nodeId, property, fieldId, itemVar);
  }

  return bindStyleFieldInCode(code, nodeId, property, fieldId, itemVar);
}

/** Does THIS node's inline `style={{…}}` declare `styleProp`? Node-scoped on
 *  purpose: the previous whole-file regex saw any other node's `backgroundSize`
 *  and skipped seeding this one, so a CMS-bound image rendered at its natural
 *  size (huge, stretched) while the panel showed "Cover" (2026-09-09). */
export function nodeHasStyleEntry(code: string, nodeId: string, styleProp: string): boolean {
  const elStart = findJSXElementByDataId(code, nodeId);
  if (elStart === -1) return false;
  const openTagEnd = findTagClose(code, elStart + 1);
  if (openTagEnd === -1) return false;
  const tagSlice = code.slice(elStart, openTagEnd + 1);
  const styleOpenMatch = tagSlice.match(/style=\{\{/);
  if (!styleOpenMatch || styleOpenMatch.index === undefined) return false;
  const styleObjStart = elStart + styleOpenMatch.index + 'style={{'.length;
  const objEndCandidate = findStyleObjectEnd(code, styleObjStart);
  const objEnd = objEndCandidate === -1 ? code.length - 1 : objEndCandidate;
  const objBody = code.slice(styleObjStart, objEnd);
  return new RegExp(`(^|[\\s{,])${styleProp}\\s*:`).test(objBody);
}

/** Bind an image field as `backgroundImage: \`url(${item.field})\``. Adds
 *  cover-sized + centered defaults so the image actually shows; the user
 *  can override via the regular Image / Mask controls afterwards. */
function bindBackgroundImageFieldInCode(
  code: string,
  nodeId: string,
  fieldId: string,
  itemVar: string,
): string {
  const urlValue = `\`url(\${${itemVar}.${fieldId}})\``;
  let result = setStyleEntryInCode(code, nodeId, 'backgroundImage', urlValue);
  return seedBoundImageSizing(result, nodeId);
}

/** `backgroundSize: 'cover'` + `backgroundPosition: 'center'` on a node whose own
 *  style lacks them — what every builder image-fill path writes, so a bound image
 *  fits its frame like a picked one. Idempotent; node-scoped. */
export function seedBoundImageSizing(code: string, nodeId: string): string {
  let result = code;
  if (!nodeHasStyleEntry(result, nodeId, 'backgroundSize')) {
    result = setStyleEntryInCode(result, nodeId, 'backgroundSize', `'cover'`);
  }
  if (!nodeHasStyleEntry(result, nodeId, 'backgroundPosition')) {
    result = setStyleEntryInCode(result, nodeId, 'backgroundPosition', `'center'`);
  }
  return result;
}

/** Does the node's own `backgroundImage` entry carry a CMS url() binding —
 *  base form (`\`url(${item.x})\``) OR inside a per-variant / per-viewport
 *  ternary (`v === 'a' ? \`url(${item.y})\` : \`url(${item.x})\``)? Node-scoped
 *  like nodeHasStyleEntry. */
export function nodeHasBoundBackgroundImage(code: string, nodeId: string): boolean {
  const elStart = findJSXElementByDataId(code, nodeId);
  if (elStart === -1) return false;
  const openTagEnd = findTagClose(code, elStart + 1);
  if (openTagEnd === -1) return false;
  const tagSlice = code.slice(elStart, openTagEnd + 1);
  const styleOpenMatch = tagSlice.match(/style=\{\{/);
  if (!styleOpenMatch || styleOpenMatch.index === undefined) return false;
  const styleObjStart = elStart + styleOpenMatch.index + 'style={{'.length;
  const objEndCandidate = findStyleObjectEnd(code, styleObjStart);
  const objEnd = objEndCandidate === -1 ? code.length - 1 : objEndCandidate;
  const objBody = code.slice(styleObjStart, objEnd);
  const keyIdx = objBody.search(/(^|[\s{,])backgroundImage\s*:/);
  if (keyIdx === -1) return false;
  // The value runs to the next top-level `,` / end of object — ternary
  // branches have no top-level commas, so a newline-or-comma bound suffices.
  const value = objBody.slice(keyIdx).split(/,\s*\n|\n\s*\}?$/)[0];
  return value.includes('`url(${');
}

/** LOAD HEAL: every node carrying a CMS image binding
 *  (`backgroundImage: \`url(${item.x})\``, base OR per-variant ternary) without
 *  its own backgroundSize gets the cover/center seed the bind should have
 *  written (files bound while the whole-file check was in place). Returns
 *  the code unchanged when nothing is missing. */
export function healBoundImageSizing(code: string): string {
  if (!code.includes('`url(${')) return code;
  let result = code;
  const ids = new Set<string>();
  for (const m of code.matchAll(/(?<!\[)data-id="([^"]+)"/g)) ids.add(m[1]);
  for (const id of ids) {
    if (!nodeHasBoundBackgroundImage(result, id)) continue;
    result = seedBoundImageSizing(result, id);
  }
  return result;
}

/**
 * Bind a CSS property to a CMS field. Inserts (or replaces) a key inside
 * the element's `style={{ ... }}` object so it reads
 * `style={{ backgroundColor: item.brand }}`.
 *
 * Idempotent: calling twice on the same property+field is a no-op. If the
 * style attribute doesn't exist yet on the element, it's created.
 */
function bindStyleFieldInCode(
  code: string,
  nodeId: string,
  styleProp: string,
  fieldId: string,
  itemVar: string,
): string {
  return setStyleEntryInCode(code, nodeId, styleProp, `${itemVar}.${fieldId}`);
}

/**
 * Lower-level helper: insert / replace a `propName: value` entry inside an
 * element's `style={{ ... }}` object. `value` is any valid JSX expression
 * source — `item.brand`, `'cover'`, `` `url(${item.cover})` `` — caller
 * is responsible for quoting strings. This is what `bindStyleField`,
 * `bindBackgroundImageField`, and the auto-default writers all share.
 */
export function setStyleEntryInCode(
  code: string,
  nodeId: string,
  styleProp: string,
  value: string,
): string {
  const elStart = findJSXElementByDataId(code, nodeId);
  if (elStart === -1) {
    trace.error('cms-gen:setStyleEntry', { message: 'Element not found', nodeId });
    return code;
  }

  const openTagEnd = findTagClose(code, elStart + 1);
  if (openTagEnd === -1) {
    trace.error('cms-gen:setStyleEntry', { message: 'Cannot find tag close', nodeId });
    return code;
  }

  const tagSlice = code.slice(elStart, openTagEnd + 1);

  const styleOpenMatch = tagSlice.match(/style=\{\{/);
  if (!styleOpenMatch || styleOpenMatch.index === undefined) {
    const insertIdx = tagSlice.length - 1;
    const closingChar = tagSlice[insertIdx];
    const styleAttr = ` style={{ ${styleProp}: ${value} }}`;
    let newTagSlice: string;
    if (closingChar === '>' && tagSlice[insertIdx - 1] === '/') {
      newTagSlice = tagSlice.slice(0, insertIdx - 1) + styleAttr + ' />';
    } else {
      newTagSlice = tagSlice.slice(0, insertIdx) + styleAttr + '>';
    }
    return code.slice(0, elStart) + newTagSlice + code.slice(elStart + tagSlice.length);
  }

  const styleObjStart = elStart + styleOpenMatch.index + 'style={{'.length;
  // Index of the inner closing `}`; unbalanced → last char (historic fallout).
  const objEndCandidate = findStyleObjectEnd(code, styleObjStart);
  const objEnd = objEndCandidate === -1 ? code.length - 1 : objEndCandidate;

  const objBody = code.slice(styleObjStart, objEnd);
  const keyRegex = new RegExp(`(^|[\\s{,])${styleProp}\\s*:\\s*(?:'[^']*'|"[^"]*"|\`[^\`]*\`|\\{[^}]*\\}|[^,}]+)`);
  const newEntry = `${styleProp}: ${value}`;

  let newBody: string;
  if (keyRegex.test(objBody)) {
    newBody = objBody.replace(keyRegex, (_match, lead) => `${lead}${newEntry}`);
  } else {
    // Append to the object — be careful about trailing comma.
    const trimmed = objBody.trimEnd();
    const needsComma = trimmed.length > 0 && !trimmed.endsWith(',') && !trimmed.endsWith('{');
    newBody = (needsComma ? `${objBody}, ` : objBody.endsWith(' ') ? objBody : `${objBody} `) + newEntry;
  }

  trace.action('cms-gen:setStyleEntry:done', { nodeId, styleProp, value });
  return code.slice(0, styleObjStart) + newBody + code.slice(objEnd);
}

/**
 * Bind a text field: replace element's text content with {itemVar.fieldId}
 */
function bindTextFieldInCode(code: string, nodeId: string, fieldId: string, itemVar: string): string {
  const elStart = findJSXElementByDataId(code, nodeId);
  if (elStart === -1) {
    trace.error('cms-gen:bindTextField', { message: 'Element not found', ...{ nodeId } });
    return code;
  }

  const closing = findClosingTag(code, elStart);
  if (!closing) {
    trace.error('cms-gen:bindTextField', { message: 'Cannot find closing tag', ...{ nodeId } });
    return code;
  }

  // Replace content between opening and closing tags
  const binding = `{${itemVar}.${fieldId}}`;
  const result = code.slice(0, closing.contentStart) + binding + code.slice(closing.closeTagStart);

  trace.action('cms-gen:bindTextField:done', { nodeId, fieldId });
  return result;
}

/**
 * Bind an attribute field: replace src="..." with src={itemVar.fieldId}, etc.
 */
function bindAttributeFieldInCode(
  code: string,
  nodeId: string,
  attrName: string,
  fieldId: string,
  itemVar: string,
): string {
  const elStart = findJSXElementByDataId(code, nodeId);
  if (elStart === -1) {
    trace.error('cms-gen:bindAttributeField', { message: 'Element not found', ...{ nodeId } });
    return code;
  }

  const openTagEnd = findTagClose(code, elStart + 1);
  if (openTagEnd === -1) {
    trace.error('cms-gen:bindAttributeField', { message: 'Cannot find tag close', ...{ nodeId } });
    return code;
  }

  const tagSlice = code.slice(elStart, openTagEnd + 1);

  // Match existing attribute with word boundary so e.g. `year` never matches `yearColor`.
  const escapedAttr = attrName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const strAttrRegex = new RegExp(`(?<![A-Za-z0-9_-])${escapedAttr}="[^"]*"`);
  const exprAttrRegex = new RegExp(`(?<![A-Za-z0-9_-])${escapedAttr}=\\{[^}]*\\}`);
  const binding = `${attrName}={${itemVar}.${fieldId}}`;

  let newTagSlice: string;
  if (strAttrRegex.test(tagSlice)) {
    newTagSlice = tagSlice.replace(strAttrRegex, binding);
  } else if (exprAttrRegex.test(tagSlice)) {
    newTagSlice = tagSlice.replace(exprAttrRegex, binding);
  } else {
    // Attribute doesn't exist — add it before the closing >
    const insertIdx = tagSlice.length - 1;
    const closingChar = tagSlice[insertIdx];
    // Handle self-closing: insert before />
    if (closingChar === '>' && tagSlice[insertIdx - 1] === '/') {
      newTagSlice = tagSlice.slice(0, insertIdx - 1) + ` ${binding} />`;
    } else {
      newTagSlice = tagSlice.slice(0, insertIdx) + ` ${binding}>`;
    }
  }

  const result = code.slice(0, elStart) + newTagSlice + code.slice(elStart + tagSlice.length);

  trace.action('cms-gen:bindAttributeField:done', { nodeId, attrName, fieldId });
  return result;
}

/**
 * Unbind a field: replace {item.fieldName} with static text.
 * For text properties: replace expression in content.
 * For attributes: replace expression-bound attribute with static value.
 */
export function unbindFieldInCode(
  code: string,
  nodeId: string,
  property: string,
  staticValue: string,
): string {
  trace.fn('cms-gen:unbindField', { nodeId, property, staticValue });

  if (!property || !property.trim()) {
    trace.error('cms-gen:unbindField', { message: 'Empty property', nodeId });
    return code;
  }
  if (property === 'text' || property === 'textContent') {
    return unbindTextFieldInCode(code, nodeId, staticValue);
  }
  if (property === 'src' || property === 'href' || property === 'alt') {
    return unbindAttributeFieldInCode(code, nodeId, property, staticValue);
  }
  // Fill image binding lives under `backgroundImage` (with sane
  // backgroundSize / backgroundPosition defaults the bind path injected).
  // When the user clicks × on the Fill pill, clean up all three so the
  // element returns to a normal "no fill" state — leaving backgroundSize
  // behind would survive future binds and look weird.
  if (property === 'backgroundColor') {
    let result = unbindStyleFieldInCode(code, nodeId, 'backgroundColor');
    result = unbindStyleFieldInCode(result, nodeId, 'backgroundImage');
    result = unbindStyleFieldInCode(result, nodeId, 'backgroundSize');
    result = unbindStyleFieldInCode(result, nodeId, 'backgroundPosition');
    return result;
  }
  return unbindStyleFieldInCode(code, nodeId, property);
}

/** Remove a CSS style key from `style={{ ... }}`. Used when the user
 *  picks "Unbind Field" on a property that was bound to a CMS field via
 *  the style-object rewriter. */
function unbindStyleFieldInCode(code: string, nodeId: string, styleProp: string): string {
  const elStart = findJSXElementByDataId(code, nodeId);
  if (elStart === -1) return code;
  const openTagEnd = findTagClose(code, elStart + 1);
  if (openTagEnd === -1) return code;

  const tagSlice = code.slice(elStart, openTagEnd + 1);
  const styleOpenMatch = tagSlice.match(/style=\{\{/);
  if (!styleOpenMatch || styleOpenMatch.index === undefined) return code;

  const styleObjStart = elStart + styleOpenMatch.index + 'style={{'.length;
  // Index of the inner closing `}`; unbalanced → last char (historic fallout).
  const objEndCandidate = findStyleObjectEnd(code, styleObjStart);
  const objEnd = objEndCandidate === -1 ? code.length - 1 : objEndCandidate;
  const objBody = code.slice(styleObjStart, objEnd);

  // Match the entry plus the comma + whitespace separator on either side.
  // Value alternatives, in order: backtick template literal (handles
  // `url(${item.cover})` with embedded `${...}` expressions whose `}`
  // would otherwise kill the bare-value fallback), single-quoted,
  // double-quoted, brace-expression, bare. Without the template-literal
  // branch the bare fallback `[^,}]+` stops at the first `}` inside the
  // interpolation and leaves a stray `})\`` behind, breaking the JSX.
  const removeRegex = new RegExp(
    '(?:,\\s*)?' +
    styleProp + '\\s*:\\s*' +
    '(?:`(?:[^\\\\`]|\\\\.|\\$\\{[^}]*\\})*`' +
    '|\'[^\']*\'' +
    '|"[^"]*"' +
    '|\\{[^}]*\\}' +
    '|[^,}]+)' +
    '(?:\\s*,)?',
  );
  const newBody = objBody.replace(removeRegex, (match) => {
    // If we consumed BOTH leading and trailing commas, leave one in.
    if (match.startsWith(',') && match.endsWith(',')) return ',';
    return '';
  });

  trace.action('cms-gen:unbindStyleField:done', { nodeId, styleProp });
  return code.slice(0, styleObjStart) + newBody + code.slice(objEnd);
}

function unbindTextFieldInCode(code: string, nodeId: string, staticValue: string): string {
  const elStart = findJSXElementByDataId(code, nodeId);
  if (elStart === -1) {
    trace.error('cms-gen:unbindTextField', { message: 'Element not found', ...{ nodeId } });
    return code;
  }

  const closing = findClosingTag(code, elStart);
  if (!closing) {
    trace.error('cms-gen:unbindTextField', { message: 'Cannot find closing tag', ...{ nodeId } });
    return code;
  }

  // Replace content (which should be {item.something}) with static text.
  // ESCAPED: the value is a real CMS field — a richtext/textarea body can hold
  // `<`, `>` or braces, and splicing those raw either turns the row's content
  // into live markup or makes the file unparseable. `escapeJsxText` is the same
  // entity escape the detach/copy bake uses, and the parser decodes it back
  // when it reads textContent, so the canvas still shows the original words.
  const result = code.slice(0, closing.contentStart) + escapeJsxText(staticValue) + code.slice(closing.closeTagStart);

  trace.action('cms-gen:unbindTextField:done', { nodeId });
  return result;
}

function unbindAttributeFieldInCode(code: string, nodeId: string, attrName: string, staticValue: string): string {
  const elStart = findJSXElementByDataId(code, nodeId);
  if (elStart === -1) {
    trace.error('cms-gen:unbindAttributeField', { message: 'Element not found', ...{ nodeId } });
    return code;
  }

  const openTagEnd = findTagClose(code, elStart + 1);
  if (openTagEnd === -1) {
    trace.error('cms-gen:unbindAttributeField', { message: 'Cannot find tag close', ...{ nodeId } });
    return code;
  }

  const tagSlice = code.slice(elStart, openTagEnd + 1);
  const rawAttr = readTagAttrRaw(tagSlice, attrName);
  if (!rawAttr || !/=\s*\{/.test(rawAttr)) {
    trace.error('cms-gen:unbindAttributeField', { message: 'No expression binding found', ...{ nodeId, attrName } });
    return code;
  }

  const strippedTag = stripTagAttrBalanced(tagSlice, attrName);
  if (strippedTag === tagSlice) {
    trace.error('cms-gen:unbindAttributeField', { message: 'No expression binding found', ...{ nodeId, attrName } });
    return code;
  }

  let newTagSlice: string;
  if (!staticValue) {
    newTagSlice = strippedTag;
  } else {
    const escapedAttr = staticValue
      .replace(/&/g, '&amp;').replace(/"/g, '&quot;')
      .replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const staticAttr = `${attrName}="${escapedAttr}"`;

    const insertIdx = strippedTag.length - 1;
    const closingChar = strippedTag[insertIdx];
    if (closingChar === '>' && strippedTag[insertIdx - 1] === '/') {
      newTagSlice = strippedTag.slice(0, insertIdx - 1).trimEnd() + ` ${staticAttr} />`;
    } else {
      newTagSlice = strippedTag.slice(0, insertIdx).trimEnd() + ` ${staticAttr}>`;
    }
  }

  const result = code.slice(0, elStart) + newTagSlice + code.slice(elStart + tagSlice.length);
  trace.action('cms-gen:unbindAttributeField:done', { nodeId, attrName });
  return result;
}

/**
 * Update collection list filter/sort/limit in code.
 * Finds the .map() call on the collection variable and inserts/updates
 * .filter()/.sort()/.slice() before .map().
 */
export function updateCollectionListConfigInCode(
  code: string,
  parentId: string,
  filterGroup?: FilterGroup,
  sort?: SortConfig | SortConfig[] | null,
  limit?: number,
  offset?: number,
): string {
  trace.fn('cms-gen:updateCollectionConfig', { parentId, hasFilter: !!filterGroup, hasSort: !!sort, limit, offset });

  // Find the parent element to locate the .map() expression
  const elStart = findJSXElementByDataId(code, parentId);
  if (elStart === -1) {
    trace.error('cms-gen:updateCollectionConfig', { message: 'Parent element not found', ...{ parentId } });
    return code;
  }

  const closing = findClosingTag(code, elStart);
  if (!closing) {
    trace.error('cms-gen:updateCollectionConfig', { message: 'Cannot find closing tag', ...{ parentId } });
    return code;
  }

  // Extract the content between opening and closing tags
  const content = code.slice(closing.contentStart, closing.closeTagStart);

  // Find the .map( call and walk backward to find the slug identifier.
  // Strategy: find `.map(<callback-args> =>` then scan backward past any
  // chained calls (.filter(...), .sort(...), .slice(...)) to the
  // identifier start.
  //
  // Two callback-arg shapes survive in the wild — single-arg `item =>`
  // (the legacy createCollectionListInCode output) and two-arg
  // `(item, idx) =>` (the current bindToCmsCollectionInCode output). The
  // earlier regex only matched the first; ALL filter/sort/limit edits on
  // the new shape silently fell through. Capture either shape, preserve
  // it verbatim on the rewrite.
  const mapCallRegex = new RegExp(COLLECTION_MAP_CALL_RE.source, 'g');
  const mapMatch = mapCallRegex.exec(content);

  if (!mapMatch) {
    trace.error('cms-gen:updateCollectionConfig', { message: 'No .map() expression found in parent', ...{ parentId } });
    return code;
  }

  const callbackParam = mapMatch[1]; // 'item' OR '(item, idx)'
  const mapDotIdx = mapMatch.index; // index of the `.` before `map(`

  // Walk backward from .map( past chained .filter()/.sort()/.slice() to the slug.
  const head = findCollectionChainHead(content, mapDotIdx);
  if (!head) {
    trace.error('cms-gen:updateCollectionConfig', { message: 'Cannot identify collection slug', ...{ parentId } });
    return code;
  }
  const { slugStart, slug } = head;

  // If this list is paginated (data-pagination marker on the opening tag), the chain
  // must keep `.slice(0, <visibleCount>)` — NOT a numeric limit — so editing filter/sort
  // here doesn't wipe pagination's slice.
  const openingTag = code.slice(elStart, closing.contentStart);
  const paginationVar = /data-pagination="/.test(openingTag) ? paginationVarForId(parentId) : null;

  // Build the new chain
  // Preserve the localized head across a Filter/Sort/Limit edit — dropping it
  // would silently un-translate the list.
  const newChain = buildChainCode(slug, filterGroup, sort, limit, paginationVar, offset, head.localized);
  const newChainWithMap = `${newChain}.map(${callbackParam} =>`;

  // Replace from slug start to end of `.map(itemVar =>`
  const oldChainEnd = mapMatch.index + mapMatch[0].length;
  const absoluteStart = closing.contentStart + slugStart;
  const absoluteEnd = closing.contentStart + oldChainEnd;

  let result = code.slice(0, absoluteStart) + newChainWithMap + code.slice(absoluteEnd);

  const hasRouteParamFilter = filterGroup?.filters.some(f => f.valueSource === 'routeParam');
  if (hasRouteParamFilter) {
    result = ensureNamedImport(result, 'next/navigation', ['useParams']);
    if (!/\bconst\s+params\s*=\s*useParams\s*\(\s*\)/.test(result)) {
      result = insertConstIntoEnclosingFn(result, parentId, 'const params = useParams();');
    }
  }

  if (filterGroup && filterGroup.filters.length > 0) {
    for (const f of filterGroup.filters) {
      if (f.field.includes('.')) {
        const root = f.field.split('.')[0];
        const refSlug = inferReferencedCollectionSlug(root);
        if (refSlug) {
          result = ensureCmsImport(result, refSlug);
        }
      }
    }
  }

  // Keep pagination guard (Load More / sentinel) synchronized with the updated filter/sort
  if (paginationVar) {
    const newFilteredHead = buildChainCode(slug, filterGroup, null, undefined, null, offset, head.localized);
    const newGuard = `${paginationVar} < ${newFilteredHead}.length`;
    result = result.replace(
      new RegExp(`(\\{)${paginationVar} < [\\s\\S]*?(&& <LoadMore data-id="loadmore-${parentId}")`),
      `$1${newGuard} $2`,
    );
    result = result.replace(
      new RegExp(`(\\{)${paginationVar} < [\\s\\S]*?(&& <button data-id="loadmore-${parentId}")`),
      `$1${newGuard} $2`,
    );
    const refVar = paginationVar + 'Ref';
    result = result.replace(
      new RegExp(`(\\{)${paginationVar} < [\\s\\S]*?(&& <div ref=\\{${refVar}\\} data-id="sentinel-${parentId}")`),
      `$1${newGuard} $2`,
    );
  }

  trace.action('cms-gen:updateCollectionConfig:done', { parentId, slug });
  return result;
}

/** Insert a const declaration right at the top of the function enclosing parentId. */
export function insertConstIntoEnclosingFn(code: string, parentId: string, decl: string): string {
  const elStart = findJSXElementByDataId(code, parentId);
  if (elStart === -1) return code;
  const re = /function\s+\w+\s*\([^)]*\)\s*\{/g;
  let m: RegExpExecArray | null;
  let braceAt = -1;
  while ((m = re.exec(code))) {
    const b = m.index + m[0].length;
    if (b <= elStart) braceAt = b; else break;
  }
  if (braceAt === -1) return code;
  return code.slice(0, braceAt) + `\n  ${decl}` + code.slice(braceAt);
}

/** Skip whitespace backward and return the index of the first non-whitespace char. */
function skipWhitespaceBackward(str: string, from: number): number {
  while (from >= 0 && /\s/.test(str[from])) from--;
  return from;
}

/** Find the matching opening paren for a closing paren at `closeIdx`. */
function findMatchingParenBackward(str: string, closeIdx: number): number {
  let depth = 0;
  let inString: string | null = null;
  // Simple backward scan — for short chain segments this is sufficient
  for (let i = closeIdx; i >= 0; i--) {
    const ch = str[i];
    // Basic string tracking (simplified for this use case)
    if (inString) {
      if (ch === inString && (i === 0 || str[i - 1] !== '\\')) inString = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = ch;
      continue;
    }
    if (ch === ')') depth++;
    if (ch === '(') { depth--; if (depth === 0) return i; }
  }
  return -1;
}

/** Permissive `.map(<callback>` matcher — captures BOTH the single-arg `item =>`
 *  and two-arg `(item, idx) =>` callback shapes that survive in the wild. */
export const COLLECTION_MAP_CALL_RE = /\.map\(\s*(\(\s*\w+(?:\s*,\s*\w+)?\s*\)|\w+)\s*=>/g;

/** Given a collection-list `content` string and the index of the `.` in `.map(`,
 *  walk BACKWARD past any chained `.filter(...)/.sort(...)/.slice(...)` calls to the
 *  chain-head identifier (the collection slug var). Returns its `[slugStart, slugEnd)`
 *  span (relative to `content`) + the slug text, or null if it can't be identified.
 *  Shared by `updateCollectionListConfigInCode` (rewrite the chain) and
 *  `changeCollectionSourceInCode` (rewrite ONLY the head) so the two never diverge —
 *  the old narrow regex in changeCollectionSource silently failed once any chain
 *  method sat between the slug and `.map(`. */
export function findCollectionChainHead(
  content: string,
  mapDotIdx: number,
): { slugStart: number; slugEnd: number; slug: string; localized: boolean } | null {
  let chainStart = mapDotIdx;
  // Skip past `.methodName(...)` segments (filter/sort/slice) tracking balanced parens.
  while (chainStart > 0) {
    const prevNonSpace = skipWhitespaceBackward(content, chainStart - 1);
    if (prevNonSpace < 0 || content[prevNonSpace] !== ')') break;
    const openParen = findMatchingParenBackward(content, prevNonSpace);
    if (openParen < 0) break;
    const beforeParen = skipWhitespaceBackward(content, openParen - 1);
    if (beforeParen < 0) break;
    let methodStart = beforeParen;
    while (methodStart > 0 && /\w/.test(content[methodStart - 1])) methodStart--;
    if (methodStart <= 0 || content[methodStart - 1] !== '.') break;
    chainStart = methodStart - 1; // position of the dot
  }
  const slugEnd = chainStart;
  // LOCALIZED HEAD: `localizeRows(<slug>, __activeLocale)` (@revyme/runtime).
  // The walk above stops at its closing paren because the callee isn't reached
  // through a dot, so the bare-identifier scan below would find nothing and the
  // whole edit would bail — Filter/Sort would stop working on any localized
  // list. Read the slug out of the call's FIRST ARGUMENT and report the span of
  // the entire call, so a rewrite replaces the wrapper rather than nesting
  // inside it. `localized` tells the caller to put the wrapper back.
  const beforeHead = skipWhitespaceBackward(content, slugEnd - 1);
  if (beforeHead >= 0 && content[beforeHead] === ')') {
    const open = findMatchingParenBackward(content, beforeHead);
    if (open > 0) {
      let calleeStart = open;
      while (calleeStart > 0 && /\w/.test(content[calleeStart - 1])) calleeStart--;
      if (content.slice(calleeStart, open) === 'localizeRows') {
        const arg = content.slice(open + 1, beforeHead).split(',')[0].trim();
        if (/^\w+$/.test(arg)) {
          return { slugStart: calleeStart, slugEnd, slug: arg, localized: true };
        }
      }
    }
  }
  let slugStart = slugEnd;
  while (slugStart > 0 && /\w/.test(content[slugStart - 1])) slugStart--;
  const slug = content.slice(slugStart, slugEnd);
  if (!slug || !/^\w+$/.test(slug)) return null;
  return { slugStart, slugEnd, slug, localized: false };
}

/** Extract the iterator var (first param) from a `.map()` callback-param capture,
 *  e.g. `'item'` from `'item'` or from `'(item, idx)'`. */
export function itemVarFromCallbackParam(param: string): string {
  const m = param.match(/^\(?\s*(\w+)/);
  return m ? m[1] : 'item';
}

/** Return the collection slug SPAN for a list's `.map()` chain, handling BOTH shapes:
 *  the inline chain (`slug.filter().sort().slice()`) AND the responsive-upgraded
 *  `__applyListConfig(slug, cfgVar)` head — findCollectionChainHead returns null on
 *  the latter (its head is the `__applyListConfig` call, not a bare identifier), so
 *  callers that must REWRITE the slug (source change) or READ it (pagination) need
 *  this. Returns `[slugStart, slugEnd)` relative to `content` + the slug text. */
export function extractCollectionSlugSpan(
  content: string,
  mapDotIdx: number,
): { slugStart: number; slugEnd: number; slug: string } | null {
  const applyIdx = content.lastIndexOf('__applyListConfig(', mapDotIdx);
  if (applyIdx >= 0) {
    let s = applyIdx + '__applyListConfig('.length;
    while (s < content.length && /\s/.test(content[s])) s++;
    let e = s;
    while (e < content.length && /\w/.test(content[e])) e++;
    const slug = content.slice(s, e);
    if (slug && /^\w+$/.test(slug)) return { slugStart: s, slugEnd: e, slug };
  }
  return findCollectionChainHead(content, mapDotIdx);
}

/** Slug-only convenience over {@link extractCollectionSlugSpan}. */
export function extractCollectionSlug(content: string, mapDotIdx: number): string | null {
  const span = extractCollectionSlugSpan(content, mapDotIdx);
  return span ? span.slug : null;
}

function stripQueryConfigAttr(tag: string): string {
  let idx = 0;
  const attrName = 'data-query-config';
  while ((idx = tag.indexOf(attrName, idx)) !== -1) {
    if (idx > 0 && !/\s/.test(tag[idx - 1])) {
      idx += attrName.length;
      continue;
    }
    let start = idx;
    while (start > 0 && /\s/.test(tag[start - 1])) start--;

    let after = idx + attrName.length;
    while (after < tag.length && /\s/.test(tag[after])) after++;
    if (after < tag.length && tag[after] === '=') {
      after++; // skip '='
      while (after < tag.length && /\s/.test(tag[after])) after++;
      if (tag[after] === '"' || tag[after] === "'") {
        const quote = tag[after];
        const endQuote = tag.indexOf(quote, after + 1);
        if (endQuote !== -1) {
          tag = tag.slice(0, start) + tag.slice(endQuote + 1);
          idx = start;
          continue;
        }
      } else if (tag[after] === '{') {
        let depth = 0;
        let inString: string | null = null;
        let endBrace = -1;
        for (let i = after; i < tag.length; i++) {
          const ch = tag[i];
          if (inString) {
            if (ch === '\\') { i++; continue; }
            if (ch === inString) inString = null;
          } else if (ch === '"' || ch === "'" || ch === '`') {
            inString = ch;
          } else if (ch === '{') {
            depth++;
          } else if (ch === '}') {
            depth--;
            if (depth === 0) {
              endBrace = i;
              break;
            }
          }
        }
        if (endBrace !== -1) {
          tag = tag.slice(0, start) + tag.slice(endBrace + 1);
          idx = start;
          continue;
        }
      }
    }
    idx += attrName.length;
  }
  return tag;
}

/**
 * Injects, updates, or removes `data-query-config={JSON.stringify(queryConfig)}`
 * on the collection list container element identified by `parentId`.
 */
export function updateCollectionQueryConfig(
  code: string,
  parentId: string,
  queryConfig: import('@/shared/types').CollectionQueryConfig | null,
): string {
  const elStart = findJSXElementByDataId(code, parentId);
  if (elStart === -1) return code;

  const tagClose = findTagClose(code, elStart + 1);
  if (tagClose === -1) return code;

  const openingTag = code.slice(elStart, tagClose);
  // Strip existing data-query-config
  const cleanedOpening = stripQueryConfigAttr(openingTag);

  let newOpening = cleanedOpening;
  if (queryConfig && queryConfig.params && queryConfig.params.length > 0) {
    const configJson = JSON.stringify(queryConfig);
    newOpening += ` data-query-config={JSON.stringify(${configJson})}`;
  }

  trace.action('cms-gen:updateCollectionQueryConfig', { parentId, hasConfig: !!queryConfig });
  return code.slice(0, elStart) + newOpening + code.slice(tagClose);
}
