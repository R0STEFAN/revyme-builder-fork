import { describe, expect, it } from 'vitest';
import { MANAGED_IMPORT_SOURCES, pruneUnusedManagedImports } from '../src/ingestion/prune-imports';
import { normalizeCandidateChanges } from '../src/ingestion/candidate';
import { createSnapshot } from '../src/session';
import { addTextAnimInCode, removeTextAnimFromCode } from '../../../src/code/generation/text-anim-gen';
import { robustClearScrollFx } from '../../../src/code/generation/generator-motion-scroll-fx';
import type { TextAnimConfig } from '../../../src/editor/tools/AnimationTool/motion/text-anim-presets';

describe('pruneUnusedManagedImports (MCP-003)', () => {
  it('exposes the expected managed import sources', () => {
    expect([...MANAGED_IMPORT_SOURCES].sort()).toEqual([
      '@revyme/runtime',
      'framer-motion',
      'next/image',
      'next/link',
    ]);
  });

  it('removes unreferenced RevymeSplitText import when no JSX tag uses it, preserving formatting', () => {
    const input = `'use client';\nimport { RevymeSplitText, withResponsiveProps } from '@revyme/runtime';\nimport { motion } from 'framer-motion';\nexport default function Page(){return <div data-id="root" />;}`;
    const out = pruneUnusedManagedImports(input);
    expect(out).not.toContain('RevymeSplitText');
    expect(out).not.toContain('@revyme/runtime');
    expect(out).not.toContain('framer-motion');
    expect(out).toBe(`'use client';\nexport default function Page(){return <div data-id="root" />;}`);
  });

  it('keeps referenced specifiers and preserves files without use client or React default import', () => {
    const input = `// keep formatting\nimport { motion, useScroll } from 'framer-motion';\nexport default function Page(){return <motion.div data-id="root" />;}`;
    const out = pruneUnusedManagedImports(input);
    expect(out).toContain("import { motion } from 'framer-motion'");
    expect(out).not.toContain('useScroll');
    expect(out).not.toContain("'use client'");
    expect(out).not.toContain('import React');
    expect(out).toBe(`// keep formatting\nimport { motion } from 'framer-motion';\nexport default function Page(){return <motion.div data-id="root" />;}`);
  });

  it('handles default + named specifier mixtures cleanly', () => {
    const keepBoth = `import FM, { motion, useScroll } from 'framer-motion';\nexport default function P() { return <motion.div>{String(Boolean(FM))}</motion.div>; }`;
    expect(pruneUnusedManagedImports(keepBoth)).toBe(
      `import FM, { motion } from 'framer-motion';\nexport default function P() { return <motion.div>{String(Boolean(FM))}</motion.div>; }`,
    );

    const keepDefaultOnly = `import FM, { useScroll } from 'framer-motion';\nexport default function P() { return <div>{String(Boolean(FM))}</div>; }`;
    expect(pruneUnusedManagedImports(keepDefaultOnly)).toBe(
      `import FM from 'framer-motion';\nexport default function P() { return <div>{String(Boolean(FM))}</div>; }`,
    );

    const keepNamedOnly = `import FM, { motion } from 'framer-motion';\nexport default function P() { return <motion.div />; }`;
    expect(pruneUnusedManagedImports(keepNamedOnly)).toBe(
      `import { motion } from 'framer-motion';\nexport default function P() { return <motion.div />; }`,
    );
  });

  it('prunes unused next/link and next/image default imports while keeping used ones', () => {
    const input = `import Link from 'next/link';\nimport Image from 'next/image';\nexport default function P() { return <Link href="/about">About</Link>; }`;
    expect(pruneUnusedManagedImports(input)).toBe(
      `import Link from 'next/link';\nexport default function P() { return <Link href="/about">About</Link>; }`,
    );
  });

  it('handles namespace imports in JSX member expressions and removes unused namespaces', () => {
    const used = `import * as FM from 'framer-motion';\nexport default function P() { return <FM.motion.div />; }`;
    expect(pruneUnusedManagedImports(used)).toBe(used);

    const unused = `import * as FM from 'framer-motion';\nexport default function P() { return <div />; }`;
    expect(pruneUnusedManagedImports(unused)).toBe(`export default function P() { return <div />; }`);
  });

  it('preserves aliased specifiers, double quotes, and absence of semicolons', () => {
    const input = `import { motion as M, useScroll as uS } from "framer-motion"\nexport default function P() { return <M.div /> }`;
    expect(pruneUnusedManagedImports(input)).toBe(
      `import { motion as M } from "framer-motion"\nexport default function P() { return <M.div /> }`,
    );
  });

  it('preserves type-only imports and TS type references while pruning unused mixed specifiers', () => {
    const input = [
      `import type { Variants } from 'framer-motion';`,
      `import { MotionValue, type MotionProps, UnusedType, motion } from 'framer-motion';`,
      `interface Props extends MotionProps { label: string }`,
      `export default function P(props: Props) {`,
      `  const v: MotionValue<number> | null = null;`,
      `  return <motion.div>{props.label}{String(v)}</motion.div>;`,
      `}`,
    ].join('\n');

    const out = pruneUnusedManagedImports(input);
    expect(out).toContain(`import type { Variants } from 'framer-motion';`);
    expect(out).toContain(`import { MotionValue, type MotionProps, motion } from 'framer-motion';`);
    expect(out).not.toContain('UnusedType');
  });

  it('skips side-effect and unmanaged imports and keeps untouched files byte-for-byte identical', () => {
    const input = [
      `// Header comment`,
      `import '@revyme/runtime';`,
      `import { useState } from 'react';`,
      `import {`,
      `  motion,`,
      `  AnimatePresence,`,
      `} from "framer-motion";`,
      `export default function P() {`,
      `  return <AnimatePresence><motion.div /></AnimatePresence>;`,
      `}`,
    ].join('\n');

    expect(pruneUnusedManagedImports(input)).toBe(input);
  });

  it('ignores comments, string literals, and shadowed local bindings when detecting unused imports', () => {
    const input = [
      `import { motion } from 'framer-motion';`,
      `// motion is mentioned here`,
      `export default function P({ motion }: { motion: string }) {`,
      `  const s = "motion";`,
      `  return <div>{motion}{s}</div>;`,
      `}`,
    ].join('\n');

    const out = pruneUnusedManagedImports(input);
    expect(out).not.toContain('framer-motion');
    expect(out).toContain('// motion is mentioned here');
    expect(out).toContain('const s = "motion";');
  });

  it('prunes unused managed imports during normalizeCandidateChanges without injecting directives', () => {
    const file = 'app/page.client.tsx';
    const raw = [
      `// keep me`,
      `import { RevymeSplitText, withResponsiveProps } from '@revyme/runtime';`,
      `import { motion, useScroll } from 'framer-motion';`,
      `import Link from 'next/link';`,
      `export default function Page() {`,
      `  return <div data-id="root" style={{ position: 'relative' }}><motion.p data-id="p1" style={{ position: 'relative' }}>Hi</motion.p></div>;`,
      `}`,
    ].join('\n');
    const snapshot = createSnapshot({ projectId: 'prune-cand', branchId: 'main' }, 1, { [file]: raw });
    const res = normalizeCandidateChanges(snapshot, [{ path: file, beforeHash: null, content: raw }]);
    const out = res.changes[0].content!;
    expect(out).not.toContain('@revyme/runtime');
    expect(out).not.toContain('next/link');
    expect(out).toContain("import { motion } from 'framer-motion';");
    expect(out).not.toContain('useScroll');
    expect(out).not.toContain("'use client'");
    expect(out).not.toContain('import React');
    expect(out).toContain('// keep me');
  });

  it('prunes RevymeSplitText via removeTextAnimFromCode when no sibling uses it, and keeps it when another node still uses it', () => {
    const cfg: TextAnimConfig = { animationType: 'character', opacity: 0, y: 20 };
    const singlePage = `import { withResponsiveProps } from '@revyme/runtime';\nfunction Page() {\n  return <div data-id="root"><h1 data-id="h1">Hello</h1></div>;\n}\nexport default withResponsiveProps(Page);`;
    const added = addTextAnimInCode(singlePage, 'h1', cfg);
    expect(added).toContain('RevymeSplitText');
    const removed = removeTextAnimFromCode(added, 'h1');
    expect(removed).not.toContain('RevymeSplitText');
    expect(removed).toContain("import { withResponsiveProps } from '@revyme/runtime';");

    const twoPage = `function Page() {\n  return <div data-id="root"><h1 data-id="h1">Hello</h1><h2 data-id="h2">World</h2></div>;\n}\nexport default Page;`;
    const bothAdded = addTextAnimInCode(addTextAnimInCode(twoPage, 'h1', cfg), 'h2', cfg);
    const oneRemoved = removeTextAnimFromCode(bothAdded, 'h1');
    expect(oneRemoved).toContain("import { RevymeSplitText } from '@revyme/runtime';");
    const bothRemoved = removeTextAnimFromCode(oneRemoved, 'h2');
    expect(bothRemoved).not.toContain('@revyme/runtime');
  });

  it('prunes unused framer-motion hook imports via robustClearScrollFx while keeping motion when used', () => {
    const input = [
      `'use client';`,
      `import React from 'react';`,
      `import { motion, useScroll, useTransform, useMotionValue, animate } from 'framer-motion';`,
      `export default function Page() {`,
      `  const { scrollYProgress: boxProgress } = useScroll();`,
      `  const boxOpacity = useTransform(boxProgress, [0, 1], [0, 1]);`,
      `  return (`,
      `    <div data-id="root" style={{ position: 'relative' }}>`,
      `      <motion.div data-id="box" style={{ position: 'relative', opacity: boxOpacity }} whileHover={{ scale: 1.05 }} />`,
      `    </div>`,
      `  );`,
      `}`,
    ].join('\n');

    const cleared = robustClearScrollFx(input, 'box');
    expect(cleared).toContain("import { motion } from 'framer-motion';");
    expect(cleared).not.toContain('useScroll');
    expect(cleared).not.toContain('useTransform');
    expect(cleared).not.toContain('useMotionValue');
    expect(cleared).not.toContain('animate');
  });
});
