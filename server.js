'use strict';

const crypto = require('crypto');
const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const { createStore } = require('./src/store');

const PORT = Number(process.env.PORT || 3000);
const SESSION_DAYS = 60;
const AVATAR_COLORS = ['#B23A5B', '#C2703D', '#3F7D74', '#6B5B95', '#B0883A', '#2F6F8F'];
const IMAGE_MIME = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
const MEDIA_ID_RE = /^[a-f0-9]{24}$/;

const store = createStore();

let io;

/* -------------------------------- helpers -------------------------------- */

const nowIso = () => new Date().toISOString();

function makeInviteCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return (async () => {
    for (;;) {
      let raw = '';
      for (let i = 0; i < 6; i += 1) raw += alphabet[crypto.randomInt(alphabet.length)];
      const code = `${raw.slice(0, 3)}-${raw.slice(3)}`;
      if (!(await store.findUserByInviteCode(code))) return code;
    }
  })();
}

function parseCookies(header) {
  const out = {};
  (header || '').split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx < 0) return;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  });
  return out;
}

function isHttps(req) {
  if (process.env.COOKIE_SECURE === '1') return true;
  if (process.env.COOKIE_SECURE === '0') return false;
  return req && req.headers && req.headers['x-forwarded-proto'] === 'https';
}

async function newSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
  await store.createSession(token, userId, expires);
  return token;
}

async function userByToken(token) {
  if (!token) return null;
  const row = await store.findSession(token);
  if (!row) return null;
  if (row.expires_at < nowIso()) {
    await store.deleteSession(token);
    return null;
  }
  return store.findUserById(Number(row.user_id));
}

function setSessionCookie(req, res, token) {
  const secure = isHttps(req) ? '; Secure' : '';
  res.append('Set-Cookie',
    `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure}`);
}

function clearSessionCookie(req, res) {
  const secure = isHttps(req) ? '; Secure' : '';
  res.append('Set-Cookie', `sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`);
}

function toPublic(user, { self = false } = {}) {
  const out = {
    id: Number(user.id),
    name: user.name,
    username: user.username,
    avatarColor: user.avatar_color,
  };
  if (self) out.inviteCode = user.invite_code;
  return out;
}

function messageView(m) {
  return {
    id: Number(m.id),
    conversationId: Number(m.conversation_id),
    senderId: Number(m.sender_id),
    kind: m.kind,
    body: m.body,
    image: m.image,
    createdAt: m.created_at,
  };
}

function conversationView(summary) {
  if (!summary) return null;
  return {
    ...summary,
    lastMessage: summary.lastMessage ? messageView(summary.lastMessage) : null,
  };
}

async function emitToMembers(conversationId, event, payload, skipUserId = null) {
  const ids = await store.memberIds(conversationId);
  ids.forEach((id) => {
    if (id === skipUserId) return;
    io.to(`u:${id}`).emit(event, payload);
  });
}

async function markRead(conversationId, userId, messageId) {
  const id = Math.max(0, Number(messageId) || 0);
  await store.markRead(conversationId, userId, id);
  await emitToMembers(conversationId, 'read', { conversationId, userId, messageId: id });
}

/* --------------------------------- app ---------------------------------- */

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html', maxAge: 0 }));

const server = http.createServer(app);
io = new Server(server, { maxHttpBufferSize: 1e6 });

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

const auth = wrap(async (req, res, next) => {
  const user = await userByToken(parseCookies(req.headers.cookie).sid);
  if (!user) return res.status(401).json({ error: 'محتاج تسجل دخول تاني' });
  req.user = user;
  next();
});

/* حماية بسيطة من تكرار محاولات الدخول */
const failures = new Map();
function tooManyFailures(key) {
  const row = failures.get(key);
  if (!row) return false;
  if (row.until < Date.now()) {
    failures.delete(key);
    return false;
  }
  return row.count >= 10;
}
function noteFailure(key) {
  const row = failures.get(key) || { count: 0, until: 0 };
  row.count += 1;
  row.until = Date.now() + 15 * 60 * 1000;
  failures.set(key, row);
}

app.get('/healthz', (req, res) => res.json({ ok: true, db: store.kind }));

app.get('/api/state', wrap(async (req, res) => {
  const user = await userByToken(parseCookies(req.headers.cookie).sid);
  const usersCount = await store.countUsers();
  res.json({
    usersExist: usersCount > 0,
    usersCount,
    me: user ? toPublic(user, { self: true }) : null,
  });
}));

