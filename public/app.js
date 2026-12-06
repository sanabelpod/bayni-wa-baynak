'use strict';

/* ------------------------------------------------------------------ state */
const state = {
  me: null,
  usersExist: false,
  mode: 'login',
  conversations: [],
  current: null,        // conversation summary
  messages: [],
  partnerLastRead: 0,
  online: new Map(),    // userId -> bool
  socket: null,
  typingTimer: null,
  typingHideTimer: null,
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

/* -------------------------------------------------------------- utilities */
const timeFmt = new Intl.DateTimeFormat('ar-EG', { hour: 'numeric', minute: '2-digit' });
const weekdayFmt = new Intl.DateTimeFormat('ar-EG', { weekday: 'long' });
const dateFmt = new Intl.DateTimeFormat('ar-EG', { day: 'numeric', month: 'long' });

function sameDay(a, b) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function dayLabel(iso) {
  const d = new Date(iso);
  const today = new Date();
  const yesterday = new Date(today.getTime() - 86400000);
  if (sameDay(d, today)) return 'اليوم';
  if (sameDay(d, yesterday)) return 'أمس';
  const diff = (today - d) / 86400000;
  if (diff < 7) return weekdayFmt.format(d);
  return dateFmt.format(d);
}

function listTime(iso) {
  const d = new Date(iso);
  const today = new Date();
  if (sameDay(d, today)) return timeFmt.format(d);
  if (sameDay(d, new Date(today.getTime() - 86400000))) return 'أمس';
  return dateFmt.format(d);
}

function initials(name) {
  const parts = String(name || '؟').trim().split(/\s+/);
  if (parts.length === 1) return parts[0].slice(0, 1);
  return (parts[0].slice(0, 1) + parts[1].slice(0, 1));
}

function svgIcon(id, cls = 'ico') {
  return `<svg class="${cls}"><use href="#${id}"/></svg>`;
}

let toastTimer;
function toast(text) {
  const node = $('#toast');
  node.textContent = text;
  node.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove('show'), 2400);
}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  let data = {};
  try { data = await res.json(); } catch (_) { /* ignore */ }
  if (!res.ok) throw new Error(data.error || 'حصلت مشكلة، جرب تاني');
  return data;
}

/* ------------------------------------------------------------------- auth */
function setMode(mode) {
  state.mode = mode;
  $$('#seg .seg-btn').forEach((btn) => btn.classList.toggle('active', btn.dataset.mode === mode));
  $$('.register-only').forEach((node) => node.classList.toggle('hidden', mode !== 'register'));
  $('#authSubmit').textContent = mode === 'register' ? 'إنشاء الحساب' : 'دخول';
  $('#authError').classList.add('hidden');
  $('#f-invite').closest('.field').classList.toggle('hidden', mode !== 'register' || !state.usersExist);
  $('#f-password').setAttribute('autocomplete', mode === 'register' ? 'new-password' : 'current-password');
}

function showAuth() {
  $('#app').classList.add('hidden');
  $('#auth').classList.remove('hidden');
  if (!state.usersExist) {
    $('#seg').classList.add('hidden');
    $('#fineprint').textContent = 'أنت أول واحد هنا — اعمل حسابك، وبعدها هتاخد كود تدعو بيه اللي تحبه.';
    setMode('register');
  } else {
    $('#seg').classList.remove('hidden');
    setMode('login');
  }
}

function showApp() {
  $('#auth').classList.add('hidden');
  $('#app').classList.remove('hidden');
  $('#meName').textContent = state.me.name;
  const avatar = $('#meAvatar');
  avatar.textContent = initials(state.me.name);
  avatar.style.background = `linear-gradient(145deg, ${state.me.avatarColor}, ${shade(state.me.avatarColor, 22)})`;
  $('#inviteCode').textContent = state.me.inviteCode;
  $('#sheetInvite').textContent = state.me.inviteCode;
  $('#nameInput').value = state.me.name;
}

function shade(hex, amount) {
  const n = parseInt(hex.replace('#', ''), 16);
  const r = Math.min(255, (n >> 16) + amount);
  const g = Math.min(255, ((n >> 8) & 0xff) + amount);
  const b = Math.min(255, (n & 0xff) + amount);
  return `#${((r << 16) | (g << 8) | b).toString(16).padStart(6, '0')}`;
}

$('#seg').addEventListener('click', (e) => {
  const btn = e.target.closest('.seg-btn');
  if (btn) setMode(btn.dataset.mode);
});

