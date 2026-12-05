import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_FRESHNESS_TTL_SECONDS, getAllowMarkRead, getAttachmentsDir, getCacheDbPath, getCalendarWritesAllowed, getConfirmMarkRead, getDefaultInlineAttachments, getCacheDir, getExpenseOnly, getExpenseUploadOnly, getFetchUnreadBodies, getFreshnessTtlSeconds, getSyncMaxRequests, getUploadDir, getWriteMode } from '../src/config.js';

describe('getCacheDbPath', () => {
  let tmp: string;
  let originalCacheDir: string | undefined;
  let originalUsername: string | undefined;
  let originalIdentity: string | undefined;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'ofw-cache-'));
    originalCacheDir = process.env.OFW_CACHE_DIR;
    originalUsername = process.env.OFW_USERNAME;
    originalIdentity = process.env.OFW_CACHE_IDENTITY;
    process.env.OFW_CACHE_DIR = tmp;
    process.env.OFW_USERNAME = 'test@example.com';
    delete process.env.OFW_CACHE_IDENTITY;
  });

  afterEach(() => {
    if (originalCacheDir === undefined) delete process.env.OFW_CACHE_DIR;
    else process.env.OFW_CACHE_DIR = originalCacheDir;
    if (originalUsername === undefined) delete process.env.OFW_USERNAME;
    else process.env.OFW_USERNAME = originalUsername;
    if (originalIdentity === undefined) delete process.env.OFW_CACHE_IDENTITY;
    else process.env.OFW_CACHE_IDENTITY = originalIdentity;
    rmSync(tmp, { recursive: true, force: true });
  });

  it('returns a path inside OFW_CACHE_DIR with a 16-char hash filename', () => {
    const path = getCacheDbPath();
    expect(path.startsWith(tmp)).toBe(true);
    const filename = path.slice(tmp.length + 1);
    expect(filename).toMatch(/^[0-9a-f]{16}\.db$/);
  });

  it('returns the same path for the same username', () => {
    expect(getCacheDbPath()).toBe(getCacheDbPath());
  });

  it('returns different paths for different usernames', () => {
    const a = getCacheDbPath();
    process.env.OFW_USERNAME = 'other@example.com';
    const b = getCacheDbPath();
    expect(a).not.toBe(b);
  });

  it('uses OFW_CACHE_IDENTITY when set (fetchproxy-only auth, no username)', () => {
    delete process.env.OFW_USERNAME;
    process.env.OFW_CACHE_IDENTITY = 'browser-session';
    const path = getCacheDbPath();
    const filename = path.slice(tmp.length + 1);
    expect(filename).toMatch(/^[0-9a-f]{16}\.db$/);
  });

  it('prefers OFW_CACHE_IDENTITY over OFW_USERNAME when both are set', () => {
    process.env.OFW_USERNAME = 'me@example.com';
    process.env.OFW_CACHE_IDENTITY = 'override';
    const a = getCacheDbPath();
    delete process.env.OFW_CACHE_IDENTITY;
    const b = getCacheDbPath();
    expect(a).not.toBe(b);
  });

  it('falls back to "_default" when neither OFW_USERNAME nor OFW_CACHE_IDENTITY is set', () => {
    delete process.env.OFW_USERNAME;
    // Single-user fetchproxy install: cache is keyed on the placeholder.
    // Multi-account users should set OFW_CACHE_IDENTITY explicitly.
    expect(() => getCacheDbPath()).not.toThrow();
    const path = getCacheDbPath();
    expect(path.startsWith(tmp)).toBe(true);
  });
});

describe('getAttachmentsDir', () => {
  let originalAttachmentsDir: string | undefined;

  beforeEach(() => {
    originalAttachmentsDir = process.env.OFW_ATTACHMENTS_DIR;
    delete process.env.OFW_ATTACHMENTS_DIR;
  });

  afterEach(() => {
    if (originalAttachmentsDir === undefined) delete process.env.OFW_ATTACHMENTS_DIR;
    else process.env.OFW_ATTACHMENTS_DIR = originalAttachmentsDir;
  });

  it('defaults to ~/Downloads/ofw-mcp so sandboxed MCP hosts can read the file', () => {
    expect(getAttachmentsDir()).toBe(join(homedir(), 'Downloads', 'ofw-mcp'));
  });

  it('honors OFW_ATTACHMENTS_DIR override', () => {
    process.env.OFW_ATTACHMENTS_DIR = '/custom/attachments';
    expect(getAttachmentsDir()).toBe('/custom/attachments');
  });

  it('treats an unexpanded mcpb placeholder as unset', () => {
    process.env.OFW_ATTACHMENTS_DIR = '${user_config.ofw_attachments_dir}';
    expect(getAttachmentsDir()).toBe(join(homedir(), 'Downloads', 'ofw-mcp'));
  });
});

