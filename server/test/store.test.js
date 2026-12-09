// Supabase write-through store: row changes are captured by triggers and replicated in ordered batches.
// A recording fake stands in for the Postgres pool; the SQL itself was applied to the real Supabase project.
import test from 'node:test';
import assert from 'node:assert/strict';
import { connect } from '../store.js';
import { createApp } from '../app.js';
import { openDb } from '../db.js';

const quiet = { log() {}, warn() {}, error() {} };
const cfg = { dbFile: ':memory:', startingBalance: 1_000_000, offline: true, llmEnabled: false, anthropicKey: '', finnhubKey: '', modelTick: 'claude-haiku-5-5', llmMonthlyCapUsd: 75, allowClosedFills: true, lotteryBackfillFrom: '2020-01-01' };

function fakePool({ fail = false } = {}) {
  const log = [];
  const state = { fail };
  const run = async (sql, params) => {
    if (state.fail && /^INSERT/.test(sql)) throw new Error('network down');
    log.push({ sql: String(sql), params });
    return { rows: [] };
  };
  return { log, state, query: run, connect: async () => ({ query: run, release() {} }), end: async () => {} };
}

test('seed rows from Postgres are loaded into the working set', () => {
  const db = openDb(':memory:', { seed: { kv: [{ key: 'a', value: '1' }], users: [{ key: 'bob', name: 'Bob', salt: 's', hash: 'h', player_id: 'p1', created_at: 5, last_login: null }], unknown_table: [{ x: 1 }] } });
  assert.equal(db.get('SELECT value FROM kv WHERE key = ?', 'a').value, '1');
  assert.equal(db.get('SELECT player_id FROM users WHERE key = ?', 'bob').player_id, 'p1');
});

test('writes are replicated: users, ledger (append-only) and balances (upsert)', async () => {
  const pool = fakePool();
  const store = await connect('postgres://x', quiet, { pool });
  const app = createApp(cfg, quiet, { store, seed: {} });
  app.auth.register('Alice', 'secret1');
  assert.ok(store.status().pending > 0);
  await store.flush();
  assert.equal(store.status().pending, 0);
  const sql = pool.log.map((l) => l.sql).join('\n');
  assert.match(sql, /INSERT INTO "users"/);
  assert.match(sql, /INSERT INTO "transactions"[^;]*ON CONFLICT \("id"\) DO NOTHING/);
  assert.match(sql, /INSERT INTO "balances"[^;]*DO UPDATE SET "balance" = EXCLUDED."balance"/);
  assert.match(sql, /^BEGIN/m);
  assert.match(sql, /^COMMIT/m);
  const users = pool.log.find((l) => /INSERT INTO "users"/.test(l.sql));
  assert.ok(users.params.includes('alice'));
  await store.close();
  app.stop();
});

test('a failed flush keeps the changes and retries', async () => {
  const pool = fakePool({ fail: true });
  const store = await connect('postgres://x', quiet, { pool });
  const app = createApp(cfg, quiet, { store, seed: {} });
  app.auth.register('Bob', 'secret1');
  const before = store.status().pending;
  await assert.rejects(store.flush(), /network down/);
  assert.equal(store.status().pending, before);
  assert.match(store.status().lastError, /network down/);
  pool.state.fail = false;
  await store.flush();
  assert.equal(store.status().pending, 0);
  await store.close();
  app.stop();
});

test('restart: rows replicated from one server load into the next with accounts and balances intact', async () => {
  const rows = {};
  // capture what the first server replicates, as Postgres would hold it
  const pool = fakePool();
  const store = await connect('postgres://x', quiet, { pool });
  const app = createApp(cfg, quiet, { store, seed: {} });
  const { player } = app.auth.register('Carol', 'secret1');
  for (const t of ['users', 'players', 'accounts', 'balances', 'transactions', 'entries', 'kv']) rows[t] = app.db.all(`SELECT * FROM ${t}`);
  await store.close();
  app.stop();
  const store2 = await connect('postgres://x', quiet, { pool: fakePool() });
  const app2 = createApp(cfg, quiet, { store: store2, seed: rows });
  const again = app2.auth.login('carol', 'secret1');
  assert.equal(again.player.id, player.id);
  assert.equal(again.player.balance, cfg.startingBalance);
  assert.equal(app2.ledger.reconcile().ok, true);
  await store2.close();
  app2.stop();
});

