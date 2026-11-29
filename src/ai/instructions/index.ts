// Pure barrel re-exporting shared writer instructions, dialect rules, and offline manuals.
// IMPORTANT: Never import react, jotai, node:*, or @/ aliases here — this module
// is statically imported by server/mcp-bridge.ts (loaded by vite.config.ts in Node).

export {
  DIALECT_CARD,
  SHARED_WRITER_DIRECTIVE,
  composeSystemInstructions,
  getOfflineManual,
} from './shared-writer';
