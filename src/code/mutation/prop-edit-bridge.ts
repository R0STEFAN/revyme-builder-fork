// Decoupled registry bridging canvas-sandbox inline prop edits (canvas-bridge.ts)
// to commitCodeComponentPropEdit (mutation-queue.ts) without importing
// @/canvas/canvas-bridge from mutation-queue.ts (which breaks partial Vitest mocks).

export interface CodeComponentPropEditPayload {
  nodeId: string;
  propPath: string;
  value: string;
}

export type CodeComponentPropEditHandler = (event: CodeComponentPropEditPayload) => void;

let _handler: CodeComponentPropEditHandler | null = null;

export function registerCodeComponentPropEditHandler(handler: CodeComponentPropEditHandler): void {
  _handler = handler;
}

export function dispatchCodeComponentPropEdit(event: CodeComponentPropEditPayload): boolean {
  if (!_handler) return false;
  _handler(event);
  return true;
}
