// Stub for canvas-bridge in sandbox context.
// The sandbox IS the iframe — it doesn't query itself via the bridge.

const noopBridge = {
  getRect: () => null,
  getChildRects: () => [],
  getComputedValue: () => '',
  getComputedValues: () => ({}),
  getContainerRect: () => null,
  getElementIdsAtPoint: () => [],
  patchStyles: () => {},
  injectCSS: () => {},
  removeCSS: () => {},
  setCanvasTokensCSS: () => {},
  setCanvasClassesCSS: () => {},
  setLiveSelectorCSS: () => {},
  getCachedCorners: () => null,
  getCachedComputedStyle: () => '',
  getCachedComputedStyles: () => ({}),
  getIframeOffset: () => ({ x: 0, y: 0 }),
  getIframeDocument: () => null,
  loadFontInIframe: () => {},
  setRuntimeContext: () => {},
  mountCodeComponentInspector: () => {},
  unmountCodeComponentInspector: () => {},
  setCodeComponentInteractMode: () => {},
  patchCodeComponentLiveStyles: () => {},
  clearCodeComponentLiveStyles: () => {},
  onCodeComponentLinkedClones: null,
};

export function getCanvasBridge() { return noopBridge; }
export function clearBridgeReadCaches() {}
export function setActiveBridge() {}
