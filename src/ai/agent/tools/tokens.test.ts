import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTokenTool, setTypographyPresetTool, setTokensBatchTool, updateTypographyBatchTool } from './tokens';
import { ensureGoogleFontImport } from '@/code/project/preset-ops';

const tokenTestMocks = vi.hoisted(() => ({
  tokens: [] as Array<{ name: string; value: string; category: any }>,
  dark: {} as Record<string, string>,
  queueToolMutation: vi.fn(),
  flushTool: vi.fn(),
}));

vi.mock('@/ai/agent/workspace', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/ai/agent/workspace')>();
  return {
    ...actual,
    queueToolMutation: tokenTestMocks.queueToolMutation,
    flushTool: tokenTestMocks.flushTool,
    isBranchedRun: () => false,
  };
});

vi.mock('@/code/project/preset-ops', () => ({
  getPresetTokens: () => tokenTestMocks.tokens,
  getDarkTokenValue: (name: string) => tokenTestMocks.dark[name] ?? null,
  ensureGoogleFontImport: vi.fn(),
}));

vi.mock('@/code/stores/preset-store', () => ({ scanPresetUsage: () => new Map() }));
vi.mock('@/canvas/node-ops', () => ({ refreshCanvasTokens: vi.fn() }));

const makeContext = () => ({ ensureCheckpoint: vi.fn(), signal: new AbortController().signal }) as any;
const errorOf = (result: any) => JSON.parse(result.content[0].text).error as string;

describe('agent token tools — dimension preset values', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    tokenTestMocks.tokens = [];
  });

  it.each([
    ['space-card', 'clamp(8px, 2vw, 24px)', 'spacing'],
    ['space-card', '1rem', 'spacing'],
    ['radius-card', '8%', 'radius'],
    ['margin-card', 'calc(8px + 4px)', 'margin'],
  ])('rejects invalid %s values before queuing or checkpointing', async (name, value, category) => {
    const ctx = makeContext();
    const result = await createTokenTool.execute({ name, value, category }, ctx);

    expect(result.isError).toBe(true);
    expect(errorOf(result)).toContain('pixels');
    expect(tokenTestMocks.queueToolMutation).not.toHaveBeenCalled();
    expect(ctx.ensureCheckpoint).not.toHaveBeenCalled();
  });

  it('infers the category and accepts pixel shorthand and Margin auto', async () => {
    const ctx = makeContext();
    const space = await createTokenTool.execute({ name: 'space-card', value: '8px 16px' }, ctx);
    expect(space.isError).toBeUndefined();
    expect(tokenTestMocks.queueToolMutation).toHaveBeenCalledWith(ctx, expect.objectContaining({
      type: 'addPresetToken', token: expect.objectContaining({ name: 'space-card', value: '8px 16px', category: 'spacing' }),
    }));

    tokenTestMocks.queueToolMutation.mockClear();
    const margin = await createTokenTool.execute({ name: 'margin-center', value: '0 auto' }, ctx);
    expect(margin.isError).toBeUndefined();
    expect(tokenTestMocks.queueToolMutation).toHaveBeenCalledWith(ctx, expect.objectContaining({
      type: 'addPresetToken', token: expect.objectContaining({ name: 'margin-center', value: '0 auto', category: 'margin' }),
    }));
  });

  it('keeps the Utopia clamp path available to typography presets', async () => {
    const result = await setTypographyPresetTool.execute({
      name: 'display', values: { size: 'clamp(32px, 8vw, 96px)' },
    }, makeContext());

    expect(result.isError).toBeUndefined();
    expect(tokenTestMocks.queueToolMutation).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      type: 'addPresetToken', token: expect.objectContaining({ name: 'typo-display-size', value: 'clamp(32px, 8vw, 96px)', category: 'typography' }),
    }));
  });
});

/** The starter design system, as the token panel lists it. */
const STARTER_TOKENS = [
  { name: 'color-brand', value: '#4f46e5', category: 'color' },
  { name: 'color-text', value: '#18181b', category: 'color' },
  { name: 'space-4', value: '24px', category: 'spacing' },
  { name: 'space-4-md', value: '22px', category: 'spacing' },
  { name: 'space-4-sm', value: '20px', category: 'spacing' },
  ...['display', 'h1', 'body'].flatMap((preset) => [
    { name: `typo-${preset}-font`, value: "'Inter', sans-serif", category: 'typography' },
    { name: `typo-${preset}-weight`, value: preset === 'body' ? '400' : '600', category: 'typography' },
    { name: `typo-${preset}-color`, value: 'var(--color-text)', category: 'typography' },
    { name: `typo-${preset}-size`, value: '76px', category: 'typography' },
    { name: `typo-${preset}-size-md`, value: '60px', category: 'typography' },
    { name: `typo-${preset}-size-sm`, value: '44px', category: 'typography' },
    { name: `typo-${preset}-line-height`, value: '1.05', category: 'typography' },
    { name: `typo-${preset}-line-height-md`, value: '1.05', category: 'typography' },
    { name: `typo-${preset}-line-height-sm`, value: '1.05', category: 'typography' },
  ]),
];
const mutations = () => tokenTestMocks.queueToolMutation.mock.calls.map((call) => call[1]);
const valueWrites = () => mutations().filter((m) => m.type === 'updatePresetToken' || m.type === 'addPresetToken');