describe('getUploadDir', () => {
  let prevUpload: string | undefined;
  let prevAttach: string | undefined;

  beforeEach(() => {
    prevUpload = process.env.OFW_UPLOAD_DIR;
    prevAttach = process.env.OFW_ATTACHMENTS_DIR;
    delete process.env.OFW_UPLOAD_DIR;
    delete process.env.OFW_ATTACHMENTS_DIR;
  });

  afterEach(() => {
    if (prevUpload === undefined) delete process.env.OFW_UPLOAD_DIR; else process.env.OFW_UPLOAD_DIR = prevUpload;
    if (prevAttach === undefined) delete process.env.OFW_ATTACHMENTS_DIR; else process.env.OFW_ATTACHMENTS_DIR = prevAttach;
  });

  it('defaults to the attachments dir', () => {
    expect(getUploadDir()).toBe(join(homedir(), 'Downloads', 'ofw-mcp'));
    process.env.OFW_ATTACHMENTS_DIR = '/custom/attachments';
    expect(getUploadDir()).toBe('/custom/attachments');
  });

  it('honors OFW_UPLOAD_DIR, ignoring a blank value', () => {
    process.env.OFW_UPLOAD_DIR = '  ';
    expect(getUploadDir()).toBe(join(homedir(), 'Downloads', 'ofw-mcp'));
    process.env.OFW_UPLOAD_DIR = ' /outbox ';
    expect(getUploadDir()).toBe('/outbox');
  });

  it('treats an unexpanded mcpb placeholder as unset', () => {
    process.env.OFW_UPLOAD_DIR = '${user_config.ofw_upload_dir}';
    process.env.OFW_ATTACHMENTS_DIR = '${user_config.ofw_attachments_dir}';
    expect(getUploadDir()).toBe(join(homedir(), 'Downloads', 'ofw-mcp'));
  });
});

describe('getDefaultInlineAttachments', () => {
  let original: string | undefined;

  beforeEach(() => {
    original = process.env.OFW_INLINE_ATTACHMENTS;
    delete process.env.OFW_INLINE_ATTACHMENTS;
  });

  afterEach(() => {
    if (original === undefined) delete process.env.OFW_INLINE_ATTACHMENTS;
    else process.env.OFW_INLINE_ATTACHMENTS = original;
  });

  it('defaults to false when unset', () => {
    expect(getDefaultInlineAttachments()).toBe(false);
  });

  it.each(['true', 'TRUE', 'True', '1', 'yes', 'on', ' true '])('treats %j as true', (val) => {
    process.env.OFW_INLINE_ATTACHMENTS = val;
    expect(getDefaultInlineAttachments()).toBe(true);
  });

  it.each(['false', '0', 'no', 'off', '', 'maybe'])('treats %j as false', (val) => {
    process.env.OFW_INLINE_ATTACHMENTS = val;
    expect(getDefaultInlineAttachments()).toBe(false);
  });
});

describe('getCacheDir', () => {
  it('honors OFW_CACHE_DIR when set, else falls back to ~/.cache/ofw-mcp', () => {
    const orig = process.env.OFW_CACHE_DIR;
    try {
      process.env.OFW_CACHE_DIR = '/tmp/custom-cache';
      expect(getCacheDir()).toBe('/tmp/custom-cache');
      // An mcpb install passes an unset optional user_config through as its
      // literal placeholder; that must fall back, not become a directory name.
      process.env.OFW_CACHE_DIR = '${user_config.ofw_cache_dir}';
      expect(getCacheDir()).toBe(join(homedir(), '.cache', 'ofw-mcp'));
      delete process.env.OFW_CACHE_DIR;
      expect(getCacheDir()).toBe(join(homedir(), '.cache', 'ofw-mcp'));
    } finally {
      if (orig === undefined) delete process.env.OFW_CACHE_DIR;
      else process.env.OFW_CACHE_DIR = orig;
    }
  });
});