$('#authForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target;
  const submit = $('#authSubmit');
  const errorBox = $('#authError');
  errorBox.classList.add('hidden');
  submit.disabled = true;
  submit.textContent = 'لحظة…';

  const payload = {
    username: $('#f-username').value.trim(),
    password: $('#f-password').value,
  };
  if (state.mode === 'register') {
    payload.name = $('#f-name').value.trim();
    payload.inviteCode = $('#f-invite').value.trim();
  }

  try {
    const path = state.mode === 'register' ? '/api/register' : '/api/login';
    const data = await api(path, { method: 'POST', body: payload });
    state.me = data.user;
    state.usersExist = true;
    form.reset();
    showApp();
    connect();
    await loadConversations();
    if (data.conversationId) {
      const conv = state.conversations.find((c) => c.id === data.conversationId);
      if (conv) openChat(conv);
    }
  } catch (err) {
    errorBox.textContent = err.message;
    errorBox.classList.remove('hidden');
  } finally {
    submit.disabled = false;
    submit.textContent = state.mode === 'register' ? 'إنشاء الحساب' : 'دخول';
  }
});

/* ------------------------------------------------------------------ list */
async function loadConversations() {
  const data = await api('/api/conversations');
  state.conversations = data.conversations;
  renderConversations();
}

function renderConversations() {
  const list = $('#convList');
  list.innerHTML = '';
  const hasAny = state.conversations.length > 0;
  $('#emptyState').classList.toggle('hidden', hasAny);
  list.classList.toggle('hidden', !hasAny);

  state.conversations.forEach((conv) => {
    const row = document.createElement('div');
    row.className = 'conv' + (conv.unread ? ' unread' : '');
    row.dataset.id = String(conv.id);

    const avatar = document.createElement('div');
    avatar.className = 'avatar';
    avatar.textContent = initials(conv.partner ? conv.partner.name : '؟');
    if (conv.partner) {
      avatar.style.background = `linear-gradient(145deg, ${conv.partner.avatarColor}, ${shade(conv.partner.avatarColor, 22)})`;
    }
    row.appendChild(avatar);

    const body = document.createElement('div');
    body.className = 'conv-body';

    const top = document.createElement('div');
    top.className = 'conv-top';
    const name = document.createElement('div');
    name.className = 'conv-name';
    name.textContent = conv.partner ? conv.partner.name : 'محادثة';
    top.append(name);

    const preview = document.createElement('div');
    preview.className = 'conv-preview';
    if (conv.lastMessage) {
      if (conv.lastMessage.kind === 'image') {
        preview.innerHTML = svgIcon('i-camera');
        preview.append(document.createTextNode('صورة'));
      } else {
        preview.textContent = conv.lastMessage.body;
      }
    } else {
      preview.textContent = 'ابدأ الكلام…';
    }
    body.append(top, preview);
    row.appendChild(body);

    const side = document.createElement('div');
    side.className = 'conv-side';
    const time = document.createElement('div');
    time.className = 'conv-time';
    const stamp = conv.lastMessage ? conv.lastMessage.createdAt : conv.createdAt;
    time.textContent = stamp ? listTime(stamp) : '';
    side.appendChild(time);
    if (conv.unread) {
      const badge = document.createElement('div');
      badge.className = 'badge';
      badge.textContent = new Intl.NumberFormat('ar-EG').format(conv.unread);
      side.appendChild(badge);
    }
    row.appendChild(side);

    row.addEventListener('click', () => openChat(conv));
    list.appendChild(row);
  });
}

/* ------------------------------------------------------------------ chat */
async function openChat(conv) {
  state.current = conv;
  state.messages = [];
  state.partnerLastRead = conv.partnerLastRead || 0;

  $('#chatName').textContent = conv.partner ? conv.partner.name : 'محادثة';
  const avatar = $('#chatAvatar');
  avatar.textContent = initials(conv.partner ? conv.partner.name : '؟');
  if (conv.partner) {
    avatar.style.background = `linear-gradient(145deg, ${conv.partner.avatarColor}, ${shade(conv.partner.avatarColor, 22)})`;
  }
  updateStatus();

  $('#listScreen').classList.add('hidden');
  $('#chatScreen').classList.remove('hidden');
  $('#messages').innerHTML = '';
  if (history.state && history.state.chat) {
    // already pushed
  } else {
    history.pushState({ chat: conv.id }, '');
  }

  const data = await api(`/api/conversations/${conv.id}/messages`);
  state.messages = data.messages;
  state.partnerLastRead = data.conversation.partnerLastRead || 0;
  renderMessages();
  markRead();

  conv.unread = 0;
  renderConversations();
  setTimeout(() => $('#textInput').focus({ preventScroll: true }), 80);
}

function closeChat() {
  $('#chatScreen').classList.add('hidden');
  $('#listScreen').classList.remove('hidden');
  state.current = null;
  loadConversations();
}

function markRead() {
  if (!state.current || !state.socket) return;
  const last = state.messages[state.messages.length - 1];
  if (!last) return;
  state.socket.emit('read', { conversationId: state.current.id, messageId: last.id });
}