describe('agent tool: set_tokens_batch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    tokenTestMocks.tokens = STARTER_TOKENS.map((token) => ({ ...token }));
    tokenTestMocks.dark = { 'color-brand': '#818cf8', 'typo-h1-color': '#fafafa' };
  });

  it('re-themes existing and new tokens in one flush, with their dark values', async () => {
    const ctx = makeContext();
    const result = await setTokensBatchTool.execute({
      tokens: [
        { name: '--color-brand', value: '#0ea5e9', dark_value: '#7dd3fc' },
        { name: 'color-warning', value: '#f59e0b', category: 'color' },
        { name: 'space-4', value: '32px' },
        { name: 'space-hero', value: '64px 32px' },
      ],
    }, ctx);

    expect(result.isError).toBeUndefined();
    expect(JSON.parse((result.content[0] as any).text)).toMatchObject({ set: 4, created: ['color-warning', 'space-hero'] });

    const writes = valueWrites();
    expect(writes).toEqual([
      { type: 'updatePresetToken', name: 'color-brand', value: '#0ea5e9' },
      { type: 'addPresetToken', token: { name: 'color-warning', value: '#f59e0b', category: 'color' } },
      { type: 'updatePresetToken', name: 'space-4', value: '32px' },
      { type: 'addPresetToken', token: { name: 'space-hero', value: '64px 32px', category: 'spacing' } },
    ]);
    // The dark values ride in the same flush: the new one, and the one color-brand already had is replaced.
    expect(mutations().filter((m) => m.type === 'setDarkTokenValue')).toEqual([
      { type: 'setDarkTokenValue', tokenName: 'color-brand', darkValue: '#7dd3fc' },
    ]);
    expect(tokenTestMocks.flushTool).toHaveBeenCalledTimes(1);
    expect(ctx.ensureCheckpoint).toHaveBeenCalledTimes(1);
  });

  it('keeps the dark value a token already has when the entry brings none', async () => {
    const result = await setTokensBatchTool.execute({ tokens: [{ name: 'color-brand', value: '#0ea5e9' }] }, makeContext());

    expect(result.isError).toBeUndefined();
    expect(mutations().filter((m) => m.type === 'setDarkTokenValue')).toEqual([
      { type: 'setDarkTokenValue', tokenName: 'color-brand', darkValue: '#818cf8' },
    ]);
  });

  it.each([
    ['an invalid name', [{ name: 'Brand Colour', value: '#0ea5e9' }], 'Invalid token name'],
    ['a non-px spacing value', [{ name: 'color-brand', value: '#0ea5e9' }, { name: 'space-4', value: '1.5rem' }], 'pixels'],
    ['a value with a declaration delimiter', [{ name: 'color-brand', value: '#0ea5e9; }' }], 'invalid value'],
    ['the same token twice', [{ name: 'color-brand', value: '#0ea5e9' }, { name: 'color-brand', value: '#f00' }], 'twice'],
    ['an empty batch', [], 'at least one token'],
  ])('rejects %s before queuing or checkpointing anything', async (_label, tokens, message) => {
    const ctx = makeContext();
    const result = await setTokensBatchTool.execute({ tokens }, ctx);

    expect(result.isError).toBe(true);
    expect(errorOf(result)).toContain(message);
    expect(tokenTestMocks.queueToolMutation).not.toHaveBeenCalled();
    expect(ctx.ensureCheckpoint).not.toHaveBeenCalled();
    expect(tokenTestMocks.flushTool).not.toHaveBeenCalled();
  });
});

