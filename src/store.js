'use strict';

/**
 * طبقة البيانات.
 * - لو فيه DATABASE_URL (Postgres، زي Neon) بيستخدم pg.
 * - غير كده بيستخدم SQLite محلي في data/chat.db (للتشغيل على الجهاز).
 * نفس الاستعلامات للاتنين، الفرق بس في طريقة التنفيذ.
 */

const fs = require('fs');
const path = require('path');

const nowIso = () => new Date().toISOString();

function toPostgresParams(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

const SQLITE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    username      TEXT NOT NULL UNIQUE,
    name          TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    invite_code   TEXT NOT NULL UNIQUE,
    avatar_color  TEXT NOT NULL DEFAULT '#B23A5B',
    created_at    TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS conversations (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS conversation_members (
    conversation_id      INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    user_id              INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    last_read_message_id INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (conversation_id, user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS messages (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    sender_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind            TEXT NOT NULL DEFAULT 'text',
    body            TEXT NOT NULL DEFAULT '',
    image           TEXT,
    created_at      TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS media (
    id         TEXT PRIMARY KEY,
    mime       TEXT NOT NULL,
    bytes      BLOB NOT NULL,
    created_at TEXT NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, id)',
  'CREATE INDEX IF NOT EXISTS idx_members_user ON conversation_members(user_id)',
];

const POSTGRES_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
    id            SERIAL PRIMARY KEY,
    username      TEXT NOT NULL UNIQUE,
    name          TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    invite_code   TEXT NOT NULL UNIQUE,
    avatar_color  TEXT NOT NULL DEFAULT '#B23A5B',
    created_at    TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS conversations (
    id         SERIAL PRIMARY KEY,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS conversation_members (
    conversation_id      INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    user_id              INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    last_read_message_id INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (conversation_id, user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS messages (
    id              SERIAL PRIMARY KEY,
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    sender_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind            TEXT NOT NULL DEFAULT 'text',
    body            TEXT NOT NULL DEFAULT '',
    image           TEXT,
    created_at      TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS media (
    id         TEXT PRIMARY KEY,
    mime       TEXT NOT NULL,
    bytes      BYTEA NOT NULL,
    created_at TEXT NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, id)',
  'CREATE INDEX IF NOT EXISTS idx_members_user ON conversation_members(user_id)',
];

function makeStore({ get, all, run, exec, schema, kind }) {
  const store = {
    kind,

    async init() {
      for (const statement of schema) await exec(statement);
    },

    async countUsers() {
      const row = await get('SELECT COUNT(*) AS n FROM users');
      return Number(row ? row.n : 0);
    },
    findUserByUsername: (username) => get('SELECT * FROM users WHERE username = ?', [username]),
    findUserById: (id) => get('SELECT * FROM users WHERE id = ?', [id]),
    findUserByInviteCode: (code) => get('SELECT * FROM users WHERE invite_code = ?', [code]),
    createUser: ({ username, name, passwordHash, inviteCode, avatarColor }) =>
      get(`INSERT INTO users (username, name, password_hash, invite_code, avatar_color, created_at)
           VALUES (?,?,?,?,?,?) RETURNING *`,
        [username, name, passwordHash, inviteCode, avatarColor, nowIso()]),
    updateUserName: (id, name) =>
      get('UPDATE users SET name = ? WHERE id = ? RETURNING *', [name, id]),

    createSession: (token, userId, expiresAt) =>
      run('INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?,?,?,?)',
        [token, userId, nowIso(), expiresAt]),
    findSession: (token) => get('SELECT user_id, expires_at FROM sessions WHERE token = ?', [token]),
    deleteSession: (token) => run('DELETE FROM sessions WHERE token = ?', [token]),

    async ensureConversation(userA, userB) {
      const existing = await get(`SELECT m1.conversation_id AS id
        FROM conversation_members m1
        JOIN conversation_members m2 ON m2.conversation_id = m1.conversation_id
        WHERE m1.user_id = ? AND m2.user_id = ?
        LIMIT 1`, [userA, userB]);
      if (existing) return Number(existing.id);

      const created = await get('INSERT INTO conversations (created_at) VALUES (?) RETURNING id', [nowIso()]);
      const id = Number(created.id);
      await run('INSERT INTO conversation_members (conversation_id, user_id, last_read_message_id) VALUES (?,?,0)', [id, userA]);
      await run('INSERT INTO conversation_members (conversation_id, user_id, last_read_message_id) VALUES (?,?,0)', [id, userB]);
      return id;
    },
    async conversationIdsFor(userId) {
      const rows = await all('SELECT conversation_id FROM conversation_members WHERE user_id = ?', [userId]);
      return rows.map((r) => Number(r.conversation_id));
    },
    async isMember(conversationId, userId) {
      const row = await get('SELECT 1 AS ok FROM conversation_members WHERE conversation_id = ? AND user_id = ?',
        [conversationId, userId]);
      return Boolean(row);
    },
    async memberIds(conversationId) {
      const rows = await all('SELECT user_id FROM conversation_members WHERE conversation_id = ?', [conversationId]);
      return rows.map((r) => Number(r.user_id));
    },
    async conversationSummary(conversationId, userId) {
      const me = await get(`SELECT last_read_message_id AS last_read FROM conversation_members
                            WHERE conversation_id = ? AND user_id = ?`, [conversationId, userId]);
      if (!me) return null;

      const partner = await get(`SELECT u.*, cm.last_read_message_id AS partner_read
        FROM conversation_members cm
        JOIN users u ON u.id = cm.user_id
        WHERE cm.conversation_id = ? AND cm.user_id <> ?
        LIMIT 1`, [conversationId, userId]);

      const last = await get('SELECT * FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 1', [conversationId]);
      const unreadRow = await get(`SELECT COUNT(*) AS n FROM messages
        WHERE conversation_id = ? AND sender_id <> ? AND id > ?`,
        [conversationId, userId, Number(me.last_read)]);
      const conv = await get('SELECT created_at FROM conversations WHERE id = ?', [conversationId]);

      return {
        id: conversationId,
        createdAt: conv ? conv.created_at : null,
        partner: partner
          ? { id: Number(partner.id), name: partner.name, username: partner.username, avatarColor: partner.avatar_color }
          : null,
        lastMessage: last || null,
        partnerLastRead: partner ? Number(partner.partner_read) : 0,
        myLastRead: Number(me.last_read),
        unread: Number(unreadRow ? unreadRow.n : 0),
      };
    },

    insertMessage: ({ conversationId, senderId, kind, body, image }) =>
      get(`INSERT INTO messages (conversation_id, sender_id, kind, body, image, created_at)
           VALUES (?,?,?,?,?,?) RETURNING *`,
        [conversationId, senderId, kind, body, image, nowIso()]),
    async listMessages(conversationId, { before = 0, limit = 80 } = {}) {
      const rows = before
        ? await all('SELECT * FROM messages WHERE conversation_id = ? AND id < ? ORDER BY id DESC LIMIT ?',
          [conversationId, before, limit])
        : await all('SELECT * FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT ?',
          [conversationId, limit]);
      return rows.reverse();
    },
    async lastMessageId(conversationId) {
      const row = await get('SELECT id FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 1', [conversationId]);
      return row ? Number(row.id) : 0;
    },
    markRead: (conversationId, userId, messageId) =>
      run(`UPDATE conversation_members SET last_read_message_id = ?
           WHERE conversation_id = ? AND user_id = ? AND last_read_message_id < ?`,
        [messageId, conversationId, userId, messageId]),

    putMedia: ({ id, mime, bytes }) =>
      run('INSERT INTO media (id, mime, bytes, created_at) VALUES (?,?,?,?)', [id, mime, bytes, nowIso()]),
    getMedia: (id) => get('SELECT mime, bytes FROM media WHERE id = ?', [id]),
  };

  return store;
}

function createSqliteStore(dataDir) {
  const Database = require('better-sqlite3');
  const dir = dataDir ? path.resolve(dataDir) : path.join(__dirname, '..', 'data');
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(path.join(dir, 'chat.db'));
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  const store = makeStore({
    kind: 'sqlite',
    schema: SQLITE_SCHEMA,
    async exec(sql) { db.exec(sql); },
    async run(sql, params = []) { return db.prepare(sql).run(params); },
    async get(sql, params = []) { return db.prepare(sql).get(params) || null; },
    async all(sql, params = []) { return db.prepare(sql).all(params); },
  });
  store.dataDir = dir;
  return store;
}

function makePostgresStore(query) {
  const q = (sql, params = []) => query(toPostgresParams(sql), params);
  return makeStore({
    kind: 'postgres',
    schema: POSTGRES_SCHEMA,
    async exec(sql) { await q(sql); },
    async run(sql, params) { return q(sql, params); },
    async get(sql, params) {
      const res = await q(sql, params);
      return (res.rows && res.rows[0]) || null;
    },
    async all(sql, params) {
      const res = await q(sql, params);
      return (res.rows || []);
    },
  });
}

function createPostgresStore(connectionString) {
  const { Pool } = require('pg');
  const needsSsl = /sslmode=require|neon\.tech|supabase|render\.com/i.test(connectionString);
  const pool = new Pool({
    connectionString,
    max: 5,
    idleTimeoutMillis: 30000,
    ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
  });
  const store = makePostgresStore((sql, params) => pool.query(sql, params));
  store.close = () => pool.end();
  return store;
}

function createStore() {
  const url = process.env.DATABASE_URL;
  if (url && /^postgres(ql)?:\/\//.test(url)) return createPostgresStore(url);
  return createSqliteStore(process.env.DATA_DIR);
}

module.exports = { createStore, makePostgresStore, createSqliteStore };