function updateStatus() {
  const node = $('#chatStatus');
  if (!state.current || !state.current.partner) return;
  const online = state.online.get(state.current.partner.id);
  node.classList.toggle('online', Boolean(online));
  node.textContent = online ? 'متصل الآن' : 'آخر ظهور قريب';
}

function messageNode(msg) {
  const mine = msg.senderId === state.me.id;
  const wrap = document.createElement('div');
  wrap.className = 'msg ' + (mine ? 'out' : 'in');
  wrap.dataset.id = String(msg.id);

  const bubble = document.createElement('div');
  bubble.className = 'bubble' + (msg.kind === 'image' ? ' img' : '');

  if (msg.kind === 'image') {
    const img = document.createElement('img');
    img.src = `/media/${msg.image}`;
    img.alt = 'صورة';
    img.loading = 'lazy';
    img.addEventListener('click', () => {
      $('#lightboxImg').src = img.src;
      $('#lightbox').classList.remove('hidden');
    });
    bubble.appendChild(img);
  }

  if (msg.body) {
    const text = document.createElement('div');
    text.className = 'text';
    text.textContent = msg.body;
    bubble.appendChild(text);
  }

  const meta = document.createElement('div');
  meta.className = 'meta';
  const time = document.createElement('span');
  time.textContent = timeFmt.format(new Date(msg.createdAt));
  meta.appendChild(time);

  if (mine) {
    const read = state.partnerLastRead >= msg.id;
    const tick = document.createElement('span');
    tick.innerHTML = svgIcon(read ? 'i-checks' : 'i-check', 'ico' + (read ? ' read' : ''));
    meta.appendChild(tick);
  }

  bubble.appendChild(meta);
  wrap.appendChild(bubble);
  return wrap;
}

function renderMessages() {
  const box = $('#messages');
  box.innerHTML = '';
  let lastDay = '';
  state.messages.forEach((msg) => {
    const day = dayLabel(msg.createdAt);
    if (day !== lastDay) {
      const chip = document.createElement('div');
      chip.className = 'day';
      chip.textContent = day;
      box.appendChild(chip);
      lastDay = day;
    }
    box.appendChild(messageNode(msg));
  });
  scrollToBottom(false);
}

function scrollToBottom(smooth = true) {
  const box = $('#messages');
  box.scrollTo({ top: box.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
}

function appendMessage(msg) {
  if (state.messages.some((m) => m.id === msg.id)) return;
  const box = $('#messages');
  const last = state.messages[state.messages.length - 1];
  if (!last || dayLabel(last.createdAt) !== dayLabel(msg.createdAt)) {
    const chip = document.createElement('div');
    chip.className = 'day';
    chip.textContent = dayLabel(msg.createdAt);
    box.appendChild(chip);
  }
  state.messages.push(msg);
  box.appendChild(messageNode(msg));
  scrollToBottom();
}

function showTyping(on) {
  const box = $('#messages');
  let node = $('#typingRow');
  if (on) {
    if (!node) {
      node = document.createElement('div');
      node.id = 'typingRow';
      node.className = 'msg in';
      node.innerHTML = '<div class="typing"><i></i><i></i><i></i></div>';
      box.appendChild(node);
      scrollToBottom();
    }
  } else if (node) {
    node.remove();
  }
}

/* --------------------------------------------------------------- sending */
const textInput = $('#textInput');
const sendBtn = $('#sendBtn');

function autoGrow() {
  textInput.style.height = 'auto';
  textInput.style.height = Math.min(textInput.scrollHeight, 120) + 'px';
}
textInput.addEventListener('input', () => {
  autoGrow();
  if (!state.current || !state.socket) return;
  state.socket.emit('typing', { conversationId: state.current.id, on: true });
  clearTimeout(state.typingTimer);
  state.typingTimer = setTimeout(() => {
    if (state.socket && state.current) {
      state.socket.emit('typing', { conversationId: state.current.id, on: false });
    }
  }, 1400);
});

textInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && window.innerWidth > 720) {
    e.preventDefault();
    $('#composer').requestSubmit();
  }
});

async function sendSocketMessage(payload) {
  if (!state.socket) return { error: 'مفيش اتصال بالسيرفر' };
  if (!state.socket.connected) {
    await new Promise((resolve) => {
      const done = () => resolve();
      state.socket.once('connect', done);
      setTimeout(done, 6000);
    });
  }
  if (!state.socket.connected) return { error: 'الشبكة واقعة، جرب تاني' };
  return new Promise((resolve) => {
    state.socket.timeout(10000).emit('message:send', payload, (err, res) => {
      if (err) return resolve({ error: 'الشبكة واقعة، جرب تاني' });
      resolve(res || { error: 'حصلت مشكلة' });
    });
  });
}

