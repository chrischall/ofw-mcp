import { defineFleetConfig } from '@chrischall/mcp-utils/test/vitest';

// Coverage-enforced: `npm run test:coverage` (wired into CI) fails the build
// on any regression below 100% over src/** (minus the stdio entry src/index.ts).
// Genuinely-unreachable defensive branches are excluded inline with
// `/* v8 ignore next */`. The bare `npm test` stays coverage-free.
export default defineFleetConfig({
  // Forces the session cache off and pins its path into a temp dir, so no
  // test can read or write the developer's real ~/.ofw-mcp — see tests/_setup.ts.
  setupFiles: ['./tests/_setup.ts'],
  // `.claude/**` is in the fleet defaults; this also skips a manual
  // `git worktree add` into the tree (a worktree's tests run against ITS src/).
  exclude: ['**/worktrees/**'],
  coverage100: true,
});
