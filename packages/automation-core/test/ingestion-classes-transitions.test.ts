import { describe, it, expect } from 'vitest';
import { normalizeStyles } from '../src/ingestion/styles';
import { ingestJSXNodes } from '../src/ingestion/jsx';
import { IdManager } from '../src/ingestion/ids';

describe('ingestion preserves className and CSS transitions', () => {
  it('preserves transition properties by default', () => {
    const out = normalizeStyles({
      transform: 'translateY(0px)',
      transition: 'transform 320ms cubic-bezier(0.22, 1, 0.36, 1)',
    });
    expect(out.transition).toBe('transform 320ms cubic-bezier(0.22, 1, 0.36, 1)');
  });

  it('strips transition properties when preserveTransitions is explicitly false', () => {
    const out = normalizeStyles(
      {
        transform: 'translateY(0px)',
        transition: 'transform 320ms ease',
      },
      {},
      undefined,
      'style',
      { preserveTransitions: false }
    );
    expect(out.transition).toBeUndefined();
  });

  it('preserves className and avoids forcing display:flex on class-styled layout containers', () => {
    const nodes = ingestJSXNodes(
      `<section className="bento-grid"><div className="bento-item"><p>Text</p></div></section>`,
      new IdManager()
    );
    expect(nodes[0].props?.className).toBe('bento-grid');
    expect(nodes[0].styles?.display).toBeUndefined();
    expect(nodes[0].styles?.flexDirection).toBeUndefined();
  });

  it('skips forcing flex: 0 0 auto on class-styled flex children', () => {
    const nodes = ingestJSXNodes(
      `<div style={{ display: 'flex' }}><div className="bento-item"><p>A</p></div></div>`,
      new IdManager()
    );
    const child = nodes[0].children![0];
    expect(child.props?.className).toBe('bento-item');
    expect(child.styles?.flex).toBeUndefined();
  });
});
