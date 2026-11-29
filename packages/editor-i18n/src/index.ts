import type { ReactNode } from 'react';
import en from './locales/en.json';
import uk from './locales/uk.json';

export type EditorLocale = 'en' | 'uk' | 'pseudo';
export type EditorStringKey = keyof typeof en;

const PLACEHOLDER_RE = /(\{[a-zA-Z0-9_]+\})/g;
const PLACEHOLDER_NAME_RE = /^\{([a-zA-Z0-9_]+)\}$/;

const PSEUDO_MAP: Record<string, string> = {
  A: 'Ȧ', B: 'Ɓ', C: 'Ƈ', D: 'Ḓ', E: 'Ḗ', F: 'Ƒ', G: 'Ɠ', H: 'Ħ', I: 'Ī',
  J: 'Ĵ', K: 'Ķ', L: 'Ŀ', M: 'Ḿ', N: 'Ƞ', O: 'Ǿ', P: 'Ƥ', Q: 'Ɋ', R: 'Ř',
  S: 'Ş', T: 'Ŧ', U: 'Ů', V: 'Ṽ', W: 'Ŵ', X: 'Ẋ', Y: 'Ŷ', Z: 'Ž',
  a: 'ȧ', b: 'ƀ', c: 'ƈ', d: 'ḓ', e: 'ḗ', f: 'ƒ', g: 'ɠ', h: 'ħ', i: 'ī',
  j: 'ĵ', k: 'ķ', l: 'ŀ', m: 'ḿ', n: 'ƞ', o: 'ǿ', p: 'ƥ', q: 'ɋ', r: 'ř',
  s: 'ş', t: 'ŧ', u: 'ů', v: 'ṽ', w: 'ŵ', x: 'ẋ', y: 'ŷ', z: 'ž',
};

let currentLocale: EditorLocale = 'en';

function pseudoLocalize(text: string): string {
  let out = '';
  for (const ch of text) {
    out += PSEUDO_MAP[ch] ?? ch;
  }
  return out;
}

function getTemplate(key: EditorStringKey): string {
  const catalog: Record<EditorStringKey, string> =
    currentLocale === 'uk' ? uk : en;
  return catalog[key] ?? en[key];
}

export function getEditorLocale(): EditorLocale {
  return currentLocale;
}

export function setEditorLocale(locale: EditorLocale): void {
  currentLocale = locale;
}

export function t(
  key: EditorStringKey,
  vars?: Record<string, string | number>,
): string {
  const template = getTemplate(key);
  const parts = template.split(PLACEHOLDER_RE);
  const rendered = parts
    .map((segment) => {
      const match = PLACEHOLDER_NAME_RE.exec(segment);
      if (match) {
        const varName = match[1];
        if (vars && Object.prototype.hasOwnProperty.call(vars, varName) && vars[varName] !== undefined) {
          return String(vars[varName]);
        }
        return segment;
      }
      return currentLocale === 'pseudo' ? pseudoLocalize(segment) : segment;
    })
    .join('');

  return currentLocale === 'pseudo' ? `[${rendered}]` : rendered;
}

export function sentenceParts(
  key: EditorStringKey,
  slots: Record<string, ReactNode>,
): ReactNode[] {
  const template = getTemplate(key);
  const segments = template.split(PLACEHOLDER_RE);
  const result: ReactNode[] = [];

  for (const segment of segments) {
    if (!segment) continue;
    const match = PLACEHOLDER_NAME_RE.exec(segment);
    if (match) {
      const slotName = match[1];
      if (Object.prototype.hasOwnProperty.call(slots, slotName) && slots[slotName] !== undefined) {
        result.push(slots[slotName]);
      } else {
        result.push(segment);
      }
    } else {
      result.push(currentLocale === 'pseudo' ? pseudoLocalize(segment) : segment);
    }
  }

  return result;
}