app.post('/api/register', wrap(async (req, res) => {
  const name = String((req.body && req.body.name) || '').trim();
  const username = String((req.body && req.body.username) || '').trim().toLowerCase();
  const password = String((req.body && req.body.password) || '');
  const inviteCode = String((req.body && req.body.inviteCode) || '').trim().toUpperCase();

  if (name.length < 1 || name.length > 40) {
    return res.status(400).json({ error: 'اكتب اسمك (من ١ لـ ٤٠ حرف)' });
  }
  if (!/^[a-z0-9._]{3,20}$/.test(username)) {
    return res.status(400).json({ error: 'اسم المستخدم حروف إنجليزي وأرقام من ٣ لـ ٢٠' });
  }
  if (password.length < 6) {
    return res.status(400).json({ error: 'كلمة السر لازم ٦ حروف على الأقل' });
  }
  if (await store.findUserByUsername(username)) {
    return res.status(409).json({ error: 'اسم المستخدم ده محجوز، اختار غيره' });
  }

  const usersCount = await store.countUsers();
  let inviter = null;
  if (usersCount > 0) {
    inviter = await store.findUserByInviteCode(inviteCode);
    if (!inviter) return res.status(403).json({ error: 'كود الدعوة مش مظبوط' });
  }

  const user = await store.createUser({
    username,
    name,
    passwordHash: bcrypt.hashSync(password, 10),
    inviteCode: await makeInviteCode(),
    avatarColor: AVATAR_COLORS[usersCount % AVATAR_COLORS.length],
  });

  let conversationId = null;
  if (inviter) {
    conversationId = await store.ensureConversation(Number(inviter.id), Number(user.id));
    io.to(`u:${inviter.id}`).emit('conversation:new', { conversationId });
  }

  setSessionCookie(req, res, await newSession(user.id));
  res.json({ user: toPublic(user, { self: true }), conversationId });
}));

app.post('/api/login', wrap(async (req, res) => {
  const username = String((req.body && req.body.username) || '').trim().toLowerCase();
  const password = String((req.body && req.body.password) || '');
  const key = `${req.ip}|${username}`;
  if (tooManyFailures(key)) {
    return res.status(429).json({ error: 'محاولات كتير، استنى ربع ساعة وجرب تاني' });
  }
  const user = await store.findUserByUsername(username);
  if (!user || !bcrypt.compareSync(password, user.password_hash)) {
    noteFailure(key);
    return res.status(401).json({ error: 'اسم المستخدم أو كلمة السر مش صح' });
  }
  failures.delete(key);
  setSessionCookie(req, res, await newSession(user.id));
  res.json({ user: toPublic(user, { self: true }) });
}));

app.post('/api/logout', wrap(async (req, res) => {
  const token = parseCookies(req.headers.cookie).sid;
  if (token) await store.deleteSession(token);
  clearSessionCookie(req, res);
  res.json({ ok: true });
}));

app.patch('/api/me', auth, wrap(async (req, res) => {
  const name = String((req.body && req.body.name) || '').trim();
  if (name.length < 1 || name.length > 40) {
    return res.status(400).json({ error: 'الاسم لازم يكون من ١ لـ ٤٠ حرف' });
  }
  const user = await store.updateUserName(Number(req.user.id), name);
  res.json({ user: toPublic(user, { self: true }) });
}));

app.get('/api/conversations', auth, wrap(async (req, res) => {
  const ids = await store.conversationIdsFor(Number(req.user.id));
  const summaries = await Promise.all(ids.map((id) => store.conversationSummary(id, Number(req.user.id))));
  const conversations = summaries
    .filter(Boolean)
    .map(conversationView)
    .sort((a, b) => {
      const at = a.lastMessage ? a.lastMessage.createdAt : a.createdAt;
      const bt = b.lastMessage ? b.lastMessage.createdAt : b.createdAt;
      return String(bt).localeCompare(String(at));
    });
  res.json({ conversations });
}));

app.get('/api/conversations/:id/messages', auth, wrap(async (req, res) => {
  const conversationId = Number(req.params.id);
  if (!(await store.isMember(conversationId, Number(req.user.id)))) {
    return res.status(404).json({ error: 'مفيش محادثة زي دي' });
  }
  const limit = Math.min(Number(req.query.limit) || 80, 200);
  const before = Number(req.query.before) || 0;
  const rows = await store.listMessages(conversationId, { before, limit });
  const summary = await store.conversationSummary(conversationId, Number(req.user.id));
  res.json({
    conversation: conversationView(summary),
    messages: rows.map(messageView),
    hasMore: rows.length === limit,
  });
}));