describe('agent tool: update_typography_batch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    tokenTestMocks.tokens = STARTER_TOKENS.map((token) => ({ ...token }));
    tokenTestMocks.dark = { 'typo-h1-color': '#fafafa' };
  });

  it('changes the fonts, the color and the scale of every preset and keeps the -md / -sm levels', async () => {
    const ctx = makeContext();
    const result = await updateTypographyBatchTool.execute({
      display_font: 'Playfair Display', body_font: 'Georgia', color: '#0f172a', dark_color: '#f8fafc', scale: 0.5,
    }, ctx);

    expect(result.isError).toBeUndefined();
    const writes = valueWrites();
    const valueOf = (name: string) => writes.find((m) => (m as any).name === name)?.value;

    // display and h1 take the display font (a family gets its fallback stack), body takes the body font
    expect(valueOf('typo-display-font')).toBe("'Playfair Display', sans-serif");
    expect(valueOf('typo-h1-font')).toBe("'Playfair Display', sans-serif");
    expect(valueOf('typo-body-font')).toBe('Georgia, sans-serif');
    // every size level is scaled — rounded to one decimal, the levels themselves stay
    expect(valueOf('typo-h1-size')).toBe('38px');
    expect(valueOf('typo-h1-size-md')).toBe('30px');
    expect(valueOf('typo-h1-size-sm')).toBe('22px');
    expect(valueOf('typo-body-size-sm')).toBe('22px');
    // line-heights and weights are not part of the call
    expect(valueOf('typo-h1-line-height-md')).toBeUndefined();
    expect(valueOf('typo-h1-weight')).toBeUndefined();
    expect(valueOf('typo-h1-color')).toBe('#0f172a');

    // The dark color lands on every preset's color token.
    expect(mutations().filter((m) => m.type === 'setDarkTokenValue')).toEqual([
      { type: 'setDarkTokenValue', tokenName: 'typo-display-color', darkValue: '#f8fafc' },
      { type: 'setDarkTokenValue', tokenName: 'typo-h1-color', darkValue: '#f8fafc' },
      { type: 'setDarkTokenValue', tokenName: 'typo-body-color', darkValue: '#f8fafc' },
    ]);
    // Only families that are Google Fonts are imported; Inter and Georgia need nothing.
    expect(vi.mocked(ensureGoogleFontImport)).toHaveBeenCalledWith("'Playfair Display', sans-serif");
    expect(tokenTestMocks.flushTool).toHaveBeenCalledTimes(1);
    expect(ctx.ensureCheckpoint).toHaveBeenCalledTimes(1);
    // Nothing is created or removed: every write updates a token the preset already had.
    expect(mutations().every((m) => m.type === 'updatePresetToken' || m.type === 'setDarkTokenValue')).toBe(true);
  });

  it('limits the call to the named presets and keeps a dark value the color already has', async () => {
    const result = await updateTypographyBatchTool.execute({ names: ['h1'], weight: 700 }, makeContext());

    expect(result.isError).toBeUndefined();
    const writes = valueWrites();
    expect(writes).toEqual([{ type: 'updatePresetToken', name: 'typo-h1-weight', value: '700' }]);
    // h1's color is not in this call — but its dark value must survive the flush untouched.
    expect(mutations().filter((m) => m.type === 'setDarkTokenValue')).toEqual([]);
  });

  it('re-applies the dark value a recolored token already has when no dark_color is given', async () => {
    const result = await updateTypographyBatchTool.execute({ names: ['h1'], color: '#0f172a' }, makeContext());

    expect(result.isError).toBeUndefined();
    expect(mutations().filter((m) => m.type === 'setDarkTokenValue')).toEqual([
      { type: 'setDarkTokenValue', tokenName: 'typo-h1-color', darkValue: '#fafafa' },
    ]);
  });

  it('leaves sizes that are not plain px alone and says so', async () => {
    tokenTestMocks.tokens = tokenTestMocks.tokens.map((token) => token.name === 'typo-h1-size' ? { ...token, value: 'clamp(32px, 8vw, 96px)' } : token);
    const result = await updateTypographyBatchTool.execute({ scale: 2 }, makeContext());

    expect(result.isError).toBeUndefined();
    const data = JSON.parse((result.content[0] as any).text);
    expect(data.not_scaled).toEqual(['typo-h1-size']);
    expect(valueWrites().some((m) => (m as any).name === 'typo-h1-size')).toBe(false);
    expect(valueWrites().find((m) => (m as any).name === 'typo-h1-size-md')?.value).toBe('120px');
  });

  it.each([
    ['an unknown preset', { names: ['headline'], weight: 700 }, 'No typography preset "headline"'],
    ['no change at all', {}, 'at least one of'],
    ['a zero scale', { scale: 0 }, 'positive number'],
    ['a fractional weight', { weight: 450.5 }, 'integer'],
  ])('rejects %s before checkpointing', async (_label, args, message) => {
    const ctx = makeContext();
    const result = await updateTypographyBatchTool.execute(args, ctx);

    expect(result.isError).toBe(true);
    expect(errorOf(result)).toContain(message);
    expect(ctx.ensureCheckpoint).not.toHaveBeenCalled();
    expect(tokenTestMocks.queueToolMutation).not.toHaveBeenCalled();
  });
});
