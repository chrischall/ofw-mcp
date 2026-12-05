// Suite-wide guard: no test may touch the developer's real session cache.
//
// `createSessionCache` resolves its path from MCP_DATA_DIR/HOME, so any test
// that happens to have OFW_USERNAME + OFW_PASSWORD set would read and write
// ~/.ofw-mcp/session.json — making the suite non-hermetic, order-dependent, and
// (worse) able to leave a real file behind. An earlier run of this branch did
// exactly that before this file existed.
//
// Three independent guards, deliberately belt-and-braces:
//   1. The cache is OFF by default, so the ordinary suite never constructs one.
//   2. The path is pinned into a temp dir anyway, so a test that turns the cache
//      ON to exercise it still cannot reach $HOME.
//   3. HOME itself is a temp dir for the whole process, so even a path resolved
//      from os.homedir() lands in a sandbox this run owns.
//
// A cache test opts in with `process.env.OFW_SESSION_CACHE = 'true'` and gets
// the temp path for free.
import { beforeEach, afterAll } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installHomeLeakGuard, isolateStateDir } from '@chrischall/mcp-utils/test';
import { resetCredentialRejections } from '../src/auth-password.js';

// Guards 1 and 2: before every test the cache is off and its path is pinned
// into a temp dir this run owns (removed in afterAll). `realHome` is
// os.homedir() as it was BEFORE the redirect below.
const { realHome } = isolateStateDir({
  prefix: 'ofw-test-cache-',
  env: { OFW_SESSION_CACHE: 'false', OFW_SESSION_FILE: (dir) => join(dir, 'session.json') },
});

// The developer's real ~/.ofw-mcp is THEIR data — a locally-run server keeps
// its live session there. The kit's guard samples it now and fails the run if
// a test created or wrote to it, and never deletes it: its existence proves
// nothing about this run (the old tripwire removed it recursively, #390).
installHomeLeakGuard({ home: realHome, stateDirs: ['.ofw-mcp'] });

// Guard 3. os.homedir() reads HOME (USERPROFILE on Windows) on every call, so
// pointing it at a sandbox redirects the one fallback no OFW_* variable can
// reach. Done HERE, at import, rather than with isolateStateDir's per-test
// `home: true`, so a path resolved while test files load is sandboxed too.
const TEST_HOME = mkdtempSync(join(tmpdir(), 'ofw-test-home-'));
const PREV_HOME = process.env.HOME;
const PREV_USERPROFILE = process.env.USERPROFILE;
process.env.HOME = TEST_HOME;
process.env.USERPROFILE = TEST_HOME;

beforeEach(() => {
  // The confirm gate reads MCP_CONFIRM_MODE / _TTL_SECONDS / _SECRET. Tests
  // exercise the fleet DEFAULTS (ask-user, 600 s, a per-process key); a
  // developer's shell exporting one of these must not change the outcome.
  delete process.env.MCP_CONFIRM_MODE;
  delete process.env.MCP_CONFIRM_TTL_SECONDS;
  delete process.env.MCP_CONFIRM_SECRET;
  // The login rejection latch is process-wide; one test's rejected fixture
  // credentials must not refuse the next test's login.
  resetCredentialRejections();
});

afterAll(() => {
  // The tripwire, and why the env guards above are not enough on their own:
  // they work through process.env, and a client that reads an INJECTED env
  // bypasses them completely — the path resolver then falls back to
  // os.homedir(). Fixing exactly that plumbing in schoolpass-mcp is what
  // created a real file under $HOME. So assert the outcome, in the sandbox
  // HOME: anything there was written by this run, and deleting it is safe.
  const leaked = join(TEST_HOME, '.ofw-mcp');
  const leakedInSandbox = existsSync(leaked);
  rmSync(TEST_HOME, { recursive: true, force: true });
  if (PREV_HOME === undefined) delete process.env.HOME; else process.env.HOME = PREV_HOME;
  if (PREV_USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = PREV_USERPROFILE;

  if (leakedInSandbox) {
    throw new Error(
      'A test wrote a session cache under the home directory (caught in the sandbox ' +
        'HOME and removed). The suite must never touch the real home directory — inject ' +
        'OFW_SESSION_CACHE=false (or a temp OFW_SESSION_FILE) into the env that test hands the client.',
    );
  }
});
