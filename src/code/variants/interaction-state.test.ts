import { describe, test, expect } from 'vitest';
import { projectFS, resetProjectFS } from '@/code/project/project-fs';
import { parseVariantConfig, hasInteractionState } from './variant-config';
import { parseConnections } from './connection-config';
import { addInteractionState, addVariant, addVariantToCode } from './variant-ops';

const FILE = 'components/Card.tsx';

const BASE_CODE = `import React from 'react';
import { motion, LayoutGroup } from 'framer-motion';
import { withResponsiveProps } from '@revyme/runtime';

const variantConfig = [
  { name: 'default', label: 'Card', x: 0, y: 0, isPrimary: true },
];

const cardVariants = {
  default: { backgroundColor: '#fff', scale: 1 },
};

function Card({ style, initialVariant = 'default' }: { style?: React.CSSProperties; initialVariant?: string }) {
  return (
    <LayoutGroup>
      <motion.div data-id="root" variants={cardVariants} initial={initialVariant} style={{ position: 'absolute', ...style }} />
    </LayoutGroup>
  );
}

export default withResponsiveProps(Card);
`;

describe('addInteractionState', () => {
  test('hover only — adds variant entry, copies styles, wires source ↔ hover bidirectional', () => {
    resetProjectFS(new Map([[FILE, BASE_CODE]]));

    const result = addInteractionState(FILE, 'default', 'hover');
    expect(result).not.toBeNull();

    const updated = projectFS.readFile(FILE)!;
    const configs = parseVariantConfig(updated);
    expect(configs).toHaveLength(2);

    const hover = configs.find(c => c.name === 'default-hover');
    expect(hover).toBeDefined();
    expect(hover!.interactionType).toBe('hover');
    expect(hover!.parentVariant).toBe('default');
    expect(hover!.label).toBe('Card - Hover');

    // Variants object got a 'default-hover' key copied from 'default'
    expect(updated).toContain("'default-hover':");
    expect(updated).toContain("backgroundColor: '#fff'"); // copied

    // Connections: source mouseEnter → hover, hover mouseLeave → source
    const conns = parseConnections(updated);
    expect(conns).toContainEqual({ from: 'default', to: 'default-hover', trigger: 'mouseEnter' });
    expect(conns).toContainEqual({ from: 'default-hover', to: 'default', trigger: 'mouseLeave' });
    expect(conns).toHaveLength(2);
  });

  test('pressed only — wires source clickStart → pressed, pressed click → source', () => {
    resetProjectFS(new Map([[FILE, BASE_CODE]]));

    addInteractionState(FILE, 'default', 'pressed');
    const updated = projectFS.readFile(FILE)!;
    const conns = parseConnections(updated);

    expect(conns).toContainEqual({ from: 'default', to: 'default-pressed', trigger: 'clickStart' });
    expect(conns).toContainEqual({ from: 'default-pressed', to: 'default', trigger: 'click' });
    expect(conns).toHaveLength(2);
  });

  test('skips creating duplicate state', () => {
    resetProjectFS(new Map([[FILE, BASE_CODE]]));

    const first = addInteractionState(FILE, 'default', 'hover');
    expect(first).not.toBeNull();

    const second = addInteractionState(FILE, 'default', 'hover');
    expect(second).toBeNull();

    const configs = parseVariantConfig(projectFS.readFile(FILE)!);
    // Still only 2 entries: default + default-hover
    expect(configs).toHaveLength(2);
  });

  test('returns null when source variant does not exist', () => {
    resetProjectFS(new Map([[FILE, BASE_CODE]]));

    const result = addInteractionState(FILE, 'nonexistent', 'hover');
    expect(result).toBeNull();
  });

  test('chain rewrite — adding pressed when hover exists wires through hover', () => {
    resetProjectFS(new Map([[FILE, BASE_CODE]]));

    // Step 1: hover first
    addInteractionState(FILE, 'default', 'hover');
    let conns = parseConnections(projectFS.readFile(FILE)!);
    expect(conns).toHaveLength(2);

    // Step 2: pressed — should NOT pair with source directly
    addInteractionState(FILE, 'default', 'pressed');
    conns = parseConnections(projectFS.readFile(FILE)!);

    // Existing source ↔ hover stays
    expect(conns).toContainEqual({ from: 'default', to: 'default-hover', trigger: 'mouseEnter' });
    expect(conns).toContainEqual({ from: 'default-hover', to: 'default', trigger: 'mouseLeave' });
    // Chain: hover clickStart → pressed, pressed click → hover (NOT source)
    expect(conns).toContainEqual({ from: 'default-hover', to: 'default-pressed', trigger: 'clickStart' });
    expect(conns).toContainEqual({ from: 'default-pressed', to: 'default-hover', trigger: 'click' });

    // No direct source ↔ pressed
    expect(conns).not.toContainEqual({ from: 'default', to: 'default-pressed', trigger: 'clickStart' });
    expect(conns).not.toContainEqual({ from: 'default-pressed', to: 'default', trigger: 'click' });
    expect(conns).toHaveLength(4);

    // Both states exist now
    const configs = parseVariantConfig(projectFS.readFile(FILE)!);
    expect(hasInteractionState(configs, 'default', 'hover')).toBe(true);
    expect(hasInteractionState(configs, 'default', 'pressed')).toBe(true);
  });

  test('chain rewrite — adding hover when pressed exists rewrites pressed click → hover', () => {
    resetProjectFS(new Map([[FILE, BASE_CODE]]));

    // Step 1: pressed first → source clickStart → pressed, pressed click → source
    addInteractionState(FILE, 'default', 'pressed');
    let conns = parseConnections(projectFS.readFile(FILE)!);
    expect(conns).toContainEqual({ from: 'default-pressed', to: 'default', trigger: 'click' });

    // Step 2: hover — should rewrite pressed click → hover
    addInteractionState(FILE, 'default', 'hover');
    conns = parseConnections(projectFS.readFile(FILE)!);

    // Source clickStart → pressed STAYS
    expect(conns).toContainEqual({ from: 'default', to: 'default-pressed', trigger: 'clickStart' });
    // New: hover wired up
    expect(conns).toContainEqual({ from: 'default', to: 'default-hover', trigger: 'mouseEnter' });
    expect(conns).toContainEqual({ from: 'default-hover', to: 'default', trigger: 'mouseLeave' });
    expect(conns).toContainEqual({ from: 'default-hover', to: 'default-pressed', trigger: 'clickStart' });
    // Pressed click goes to HOVER now, not source
    expect(conns).toContainEqual({ from: 'default-pressed', to: 'default-hover', trigger: 'click' });
    expect(conns).not.toContainEqual({ from: 'default-pressed', to: 'default', trigger: 'click' });
  });

  test('positionOverride wins over default placement', () => {
    resetProjectFS(new Map([[FILE, BASE_CODE]]));

    addInteractionState(FILE, 'default', 'hover', { x: 1234, y: 5678 });
    const configs = parseVariantConfig(projectFS.readFile(FILE)!);
    const hover = configs.find(c => c.name === 'default-hover')!;
    expect(hover.x).toBe(1234);
    expect(hover.y).toBe(5678);
  });

  test('default placement tucks second state next to existing sibling', () => {
    resetProjectFS(new Map([[FILE, BASE_CODE]]));

    // First: hover lands at (default.x, default.y + 400 + 200) = (0, 600)
    addInteractionState(FILE, 'default', 'hover');
    let configs = parseVariantConfig(projectFS.readFile(FILE)!);
    const hover = configs.find(c => c.name === 'default-hover')!;
    expect(hover.x).toBe(0);
    expect(hover.y).toBe(600);

    // Second (no override): pressed should sit to the right of hover
    addInteractionState(FILE, 'default', 'pressed');
    configs = parseVariantConfig(projectFS.readFile(FILE)!);
    const pressed = configs.find(c => c.name === 'default-pressed')!;
    expect(pressed.x).toBe(hover.x + 600);
    expect(pressed.y).toBe(hover.y);
  });

  test('declarative beside/side places interaction state without colliding with existing variants', () => {
    const withExistingRight = BASE_CODE.replace(
      "{ name: 'default', label: 'Card', x: 0, y: 0, isPrimary: true },",
      "{ name: 'default', label: 'Card', x: 0, y: 0, isPrimary: true },\n  { name: 'variant-1', label: 'V1', x: 600, y: 0 },",
    );
    resetProjectFS(new Map([[FILE, withExistingRight]]));

    addInteractionState(FILE, 'default', 'hover', undefined, { beside: 'default', side: 'right' });
    const configs = parseVariantConfig(projectFS.readFile(FILE)!);
    const hover = configs.find(c => c.name === 'default-hover')!;
    // 'default' is at x=0 (width 400), 'variant-1' occupies [600..1000] -> lands at 1000 + 200 = 1200
    expect(hover.x).toBe(1200);
    expect(hover.y).toBe(0);
  });
});

