// NOTE: keep this a plain object — importing "vitest/config" pulls vite's
// ambient types into tsc --noEmit and conflicts with @types/node's fetch
// AbortSignal declarations.
export default {
  test: {
    setupFiles: ["tests/setup/no-live-memory.ts"],
  },
};
