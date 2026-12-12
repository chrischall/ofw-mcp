import { describe, it, expect, afterEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NodeSqlDriver, OFWCache } from '../../src/cache/node.js';
import type { MessageRow } from '../../src/cache/store.js';

// The OFW core only issues single-statement writes, so NodeSqlDriver.transaction
// isn't reached through the store surface. It's part of the SqlDriver contract
// (and the later Durable Object backend / batch writes will use it), so cover
// the commit and rollback paths here directly.

describe('NodeSqlDriver', () => {
  let db: DatabaseSync;

  afterEach(() => {
    db.close();
  });

  it('commits a transaction and supports execScript/run/get/all', () => {
    db = new DatabaseSync(':memory:');
    const driver = new NodeSqlDriver(db);
    driver.execScript('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
    driver.transaction(() => {
      driver.run('INSERT INTO t (id, v) VALUES (?, ?)', [1, 'a']);
      driver.run('INSERT INTO t (id, v) VALUES (?, ?)', [2, 'b']);
    });
    expect(driver.get('SELECT v FROM t WHERE id = ?', [1])).toEqual({ v: 'a' });
    expect(driver.all('SELECT id FROM t ORDER BY id', [])).toEqual([{ id: 1 }, { id: 2 }]);
  });

  it('rolls back and rethrows when the transaction body throws', () => {
    db = new DatabaseSync(':memory:');
    const driver = new NodeSqlDriver(db);
    driver.execScript('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    expect(() =>
      driver.transaction(() => {
        driver.run('INSERT INTO t (id) VALUES (?)', [1]);
        throw new Error('boom');
      }),
    ).toThrow('boom');
    // The insert was rolled back.
    expect(driver.all('SELECT id FROM t', [])).toEqual([]);
  });
});

// The `:memory:` path (store.test.ts) skips the on-disk file handling entirely,
// so exercise the disk-backed open here: it creates parent dirs, locks the dir
// and db down to 0700/0600, and re-asserts permissions on the WAL siblings the
// schema write creates.
describe('OFWCache.open (disk-backed)', () => {
  let dir: string;
  let disk: OFWCache;

  afterEach(() => {
    disk.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('creates the db, locks down dir/db/WAL-sibling permissions, and round-trips a row', () => {
    dir = mkdtempSync(join(tmpdir(), 'ofw-cache-disk-'));
    const dbPath = join(dir, 'nested', 'cache.db');
    disk = OFWCache.open(dbPath);

    // A write forces the WAL sibling to exist so the second enforce pass chmods it.
    const row: MessageRow = {
      id: 1, folder: 'inbox', subject: 'S', fromUser: 'A', sentAt: '2026-05-04T12:00:00Z',
      recipients: [], body: 'b', fetchedBodyAt: null, replyToId: null, chainRootId: null, listData: {},
    };
    disk.core.upsertMessage(row);
    expect(disk.core.getMessage(1)?.subject).toBe('S');

    // 0700 dir, 0600 db (mode bits masked out of the full st_mode).
    expect(statSync(join(dir, 'nested')).mode & 0o777).toBe(0o700);
    expect(statSync(dbPath).mode & 0o777).toBe(0o600);
    if (statSync(`${dbPath}-wal`, { throwIfNoEntry: false })) {
      expect(statSync(`${dbPath}-wal`).mode & 0o777).toBe(0o600);
    }
  });
});

// The resume_page migration is an idempotent `ALTER TABLE ADD COLUMN` run on
// every open. On a fresh DB it adds the column; reopening the SAME on-disk DB
// re-runs it against an already-migrated schema, where SQLite throws "duplicate
// column name" — the constructor's try/catch must swallow that so a second open
// succeeds and the persisted resume cursor survives.
describe('OFWCacheCore resume_page migration (idempotent re-open)', () => {
  let dir: string;

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('survives a reopen and preserves the resume cursor', () => {
    dir = mkdtempSync(join(tmpdir(), 'ofw-cache-migrate-'));
    const dbPath = join(dir, 'cache.db');

    const first = OFWCache.open(dbPath);
    first.core.setSyncState('sent', { lastSyncAt: '2026-07-14T00:00:00Z', newestId: 42, resumePage: 5 });
    first.close();

    // Reopen: the migration runs again against the existing column → catch path.
    const second = OFWCache.open(dbPath);
    expect(second.core.getSyncState('sent')).toEqual({
      lastSyncAt: '2026-07-14T00:00:00Z', newestId: 42, resumePage: 5,
    });
    second.close();
  });
});

describe('OFWCacheCore requireString guard', () => {
  let disk: OFWCache;
  afterEach(() => disk.close());

  it('throws a descriptive error when a required string column is undefined or null', () => {
    disk = OFWCache.open(':memory:');
    // folder is a NOT NULL string column — undefined and null must both throw
    // with the value named, covering both ternary branches of requireString.
    const base: MessageRow = {
      id: 1, folder: 'inbox', subject: 'S', fromUser: 'A', sentAt: '2026-05-04T12:00:00Z',
      recipients: [], body: 'b', fetchedBodyAt: null, replyToId: null, chainRootId: null, listData: {},
    };
    expect(() => disk.core.upsertMessage({ ...base, folder: undefined as never }))
      .toThrow(/cache: messages\.folder is required \(got undefined\)/);
    expect(() => disk.core.upsertMessage({ ...base, subject: null as never }))
      .toThrow(/cache: messages\.subject is required \(got null\)/);
  });
});

// Schema v4 (issue #479): first_cached_at. A DB from before it gains the
// column on open, keeps NULL for every row it already held (their first-cache
// time is unknown, and a backfilled guess would read as fact), and records the
// time for rows inserted from then on — on INSERT only, never on update.
describe('OFWCacheCore first_cached_at migration (schema v4)', () => {
  let dir: string;

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('adds the column to a pre-v4 DB; old rows report null, new rows a time that a re-sync never moves', () => {
    dir = mkdtempSync(join(tmpdir(), 'ofw-cache-v4-'));
    const dbPath = join(dir, 'cache.db');
    // A v3 messages table, as an older release created it, holding one row.
    const raw = new DatabaseSync(dbPath);
    raw.exec(`CREATE TABLE messages (
      id INTEGER PRIMARY KEY, folder TEXT NOT NULL, subject TEXT NOT NULL, from_user TEXT NOT NULL,
      sent_at TEXT NOT NULL, recipients_json TEXT NOT NULL, body TEXT, fetched_body_at TEXT,
      reply_to_id INTEGER, chain_root_id INTEGER, list_data_json TEXT NOT NULL, last_seen_at TEXT NOT NULL)`);
    raw.exec(`INSERT INTO messages VALUES (1, 'inbox', 'Old', '', '2026-12-01T09:00:00', '[]', NULL, NULL, NULL, NULL, '{}', '2026-12-01T09:05:00Z')`);
    raw.close();

    const cache = OFWCache.open(dbPath);
    try {
      expect(cache.core.getMeta('schema_version')).toBe('4');
      const row: MessageRow = {
        id: 2, folder: 'inbox', subject: 'New', fromUser: '', sentAt: '2026-12-11T09:00:00',
        recipients: [], body: null, fetchedBodyAt: null, replyToId: null, chainRootId: null, listData: {},
      };
      cache.core.upsertMessage(row);
      // Re-upserting the pre-v4 row (a later sync) must not invent a time for it.
      cache.core.upsertMessage({ ...row, id: 1, subject: 'Old' });
      const before = new Map(cache.core.getFirstCachedAt([1, 2, 99]).map((r) => [r.id, r.firstCachedAt]));
      expect(before.get(1)).toBeNull();
      expect(before.get(2)).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
      expect(before.has(99)).toBe(false);
      // An update of the v4 row keeps its first-cache time.
      cache.core.upsertMessage({ ...row, body: 'opened', fetchedBodyAt: '2026-12-12T00:00:00Z' });
      expect(cache.core.getFirstCachedAt([2])[0].firstCachedAt).toBe(before.get(2));
      expect(cache.core.getFirstCachedAt([])).toEqual([]);
    } finally {
      cache.close();
    }
  });
});