test('a table or column the Supabase database lacks is created before the first flush (no endless failed flushes)', async () => {
  const pool = fakePool();
  const run = pool.query;
  // Postgres knows every table except agent_events, and orders lacks its model column
  pool.query = async (sql, params) => {
    if (/information_schema\.columns/.test(sql)) {
      const db = openDb(':memory:');
      const rows = [];
      for (const { name } of db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")) {
        if (name === 'agent_events') continue;
        for (const c of db.all(`PRAGMA table_info("${name}")`)) if (!(name === 'orders' && c.name === 'model')) rows.push({ table_name: name, column_name: c.name });
      }
      return { rows };
    }
    return run(sql, params);
  };
  const store = await connect('postgres://x', quiet, { pool });
  const app = createApp(cfg, quiet, { store, seed: {} });
  app.auth.register('Cara', 'secret1');
  await store.flush();
  const ddl = pool.log.map((l) => l.sql).filter((s) => /^(CREATE TABLE|ALTER TABLE)/.test(s));
  assert.equal(ddl.length, 2, ddl.join('\n'));
  assert.match(ddl.join('\n'), /CREATE TABLE IF NOT EXISTS "agent_events" \("id" BIGINT.*PRIMARY KEY \("id"\)\)/);
  assert.match(ddl.join('\n'), /ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "model" TEXT/);
  await store.close();
  app.stop();
});

test('restarting on the same working file does not queue the seeded rows for re-upload', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'firm-store-'));
  const file = join(dir, 'firm.db');
  const s1 = await connect('postgres://x', quiet, { pool: fakePool() });
  const a1 = createApp({ ...cfg, dbFile: file }, quiet, { store: s1, seed: {} });
  await s1.flush(); await s1.close(); a1.stop(); a1.db.close?.();
  // second boot on the same disk: Postgres hands back its rows as the seed
  const seed = { kv: [{ key: 'k1', value: '"v"' }], bars: [{ symbol: 'AAA', kind: '1d', json: '[]', as_of: 1, fetched_at: 1 }] };
  const db = openDb(file, { seed });
  assert.equal(db.get("SELECT COUNT(*) AS n FROM _changes").n, 0, 'nothing queued by the seed');
  assert.equal(db.get("SELECT value FROM kv WHERE key = 'k1'").value, '"v"');
  db.close?.();
  rmSync(dir, { recursive: true, force: true });
});

test('no-op writes are not replicated: an unchanged kv value or an UPDATE that changes nothing', async () => {
  const pool = fakePool();
  const store = await connect('postgres://x', quiet, { pool });
  const app = createApp(cfg, quiet, { store, seed: {} });
  await store.flush();
  app.db.kvSet('probe', { a: 1 });
  assert.equal(app.db.get("SELECT COUNT(*) AS n FROM _changes WHERE tbl = 'kv'").n, 1);
  await store.flush();
  app.db.kvSet('probe', { a: 1 }); // same value again
  app.db.run("UPDATE kv SET value = value WHERE key = 'probe'"); // an update that changes nothing
  assert.equal(app.db.get("SELECT COUNT(*) AS n FROM _changes WHERE tbl = 'kv'").n, 0, 'nothing queued');
  app.db.kvSet('probe', { a: 2 });
  assert.equal(app.db.get("SELECT COUNT(*) AS n FROM _changes WHERE tbl = 'kv'").n, 1, 'a real change is');
  await store.close();
  app.stop();
});