describe('getSyncMaxRequests', () => {
  let original: string | undefined;
  beforeEach(() => {
    original = process.env.OFW_SYNC_MAX_REQUESTS;
    delete process.env.OFW_SYNC_MAX_REQUESTS;
  });
  afterEach(() => {
    if (original === undefined) delete process.env.OFW_SYNC_MAX_REQUESTS;
    else process.env.OFW_SYNC_MAX_REQUESTS = original;
  });

  it('is POSITIVE_INFINITY (unbounded) when unset or blank', () => {
    expect(getSyncMaxRequests()).toBe(Number.POSITIVE_INFINITY);
    process.env.OFW_SYNC_MAX_REQUESTS = '   ';
    expect(getSyncMaxRequests()).toBe(Number.POSITIVE_INFINITY);
  });

  it('parses a positive integer (trimmed)', () => {
    process.env.OFW_SYNC_MAX_REQUESTS = '25';
    expect(getSyncMaxRequests()).toBe(25);
    process.env.OFW_SYNC_MAX_REQUESTS = ' 200 ';
    expect(getSyncMaxRequests()).toBe(200);
  });

  it.each(['0', '-5', '12.5', 'abc', 'NaN'])('falls back to unbounded for invalid value %j', (val) => {
    process.env.OFW_SYNC_MAX_REQUESTS = val;
    expect(getSyncMaxRequests()).toBe(Number.POSITIVE_INFINITY);
  });
});

describe('getAllowMarkRead', () => {
  const KEY = 'OFW_ALLOW_MARK_READ';
  let prev: string | undefined;
  beforeEach(() => { prev = process.env[KEY]; delete process.env[KEY]; });
  afterEach(() => {
    if (prev === undefined) delete process.env[KEY];
    else process.env[KEY] = prev;
    vi.restoreAllMocks();
  });

  it('defaults to true when unset or blank — the pre-existing behaviour', () => {
    expect(getAllowMarkRead()).toBe(true);
    process.env[KEY] = '   ';
    expect(getAllowMarkRead()).toBe(true);
  });

  it('accepts the affirmative spellings', () => {
    for (const v of ['1', 'true', 'TRUE', 'yes', 'on', ' true ']) {
      process.env[KEY] = v;
      expect(getAllowMarkRead()).toBe(true);
    }
  });

  it('accepts the negative spellings', () => {
    for (const v of ['0', 'false', 'FALSE', 'no', 'off', ' false ']) {
      process.env[KEY] = v;
      expect(getAllowMarkRead()).toBe(false);
    }
  });

  it('fails closed with a warning on an unrecognized value', () => {
    // A typo is a deliberate attempt to set something. Honouring it as the
    // permissive default would silently keep stamping the record; refusing is
    // both safer and loud (every refusal names its reason).
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.env[KEY] = 'flase';
    expect(getAllowMarkRead()).toBe(false);
    expect(err).toHaveBeenCalledWith(expect.stringContaining('OFW_ALLOW_MARK_READ'));
  });
});

describe('getConfirmMarkRead', () => {
  const KEY = 'OFW_CONFIRM_MARK_READ';
  let prev: string | undefined;
  beforeEach(() => { prev = process.env[KEY]; delete process.env[KEY]; });
  afterEach(() => {
    if (prev === undefined) delete process.env[KEY];
    else process.env[KEY] = prev;
    vi.restoreAllMocks();
  });

  it('defaults to false when unset or blank — the pre-existing behaviour', () => {
    expect(getConfirmMarkRead()).toBe(false);
    process.env[KEY] = '  ';
    expect(getConfirmMarkRead()).toBe(false);
  });

  it('accepts the affirmative spellings', () => {
    for (const v of ['1', 'true', 'TRUE', 'yes', 'on', ' true ']) {
      process.env[KEY] = v;
      expect(getConfirmMarkRead()).toBe(true);
    }
  });

  it('accepts the negative spellings', () => {
    for (const v of ['0', 'false', 'no', 'off']) {
      process.env[KEY] = v;
      expect(getConfirmMarkRead()).toBe(false);
    }
  });

  it('fails closed (confirmation required) with a warning on an unrecognized value', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.env[KEY] = 'ture';
    expect(getConfirmMarkRead()).toBe(true);
    expect(err).toHaveBeenCalledWith(expect.stringContaining('OFW_CONFIRM_MARK_READ'));
  });
});

