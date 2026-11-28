import { trace } from '@/shared/debug-trace';

/**
 * Atomic setup state applied inside the sandbox before element capture
 * and restored in `finally`.
 */
export interface CaptureSetupState {
  finishFiniteAnimations?: boolean;
  scrollToY?: number;
  forceVariant?: string;
}

const DEFAULT_SETTLE_TIMEOUT_MS = 500;

/**
 * Returns true if the RGBA pixel buffer is empty (< 1 pixel) or all pixels
 * have identical `[R, G, B, A]` values (zero visual variation / blank frame).
 */
export function isMonotoneRgbaBuffer(rgba: Uint8ClampedArray): boolean {
  if (rgba.length < 4) return true;
  const r0 = rgba[0];
  const g0 = rgba[1];
  const b0 = rgba[2];
  const a0 = rgba[3];
  for (let i = 4; i + 3 < rgba.length; i += 4) {
    if (rgba[i] !== r0 || rgba[i + 1] !== g0 || rgba[i + 2] !== b0 || rgba[i + 3] !== a0) {
      return false;
    }
  }
  return true;
}

/**
 * True when `el` has positive layout bounds and at least one descendant with
 * positive layout bounds — distinguishes a blank paint glitch from an empty box.
 */
export function hasVisibleChildren(el: HTMLElement): boolean {
  const selfRect = el.getBoundingClientRect();
  if (selfRect.width <= 0 || selfRect.height <= 0) return false;
  for (const child of Array.from(el.querySelectorAll('*'))) {
    const r = child.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return true;
  }
  return false;
}

function waitImageReady(
  img: HTMLImageElement,
  cleanups: Array<() => void>,
): Promise<void> {
  if (img.complete) {
    if (img.naturalWidth > 0 && typeof img.decode === 'function') {
      return img.decode().catch(() => {});
    }
    return Promise.resolve();
  }
  if (!img.getAttribute('src') && !img.currentSrc) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const done = () => {
      cleanup();
      if (img.naturalWidth > 0 && typeof img.decode === 'function') {
        img.decode().catch(() => {}).finally(resolve);
      } else {
        resolve();
      }
    };
    const cleanup = () => {
      img.removeEventListener('load', done);
      img.removeEventListener('error', done);
    };
    cleanups.push(cleanup);
    img.addEventListener('load', done, { once: true });
    img.addEventListener('error', done, { once: true });
  });
}

/**
 * Wait for finite animations, font readiness, incomplete images inside `root`,
 * and two animation frames — strictly bounded by `timeoutMs` with zero dangling timers.
 */
export async function settleSandboxDom(
  root: HTMLElement,
  opts?: { finishFiniteAnimations?: boolean; timeoutMs?: number },
): Promise<void> {
  const finishFinite = opts?.finishFiniteAnimations !== false;
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_SETTLE_TIMEOUT_MS;

  if (finishFinite && typeof document !== 'undefined' && typeof document.getAnimations === 'function') {
    for (const anim of document.getAnimations()) {
      const iterations = anim.effect?.getTiming?.()?.iterations;
      if (iterations !== Infinity) {
        try {
          anim.finish?.();
        } catch {
          // Ignore InvalidStateError for animations that cannot finish synchronously.
        }
      }
    }
  }

  if (timeoutMs <= 0) return;

  const imgs: HTMLImageElement[] = [];
  if (root.tagName === 'IMG') {
    imgs.push(root as HTMLImageElement);
  }
  if (typeof root.querySelectorAll === 'function') {
    for (const node of Array.from(root.querySelectorAll('img'))) {
      imgs.push(node as HTMLImageElement);
    }
  }

  trace.fn('visual-settle:start', { finishFinite, imgCount: imgs.length, timeoutMs });

  const cleanups: Array<() => void> = [];
  let settled = false;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let rafId1: number | null = null;
  let rafId2: number | null = null;

  const cancelFrames = () => {
    if (typeof cancelAnimationFrame === 'function') {
      if (rafId1 !== null) cancelAnimationFrame(rafId1);
      if (rafId2 !== null) cancelAnimationFrame(rafId2);
    }
    rafId1 = null;
    rafId2 = null;
  };

  const fontsReady =
    typeof document !== 'undefined' && document.fonts?.ready
      ? Promise.resolve(document.fonts.ready).catch(() => {})
      : Promise.resolve();

  const imagesReady = Promise.all(imgs.map((img) => waitImageReady(img, cleanups)));

  const waitTwoFrames = () =>
    new Promise<void>((resolve) => {
      if (settled) {
        resolve();
        return;
      }
      if (typeof requestAnimationFrame !== 'function') {
        setTimeout(resolve, 0);
        return;
      }
      rafId1 = requestAnimationFrame(() => {
        rafId1 = null;
        if (settled) {
          resolve();
          return;
        }
        rafId2 = requestAnimationFrame(() => {
          rafId2 = null;
          resolve();
        });
      });
    });

  const settleWork = Promise.all([fontsReady, imagesReady]).then(() => waitTwoFrames());

  const timeoutPromise = new Promise<void>((resolve) => {
    timerId = setTimeout(() => {
      timerId = null;
      trace.fn('visual-settle:timeout', { timeoutMs });
      resolve();
    }, timeoutMs);
  });

  try {
    await Promise.race([settleWork, timeoutPromise]);
  } finally {
    settled = true;
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
    cancelFrames();
    for (const cleanup of cleanups) {
      cleanup();
    }
  }
}
