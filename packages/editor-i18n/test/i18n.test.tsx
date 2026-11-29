import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { projectFS } from '@/code/project/project-fs';
import {
  getEditorLocale,
  sentenceParts,
  setEditorLocale,
  t,
} from '../src/index';
import {
  getEditorLocale as aliasGetEditorLocale,
  sentenceParts as aliasSentenceParts,
  setEditorLocale as aliasSetEditorLocale,
  t as aliasT,
} from '@revyme/editor-i18n';

afterEach(() => {
  setEditorLocale('en');
});

describe('@revyme/editor-i18n', () => {
  it('interpolates en/uk strings, supports pseudo mode, and preserves slot order via sentenceParts', () => {
    setEditorLocale('en');
    expect(t('agent.status.waiting', { target: 'Button' })).toContain('Button');
    setEditorLocale('pseudo');
    expect(t('agent.status.waiting', { target: 'Button' })).toMatch(/^\[.*\]$/);
    setEditorLocale('uk');
    const parts = sentenceParts('agent.status.waiting', {
      target: <strong key="t">Button</strong>,
    });
    expect(parts.length).toBeGreaterThan(1);
  });

  it('tracks active locale via getEditorLocale and setEditorLocale', () => {
    expect(getEditorLocale()).toBe('en');
    setEditorLocale('uk');
    expect(getEditorLocale()).toBe('uk');
    setEditorLocale('pseudo');
    expect(getEditorLocale()).toBe('pseudo');
  });

  it('keeps interpolated variables readable while pseudo-localizing static template text', () => {
    setEditorLocale('pseudo');
    const rendered = t('agent.status.waiting', { target: 'Button' });
    expect(rendered).toMatch(/^\[.*Button.*\]$/);
    expect(rendered).not.toBe('[Waiting on Button...]');
  });

  it('preserves exact placeholder order for multiple slots across en, uk, and pseudo', () => {
    const targetNode = <strong key="target">Header</strong>;
    const agentNode = <em key="agent">Planner</em>;

    setEditorLocale('en');
    const enParts = sentenceParts('agent.status.assigned', {
      target: targetNode,
      agent: agentNode,
    });
    expect(enParts).toEqual(['Assigned ', targetNode, ' to ', agentNode]);

    setEditorLocale('uk');
    const ukParts = sentenceParts('agent.status.assigned', {
      target: targetNode,
      agent: agentNode,
    });
    // Ukrainian template places {agent} before {target}
    expect(ukParts).toEqual([agentNode, ' призначено ', targetNode]);

    setEditorLocale('pseudo');
    const pseudoParts = sentenceParts('agent.status.assigned', {
      target: targetNode,
      agent: agentNode,
    });
    expect(pseudoParts).toHaveLength(4);
    expect(pseudoParts[1]).toBe(targetNode);
    expect(pseudoParts[3]).toBe(agentNode);
    expect(typeof pseudoParts[0]).toBe('string');
    expect(pseudoParts[0]).not.toBe('Assigned ');
  });

  it('resolves via @revyme/editor-i18n package alias', () => {
    expect(aliasT).toBe(t);
    expect(aliasSetEditorLocale).toBe(setEditorLocale);
    expect(aliasGetEditorLocale).toBe(getEditorLocale);
    expect(aliasSentenceParts).toBe(sentenceParts);

    aliasSetEditorLocale('uk');
    expect(getEditorLocale()).toBe('uk');
    expect(aliasT('common.save')).toBe(t('common.save'));
  });

  it('stays strictly isolated from ProjectFS messages/*.json and next-intl', () => {
    const prevEn = projectFS.readFile('messages/en.json');
    const prevUk = projectFS.readFile('messages/uk.json');

    try {
      projectFS.writeFile(
        'messages/en.json',
        JSON.stringify({
          agent: { status: { waiting: 'PROJECTFS_EN_OVERRIDE' } },
          'agent.status.waiting': 'PROJECTFS_EN_OVERRIDE',
        }),
      );
      projectFS.writeFile(
        'messages/uk.json',
        JSON.stringify({
          agent: { status: { waiting: 'PROJECTFS_UK_OVERRIDE' } },
          'agent.status.waiting': 'PROJECTFS_UK_OVERRIDE',
        }),
      );

      setEditorLocale('en');
      const enText = t('agent.status.waiting', { target: 'Button' });
      expect(enText).not.toContain('PROJECTFS_EN_OVERRIDE');
      expect(enText).toContain('Button');

      setEditorLocale('uk');
      const ukText = t('agent.status.waiting', { target: 'Button' });
      expect(ukText).not.toContain('PROJECTFS_UK_OVERRIDE');
      expect(ukText).toContain('Button');
    } finally {
      if (typeof prevEn === 'string') {
        projectFS.writeFile('messages/en.json', prevEn);
      } else {
        projectFS.deleteFile('messages/en.json');
      }
      if (typeof prevUk === 'string') {
        projectFS.writeFile('messages/uk.json', prevUk);
      } else {
        projectFS.deleteFile('messages/uk.json');
      }
    }

    const pkgRoot = path.resolve(__dirname, '..');
    const indexSrc = fs.readFileSync(path.join(pkgRoot, 'src/index.ts'), 'utf8');
    const pkgJson = fs.readFileSync(path.join(pkgRoot, 'package.json'), 'utf8');
    expect(indexSrc).not.toMatch(/next-intl|project-fs|projectFS|messages\//);
    expect(pkgJson).not.toMatch(/next-intl/);
  });

  it('check-strings.cjs catches missing keys and placeholder mismatches', async () => {
    const scriptPath = path.resolve(__dirname, '../../../scripts/check-strings.cjs');
    const { checkLocales } = (await import(scriptPath)) as {
      checkLocales: (en: Record<string, string>, uk: Record<string, string>) => string[];
    };

    expect(
      checkLocales(
        { 'a.b': 'Hello {name}', 'c.d': 'Save' },
        { 'a.b': 'Привіт {name}', 'c.d': 'Зберегти' },
      ),
    ).toEqual([]);

    const missingErrors = checkLocales(
      { 'a.b': 'Hello {name}', 'c.d': 'Save' },
      { 'a.b': 'Привіт {name}' },
    );
    expect(missingErrors.some((e) => e.includes('c.d'))).toBe(true);

    const placeholderErrors = checkLocales(
      { 'a.b': 'Hello {name}' },
      { 'a.b': 'Привіт {target}' },
    );
    expect(placeholderErrors.some((e) => e.includes('a.b'))).toBe(true);
  });
});
