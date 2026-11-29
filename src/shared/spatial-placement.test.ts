import { describe, expect, it } from 'vitest';
import { resolveBesidePlacement, type PlacedBox } from './spatial-placement';

describe('resolveBesidePlacement', () => {
  it('places right/below/left/above anchor without colliding with existing boxes', () => {
    const boxes: PlacedBox[] = [
      { id: 'a', x: 0, y: 0, width: 400, height: 300 },
      { id: 'b', x: 440, y: 0, width: 400, height: 300 },
    ];
    expect(resolveBesidePlacement(boxes, 'a', 'right', { width: 200, height: 200 }, 40)).toEqual({ x: 880, y: 0 });
    expect(resolveBesidePlacement(boxes, 'a', 'below', { width: 200, height: 200 }, 40)).toEqual({ x: 0, y: 340 });
    expect(resolveBesidePlacement(boxes, 'a', 'left', { width: 200, height: 200 }, 40)).toEqual({ x: -240, y: 0 });
    expect(resolveBesidePlacement(boxes, 'a', 'above', { width: 200, height: 200 }, 40)).toEqual({ x: 0, y: -240 });
  });

  it('skips chains of multiple colliding boxes along any axis', () => {
    const boxes: PlacedBox[] = [
      { id: 'a', x: 0, y: 0, width: 100, height: 100 },
      { id: 'r1', x: 140, y: 0, width: 100, height: 100 },
      { id: 'r2', x: 280, y: 0, width: 150, height: 100 },
      { id: 'd1', x: 0, y: 140, width: 100, height: 120 },
      { id: 'd2', x: 0, y: 300, width: 100, height: 80 },
      { id: 'l1', x: -140, y: 0, width: 100, height: 100 },
      { id: 'u1', x: 0, y: -140, width: 100, height: 100 },
    ];
    expect(resolveBesidePlacement(boxes, 'a', 'right', { width: 100, height: 100 }, 40)).toEqual({ x: 470, y: 0 });
    expect(resolveBesidePlacement(boxes, 'a', 'below', { width: 100, height: 100 }, 40)).toEqual({ x: 0, y: 420 });
    expect(resolveBesidePlacement(boxes, 'a', 'left', { width: 100, height: 100 }, 40)).toEqual({ x: -280, y: 0 });
    expect(resolveBesidePlacement(boxes, 'a', 'above', { width: 100, height: 100 }, 40)).toEqual({ x: 0, y: -280 });
  });

  it('ignores boxes that do not overlap on the cross axis and treats touching edges as non-overlapping', () => {
    const boxes: PlacedBox[] = [
      { id: 'a', x: 0, y: 0, width: 200, height: 100 },
      // Far below on cross axis -> should not block 'right'
      { id: 'below-off-axis', x: 240, y: 200, width: 200, height: 100 },
      // Touches right edge of candidate [240..340] -> no overlap
      { id: 'touching-right', x: 340, y: 0, width: 100, height: 100 },
    ];
    expect(resolveBesidePlacement(boxes, 'a', 'right', { width: 100, height: 100 })).toEqual({ x: 240, y: 0 });
  });

  it('handles missing anchorId and empty boxes gracefully', () => {
    const emptyRight = resolveBesidePlacement([], undefined, 'right', { width: 200, height: 200 }, 40);
    expect(Number.isFinite(emptyRight.x)).toBe(true);
    expect(Number.isFinite(emptyRight.y)).toBe(true);
    expect(emptyRight).toEqual({ x: 40, y: 0 });

    const boxes: PlacedBox[] = [
      { id: 'primary', x: 0, y: 0, width: 300, height: 200 },
      { id: 'second', x: 340, y: 0, width: 300, height: 200 },
    ];
    expect(resolveBesidePlacement(boxes, undefined, 'right', { width: 150, height: 150 }, 40)).toEqual({ x: 680, y: 0 });
    expect(resolveBesidePlacement(boxes, 'nonexistent', 'below', { width: 150, height: 150 }, 40)).toEqual({ x: 0, y: 240 });
  });
});