describe('getFetchUnreadBodies', () => {
  const KEY = 'OFW_FETCH_UNREAD_BODIES';
  let prev: string | undefined;
  beforeEach(() => { prev = process.env[KEY]; delete process.env[KEY]; });
  afterEach(() => {
    if (prev === undefined) delete process.env[KEY];
    else process.env[KEY] = prev;
  });

  it('defaults to false — the pre-existing sync behaviour', () => {
    expect(getFetchUnreadBodies()).toBe(false);
  });

  it('is true only for an affirmative value', () => {
    process.env[KEY] = 'true';
    expect(getFetchUnreadBodies()).toBe(true);
    process.env[KEY] = 'nonsense';
    expect(getFetchUnreadBodies()).toBe(false);
  });
});


describe('expense-only surface restrictions', () => {
  const ONLY = 'OFW_EXPENSE_ONLY';
  const UPLOAD = 'OFW_EXPENSE_UPLOAD_ONLY';
  let prevOnly: string | undefined;
  let prevUpload: string | undefined;

  beforeEach(() => {
    prevOnly = process.env[ONLY];
    prevUpload = process.env[UPLOAD];
    delete process.env[ONLY];
    delete process.env[UPLOAD];
  });

  afterEach(() => {
    if (prevOnly === undefined) delete process.env[ONLY];
    else process.env[ONLY] = prevOnly;
    if (prevUpload === undefined) delete process.env[UPLOAD];
    else process.env[UPLOAD] = prevUpload;
    vi.restoreAllMocks();
  });

  it('defaults to the full tool surface', () => {
    expect(getExpenseOnly()).toBe(false);
    expect(getExpenseUploadOnly()).toBe(false);
  });

  it('OFW_EXPENSE_ONLY restricts the server to expense tools', () => {
    process.env[ONLY] = 'true';
    expect(getExpenseOnly()).toBe(true);
    expect(getExpenseUploadOnly()).toBe(false);
  });

  it('OFW_EXPENSE_UPLOAD_ONLY implies expense-only and removes expense reads', () => {
    process.env[UPLOAD] = 'true';
    expect(getExpenseUploadOnly()).toBe(true);
    expect(getExpenseOnly()).toBe(true);
  });

  it('upload-only wins even if OFW_EXPENSE_ONLY is explicitly false', () => {
    process.env[ONLY] = 'false';
    process.env[UPLOAD] = 'true';
    expect(getExpenseOnly()).toBe(true);
  });

  it('an explicit false leaves the full tool surface', () => {
    process.env[ONLY] = 'off';
    process.env[UPLOAD] = 'false';
    expect(getExpenseUploadOnly()).toBe(false);
    expect(getExpenseOnly()).toBe(false);
  });

  it('fails closed when a restriction flag contains an unrecognized value', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.env[UPLOAD] = 'treu';
    expect(getExpenseUploadOnly()).toBe(true);
    expect(getExpenseOnly()).toBe(true);
    expect(err).toHaveBeenCalledWith(expect.stringContaining('OFW_EXPENSE_UPLOAD_ONLY'));
  });
});

describe('getWriteMode', () => {
  let original: string | undefined;
  beforeEach(() => {
    original = process.env.OFW_WRITE_MODE;
  });
  afterEach(() => {
    if (original === undefined) delete process.env.OFW_WRITE_MODE;
    else process.env.OFW_WRITE_MODE = original;
    vi.restoreAllMocks();
  });

  it('defaults to "all" when unset or blank', () => {
    delete process.env.OFW_WRITE_MODE;
    expect(getWriteMode()).toBe('all');
    process.env.OFW_WRITE_MODE = '   ';
    expect(getWriteMode()).toBe('all');
  });

  it('accepts none/drafts/all, case-insensitive and trimmed', () => {
    process.env.OFW_WRITE_MODE = 'none';
    expect(getWriteMode()).toBe('none');
    process.env.OFW_WRITE_MODE = ' Drafts ';
    expect(getWriteMode()).toBe('drafts');
    process.env.OFW_WRITE_MODE = 'ALL';
    expect(getWriteMode()).toBe('all');
  });

  it('fails closed to "none" on an unrecognized value, warning on stderr', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.env.OFW_WRITE_MODE = 'readonly';
    expect(getWriteMode()).toBe('none');
    expect(err).toHaveBeenCalledWith(expect.stringContaining('Unrecognized OFW_WRITE_MODE "readonly"'));
  });
});