app.post('/api/conversations/:id/read', auth, wrap(async (req, res) => {
  const conversationId = Number(req.params.id);
  if (!(await store.isMember(conversationId, Number(req.user.id)))) {
    return res.status(404).json({ error: 'مفيش محادثة زي دي' });
  }
  const fallback = await store.lastMessageId(conversationId);
  const messageId = Number((req.body && req.body.messageId) || fallback);
  await markRead(conversationId, Number(req.user.id), messageId);
  res.json({ ok: true, lastReadMessageId: messageId });
}));

/* الصور بتتخزن في قاعدة البيانات نفسها، فمفيش ملفات تضيع مع أي إعادة نشر */
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, Boolean(IMAGE_MIME[file.mimetype])),
});

app.post('/api/upload', auth, (req, res) => {
  upload.single('image')(req, res, wrap(async (err) => {
    if (err) return res.status(400).json({ error: err.message || 'مش عارف أرفع الصورة' });
    if (!req.file) return res.status(400).json({ error: 'اختار صورة الأول' });
    const id = crypto.randomBytes(12).toString('hex');
    await store.putMedia({ id, mime: req.file.mimetype, bytes: req.file.buffer });
    res.json({ image: id });
  }));
});

app.get('/media/:id', auth, wrap(async (req, res) => {
  const id = String(req.params.id);
  if (!MEDIA_ID_RE.test(id)) return res.status(400).end();
  const media = await store.getMedia(id);
  if (!media) return res.status(404).end();
  res.set('Content-Type', media.mime);
  res.set('Cache-Control', 'private, max-age=604800');
  res.send(Buffer.isBuffer(media.bytes) ? media.bytes : Buffer.from(media.bytes));
}));

/* -------------------------------- socket -------------------------------- */

const online = new Map();

io.use(wrap(async (socket, next) => {
  try {
    const user = await userByToken(parseCookies(socket.handshake.headers.cookie).sid);
    if (!user) return next(new Error('unauthorized'));
    socket.user = user;
    next();
  } catch (err) {
    next(err);
  }
}));

io.on('connection', (socket) => {
  const userId = Number(socket.user.id);
  socket.join(`u:${userId}`);

  online.set(userId, (online.get(userId) || 0) + 1);
  socket.emit('presence:list', { online: Array.from(online.keys()) });
  io.emit('presence', { userId, online: true });

  socket.on('message:send', (payload, ack) => {
    const done = typeof ack === 'function' ? ack : () => {};
    (async () => {
      const conversationId = Number(payload && payload.conversationId);
      const kind = payload && payload.kind === 'image' ? 'image' : 'text';
      const body = String((payload && payload.body) || '').trim().slice(0, 4000);
      const image = kind === 'image' ? String((payload && payload.image) || '') : null;

      if (!(await store.isMember(conversationId, userId))) return done({ error: 'مش مسموح تبعت في المحادثة دي' });
      if (kind === 'text' && !body) return done({ error: 'الرسالة فاضية' });
      if (kind === 'image' && !MEDIA_ID_RE.test(image || '')) return done({ error: 'الصورة مش مظبوطة' });

      const row = await store.insertMessage({ conversationId, senderId: userId, kind, body, image });
      const message = messageView(row);
      await emitToMembers(conversationId, 'message:new', { conversationId, message });
      await markRead(conversationId, userId, message.id);
      done({ ok: true, message });
    })().catch((err) => {
      console.error('message:send failed', err);
      done({ error: 'حصلت مشكلة، جرب تاني' });
    });
  });

  socket.on('typing', (payload) => {
    (async () => {
      const conversationId = Number(payload && payload.conversationId);
      if (!(await store.isMember(conversationId, userId))) return;
      await emitToMembers(conversationId, 'typing', {
        conversationId,
        userId,
        on: Boolean(payload && payload.on),
      }, userId);
    })().catch((err) => console.error('typing failed', err));
  });

  socket.on('read', (payload) => {
    (async () => {
      const conversationId = Number(payload && payload.conversationId);
      if (!(await store.isMember(conversationId, userId))) return;
      await markRead(conversationId, userId, Number(payload && payload.messageId));
    })().catch((err) => console.error('read failed', err));
  });

  socket.on('disconnect', () => {
    const left = (online.get(userId) || 1) - 1;
    if (left <= 0) {
      online.delete(userId);
      io.emit('presence', { userId, online: false });
    } else {
      online.set(userId, left);
    }
  });
});

/* -------------------------------- start --------------------------------- */

async function start() {
  await store.init();
  server.listen(PORT, () => {
    console.log(`\n  بيني وبينك شغال على http://localhost:${PORT}`);
    console.log(`  قاعدة البيانات: ${store.kind === 'postgres' ? 'Postgres' : store.dataDir}\n`);
  });
}

start().catch((err) => {
  console.error('مش قادر أشغل السيرفر', err);
  process.exit(1);
});
