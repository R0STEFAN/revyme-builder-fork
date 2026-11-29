export type PlacementSide = 'right' | 'below' | 'left' | 'above';

export interface PlacedBox {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

const DEFAULT_ANCHOR: PlacedBox = { id: '', x: 0, y: 0, width: 0, height: 0 };

/** Parse a fixed CSS pixel string (e.g. "120px", "-40px") into a number, or undefined. */
export function parseOptionalPx(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!/^-?(?:\d+\.?\d*|\.\d+)px$/.test(trimmed)) return undefined;
  const parsed = Number.parseFloat(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function boxesOverlap(
  ax: number,
  ay: number,
  aw: number,
  ah: number,
  b: PlacedBox,
): boolean {
  return ax < b.x + b.width && ax + aw > b.x && ay < b.y + b.height && ay + ah > b.y;
}

/**
 * Resolve non-overlapping canvas coordinates beside an existing anchor box.
 * Steps monotonically along `side` past any colliding boxes until zero overlap.
 */
export function resolveBesidePlacement(
  boxes: readonly PlacedBox[],
  anchorId: string | undefined,
  side: PlacementSide,
  size: { width: number; height: number },
  gap = 40,
): { x: number; y: number } {
  const anchor: PlacedBox =
    (anchorId ? boxes.find((box) => box.id === anchorId) : undefined) ??
    boxes[0] ??
    DEFAULT_ANCHOR;

  const width = Math.max(0, size.width);
  const height = Math.max(0, size.height);
  const effectiveGap = Number.isFinite(gap) ? gap : 40;

  let x: number;
  let y: number;
  switch (side) {
    case 'right':
      x = anchor.x + anchor.width + effectiveGap;
      y = anchor.y;
      break;
    case 'below':
      x = anchor.x;
      y = anchor.y + anchor.height + effectiveGap;
      break;
    case 'left':
      x = anchor.x - width - effectiveGap;
      y = anchor.y;
      break;
    case 'above':
      x = anchor.x;
      y = anchor.y - height - effectiveGap;
      break;
  }

  const maxIterations = boxes.length + 1;
  for (let i = 0; i < maxIterations; i++) {
    const colliders = boxes.filter((box) => boxesOverlap(x, y, width, height, box));
    if (colliders.length === 0) break;

    if (side === 'right') {
      const nextX = Math.max(...colliders.map((box) => box.x + box.width + effectiveGap));
      if (nextX <= x) break;
      x = nextX;
    } else if (side === 'below') {
      const nextY = Math.max(...colliders.map((box) => box.y + box.height + effectiveGap));
      if (nextY <= y) break;
      y = nextY;
    } else if (side === 'left') {
      const nextX = Math.min(...colliders.map((box) => box.x - width - effectiveGap));
      if (nextX >= x) break;
      x = nextX;
    } else {
      const nextY = Math.min(...colliders.map((box) => box.y - height - effectiveGap));
      if (nextY >= y) break;
      y = nextY;
    }
  }

  return { x, y };
}