$('#composer').addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = textInput.value.trim();
  if (!body || !state.current) return;
  textInput.value = '';
  autoGrow();
  sendBtn.disabled = true;
  const res = await sendSocketMessage({ conversationId: state.current.id, kind: 'text', body });
  sendBtn.disabled = false;
  if (res.error) {
    toast(res.error);
    textInput.value = body;
    autoGrow();
    return;
  }
  appendMessage(res.message);
  if (state.socket && state.current) {
    state.socket.emit('typing', { conversationId: state.current.id, on: false });
  }
});

$('#attachBtn').addEventListener('click', () => $('#fileInput').click());

$('#fileInput').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!file || !state.current) return;
  if (file.size > 8 * 1024 * 1024) return toast('الصورة كبيرة، أقصى حاجة ٨ ميجا');
  toast('بيرفع الصورة…');
  const form = new FormData();
  form.append('image', file);
  try {
    const res = await fetch('/api/upload', { method: 'POST', body: form, credentials: 'same-origin' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'الرفع فشل');
    const sent = await sendSocketMessage({ conversationId: state.current.id, kind: 'image', image: data.image });
    if (sent.error) throw new Error(sent.error);
    appendMessage(sent.message);
  } catch (err) {
    toast(err.message);
  }
});

$('#backBtn').addEventListener('click', () => {
  if (history.state && history.state.chat) history.back();
  else closeChat();
});

window.addEventListener('popstate', () => {
  if (!$('#chatScreen').classList.contains('hidden')) closeChat();
});

/* --------------------------------------------------------------- settings */
$('#settingsBtn').addEventListener('click', () => {
  $('#nameInput').value = state.me.name;
  $('#sheetInvite').textContent = state.me.inviteCode;
  $('#sheetWrap').classList.remove('hidden');
});
$('#sheetBackdrop').addEventListener('click', () => $('#sheetWrap').classList.add('hidden'));

$('#nameForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const data = await api('/api/me', { method: 'PATCH', body: { name: $('#nameInput').value.trim() } });
    state.me = data.user;
    showApp();
    toast('اتحفظ');
  } catch (err) {
    toast(err.message);
  }
});

async function copyInvite(button) {
  try {
    await navigator.clipboard.writeText(state.me.inviteCode);
    toast('اتنسخ الكود');
  } catch (_) {
    toast(state.me.inviteCode);
  }
  if (button) button.blur();
}
$('#copyInvite').addEventListener('click', (e) => copyInvite(e.currentTarget));
$('#sheetCopy').addEventListener('click', (e) => copyInvite(e.currentTarget));

$('#logoutBtn').addEventListener('click', async () => {
  await api('/api/logout', { method: 'POST' });
  state.me = null;
  state.conversations = [];
  state.current = null;
  if (state.socket) state.socket.disconnect();
  $('#sheetWrap').classList.add('hidden');
  $('#chatScreen').classList.add('hidden');
  $('#listScreen').classList.remove('hidden');
  showAuth();
});

$('#lightbox').addEventListener('click', () => $('#lightbox').classList.add('hidden'));

/* ----------------------------------------------------------------- socket */
function connect() {
  if (state.socket) return;
  const socket = io({ withCredentials: true });
  state.socket = socket;

  socket.on('connect', () => {
    if (state.current) {
      socket.emit('read', {
        conversationId: state.current.id,
        messageId: state.messages.length ? state.messages[state.messages.length - 1].id : 0,
      });
    }
  });

  socket.on('message:new', ({ conversationId, message }) => {
    if (state.current && state.current.id === conversationId) {
      appendMessage(message);
      if (message.senderId !== state.me.id) {
        showTyping(false);
        markRead();
      }
    } else {
      loadConversations();
    }
  });

  socket.on('conversation:new', () => loadConversations());

  socket.on('typing', ({ conversationId, on }) => {
    if (!state.current || state.current.id !== conversationId) return;
    showTyping(on);
    clearTimeout(state.typingHideTimer);
    if (on) state.typingHideTimer = setTimeout(() => showTyping(false), 4000);
  });

  socket.on('read', ({ conversationId, userId, messageId }) => {
    if (!state.current || state.current.id !== conversationId) return;
    if (userId === state.me.id) return;
    if (messageId > state.partnerLastRead) {
      state.partnerLastRead = messageId;
      renderMessages();
    }
  });

  socket.on('presence:list', ({ online }) => {
    online.forEach((id) => state.online.set(id, true));
    updateStatus();
  });

  socket.on('presence', ({ userId, online }) => {
    state.online.set(userId, online);
    updateStatus();
  });
}

/* ------------------------------------------------------------------- boot */
(async function boot() {
  try {
    const data = await api('/api/state');
    state.usersExist = data.usersExist;
    if (data.me) {
      state.me = data.me;
      showApp();
      connect();
      await loadConversations();
    } else {
      showAuth();
    }
  } catch (_) {
    showAuth();
  }
})();