describe('addVariant with includeStates', () => {
  test('Without States (default) adds only the base variant without cloning hover/pressed', () => {
    resetProjectFS(new Map([[FILE, BASE_CODE]]));
    addInteractionState(FILE, 'default', 'hover', { x: 0, y: 600 });

    const configs = addVariant(FILE, 'variant-1', { x: 600, y: 0 }, 'Card', 'default');
    expect(configs).not.toBeNull();
    expect(configs!.map(c => c.name)).toEqual(['default', 'default-hover', 'variant-1']);

    const updated = projectFS.readFile(FILE)!;
    const conns = parseConnections(updated);
    expect(conns).toHaveLength(2);
    expect(updated).not.toContain('variant-1-hover');
  });

  test('Include States clones hover + pressed states, styles, chained connections, and positions', () => {
    resetProjectFS(new Map([[FILE, BASE_CODE]]));
    addInteractionState(FILE, 'default', 'hover', { x: 0, y: 600 });
    addInteractionState(FILE, 'default', 'pressed', { x: 500, y: 600 });

    const configs = addVariant(
      FILE,
      'variant-1',
      { x: 1200, y: 0 },
      'Card Alt',
      'default',
      undefined,
      undefined,
      { includeStates: true },
    );
    expect(configs).not.toBeNull();

    const hoverClone = configs!.find(c => c.name === 'variant-1-hover');
    const pressedClone = configs!.find(c => c.name === 'variant-1-pressed');
    expect(hoverClone).toMatchObject({
      name: 'variant-1-hover',
      label: 'Card Alt - Hover',
      interactionType: 'hover',
      parentVariant: 'variant-1',
      x: 1200,
      y: 600,
    });
    expect(pressedClone).toMatchObject({
      name: 'variant-1-pressed',
      label: 'Card Alt - Pressed',
      interactionType: 'pressed',
      parentVariant: 'variant-1',
      x: 1700,
      y: 600,
    });

    const updated = projectFS.readFile(FILE)!;
    expect(updated).toContain("'variant-1-hover':");
    expect(updated).toContain("'variant-1-pressed':");

    const conns = parseConnections(updated);
    expect(conns).toContainEqual({ from: 'variant-1', to: 'variant-1-hover', trigger: 'mouseEnter' });
    expect(conns).toContainEqual({ from: 'variant-1-hover', to: 'variant-1', trigger: 'mouseLeave' });
    expect(conns).toContainEqual({ from: 'variant-1-hover', to: 'variant-1-pressed', trigger: 'clickStart' });
    expect(conns).toContainEqual({ from: 'variant-1-pressed', to: 'variant-1-hover', trigger: 'click' });
    expect(conns).toHaveLength(8);
    expect(updated).toContain("variant === 'variant-1' ? 'variant-1-hover'");
    expect(updated).toContain("variant === 'variant-1-hover' ? 'variant-1'");
  });

  test('Include States avoids overlap when relative state slot collides and skips unrelated variant links', () => {
    const codeWithBorderAndLinks = `import React from 'react';
import { motion, LayoutGroup } from 'framer-motion';
import { withResponsiveProps } from '@revyme/runtime';

const variantConfig = [
  { name: 'default', label: 'Card', x: 0, y: 0, isPrimary: true },
  { name: 'default-hover', label: 'Card - Hover', x: 0, y: 500, interactionType: 'hover', parentVariant: 'default' },
  { name: 'default-pressed', label: 'Card - Pressed', x: 500, y: 500, interactionType: 'pressed', parentVariant: 'default' },
  { name: 'other', label: 'Other', x: 1100, y: 0 },
];

const connections = [
  { from: 'default', to: 'default-hover', trigger: 'mouseEnter', sourceNode: 'trigger-1' },
  { from: 'default-hover', to: 'default', trigger: 'mouseLeave', sourceNode: 'trigger-1' },
  { from: 'default', to: 'other', trigger: 'click' },
];

const cardVariants = {
  default: { backgroundColor: '#fff', scale: 1 },
  'default-hover': { backgroundColor: '#222', scale: 1.05, transition: { duration: 0.2 } },
  'default-pressed': { backgroundColor: '#000', scale: 0.96 },
};

function Card({ style, initialVariant = 'default' }: { style?: React.CSSProperties; initialVariant?: string }) {
  const [variant, setVariant] = React.useState(initialVariant);
  return (
    <LayoutGroup>
      <motion.div data-id="root" data-variant={variant} variants={cardVariants} animate={['default', variant]} initial={['default', initialVariant]} style={{ position: 'absolute', ...style }}>
        <motion.span data-id="trigger-1" />
        <style>{\`
          [data-variant="default-hover"] [data-id="root"]::after, [data-id="root"][data-variant="default-hover"]::after { border: 2px solid #00f; }
        \`}</style>
      </motion.div>
    </LayoutGroup>
  );
}

export default withResponsiveProps(Card);
`;

    // Place variant-1 at x=500, y=0: relative hover slot (500, 500) overlaps default-pressed (500..900, 500..900)
    const { code: updated, configs } = addVariantToCode(codeWithBorderAndLinks, {
      name: 'variant-1',
      position: { x: 500, y: 0 },
      label: 'Card',
      sourceVariant: 'default',
      includeStates: true,
    });

    const hoverClone = configs.find(c => c.name === 'variant-1-hover')!;
    expect(hoverClone).toBeDefined();
    // Stepped below default-pressed (500 + 400 + 200 = 1100) so there is zero overlap
    expect(hoverClone.y).toBeGreaterThanOrEqual(1100);

    // Cloned hover styles (incl. nested transition) + ::after border overlay rule
    expect(updated).toMatch(/'variant-1-hover':\s*\{[^}]*scale:\s*1\.05[^}]*transition:\s*\{\s*duration:\s*0\.2\s*\}/);
    expect(updated).toContain('[data-variant="variant-1-hover"] [data-id="root"]::after');

    // Only state connections cloned (preserving sourceNode), NOT default -> other click
    const conns = parseConnections(updated);
    expect(conns).toContainEqual({ from: 'variant-1', to: 'variant-1-hover', trigger: 'mouseEnter', sourceNode: 'trigger-1' });
    expect(conns).toContainEqual({ from: 'variant-1-hover', to: 'variant-1', trigger: 'mouseLeave', sourceNode: 'trigger-1' });
    expect(conns.some(c => c.from === 'variant-1' && c.to === 'other')).toBe(false);
  });
});