describe('getCalendarWritesAllowed', () => {
  let originalMode: string | undefined;
  let originalFlag: string | undefined;
  beforeEach(() => {
    originalMode = process.env.OFW_WRITE_MODE;
    originalFlag = process.env.OFW_CALENDAR_WRITES;
    delete process.env.OFW_WRITE_MODE;
    delete process.env.OFW_CALENDAR_WRITES;
  });
  afterEach(() => {
    if (originalMode === undefined) delete process.env.OFW_WRITE_MODE;
    else process.env.OFW_WRITE_MODE = originalMode;
    if (originalFlag === undefined) delete process.env.OFW_CALENDAR_WRITES;
    else process.env.OFW_CALENDAR_WRITES = originalFlag;
    vi.restoreAllMocks();
  });

  it('is true in mode "all" regardless of the flag', () => {
    process.env.OFW_WRITE_MODE = 'all';
    expect(getCalendarWritesAllowed()).toBe(true);
    process.env.OFW_CALENDAR_WRITES = 'false';
    expect(getCalendarWritesAllowed()).toBe(true);
  });

  it('is false in mode "drafts" without the flag', () => {
    process.env.OFW_WRITE_MODE = 'drafts';
    expect(getCalendarWritesAllowed()).toBe(false);
    process.env.OFW_CALENDAR_WRITES = 'no';
    expect(getCalendarWritesAllowed()).toBe(false);
  });

  it('is true in mode "drafts" with OFW_CALENDAR_WRITES set', () => {
    process.env.OFW_WRITE_MODE = 'drafts';
    process.env.OFW_CALENDAR_WRITES = 'true';
    expect(getCalendarWritesAllowed()).toBe(true);
  });

  it('never overrides mode "none", including the unrecognized-mode fail-closed path', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.env.OFW_CALENDAR_WRITES = 'true';
    process.env.OFW_WRITE_MODE = 'none';
    expect(getCalendarWritesAllowed()).toBe(false);
    process.env.OFW_WRITE_MODE = 'readonly'; // fails closed to 'none'
    expect(getCalendarWritesAllowed()).toBe(false);
    expect(err).toHaveBeenCalled();
  });
});

describe('getFreshnessTtlSeconds', () => {
  let original: string | undefined;
  beforeEach(() => {
    original = process.env.OFW_FRESHNESS_TTL_SECONDS;
    delete process.env.OFW_FRESHNESS_TTL_SECONDS;
  });
  afterEach(() => {
    if (original === undefined) delete process.env.OFW_FRESHNESS_TTL_SECONDS;
    else process.env.OFW_FRESHNESS_TTL_SECONDS = original;
  });

  it('defaults to 5 minutes when unset or blank', () => {
    expect(getFreshnessTtlSeconds()).toBe(DEFAULT_FRESHNESS_TTL_SECONDS);
    process.env.OFW_FRESHNESS_TTL_SECONDS = '   ';
    expect(getFreshnessTtlSeconds()).toBe(DEFAULT_FRESHNESS_TTL_SECONDS);
  });

  it('honours a positive integer', () => {
    process.env.OFW_FRESHNESS_TTL_SECONDS = '30';
    expect(getFreshnessTtlSeconds()).toBe(30);
  });

  it('falls back to the default on junk rather than widening the window', () => {
    // A bad value must never make stale data pass as fresh for longer, so
    // every unusable input lands on the default instead of Infinity/NaN.
    for (const bad of ['0', '-5', '1.5', 'soon', 'Infinity']) {
      process.env.OFW_FRESHNESS_TTL_SECONDS = bad;
      expect(getFreshnessTtlSeconds()).toBe(DEFAULT_FRESHNESS_TTL_SECONDS);
    }
  });
});
