// Granary WhatsApp bridge: the HTTP sidecar the backend calls at WHATSAPP_SERVICE_URL (Bearer
// WHATSAPP_SERVICE_TOKEN), built on whatsapp-web.js. It holds several linked numbers (sessions); the
// backend's routes (/status, /send, /conversations, ...) act on the ACTIVE one, and only the active session's
// messages and events are forwarded to the backend. /sessions manages them.
// Only the active session runs Chromium (about 500 MB each). The others are on standby: their login stays on
// disk and their browser starts when they become active. A new number runs only until its QR is scanned.

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const QRCode = require('qrcode');
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');
const { validSessionId, toChatId, pageMessages, matchesDirectory } = require('./lib');

const PORT = Number(process.env.PORT || 3001);
const TOKEN = process.env.WHATSAPP_SERVICE_TOKEN || '';
const BACKEND = (process.env.BACKEND_URL || 'http://backend:8000').replace(/\/$/, '') + '/api/v1/whatsapp';
const DATA = process.env.SESSION_DIR || '/session';
const CACHE = process.env.WWEBJS_CACHE_DIR || '/whatsapp_cache/wwebjs_version';
const WEB_VERSION = process.env.WWEBJS_WEB_VERSION || undefined;
const STATE_FILE = path.join(DATA, 'sessions.json');

if (!TOKEN) {
  console.error('WHATSAPP_SERVICE_TOKEN is not set: refusing to start (the backend rejects unsigned callbacks).');
  process.exit(1);
}

/** id -> { id, client (null on standby), status, qr, number, name } */
const sessions = new Map();
let activeId = null;

function saveState() {
  fs.mkdirSync(DATA, { recursive: true });
  const list = [...sessions.values()].map(({ id, number, name }) => ({ id, number, name }));
  fs.writeFileSync(STATE_FILE, JSON.stringify({ active: activeId, sessions: list }));
}

function loadState() {
  try {
    const state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return { active: state.active, sessions: state.sessions.map((x) => (typeof x === 'string' ? { id: x } : x)) };
  } catch {
    return { active: 'default', sessions: [{ id: 'default' }] };
  }
}

// ─── Backend callbacks ─────────────────────────────────────────────────────────

async function callBackend(route, payload) {
  try {
    const r = await fetch(`${BACKEND}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(60_000),
    });
    if (!r.ok) console.warn(`backend ${route} answered ${r.status}`);
  } catch (e) {
    console.warn(`backend ${route} failed: ${e.message}`);
  }
}

function emit(s, payload) {
  if (s.id === activeId) callBackend('/event', payload);
}

function setStatus(s, status) {
  s.status = status;
  if (status !== 'waiting_for_qr') Object.assign(s, { qr: null, pairingCode: null });
  emit(s, { type: 'status_change', status });
}

// ─── Serialisation ─────────────────────────────────────────────────────────────

function mediaMeta(m) {
  if (!m.hasMedia) return null;
  const d = m._data || {};
  return { mimetype: d.mimetype || null, filename: d.filename || null, size: d.size || null };
}

function quoted(m, me) {
  if (!m.hasQuotedMsg) return null;
  const q = m._data.quotedMsg || {};
  const author = m._data.quotedParticipant?._serialized || m._data.quotedParticipant || null;
  return { id: m._data.quotedStanzaID || '', body: q.body || q.caption || '', fromMe: author === me, author };
}

function serializeMessage(m, me) {
  return {
    id: m.id._serialized,
    body: m.body || '',
    fromMe: m.fromMe,
    timestamp: m.timestamp,
    type: m.type,
    author: m.author || null,
    hasMedia: m.hasMedia,
    mediaMeta: mediaMeta(m),
    addressable: Boolean(m.id?._serialized),
    quoted: quoted(m, me),
    ack: m.fromMe ? m.ack : null,
    location: m.location ? { latitude: m.location.latitude, longitude: m.location.longitude, description: m.location.description || null } : null,
  };
}

function serializeChat(c) {
  const last = c.lastMessage;
  return {
    id: c.id._serialized,
    name: c.name || c.id.user,
    lastMessage: last?.body || '',
    lastMessageFromMe: Boolean(last?.fromMe),
    lastMessageType: last?.type || 'chat',
    timestamp: c.timestamp || 0,
    unreadCount: c.unreadCount || 0,
    isGroup: c.isGroup,
  };
}

/** The real phone of an @lid chat, when WhatsApp tells us (newer accounts hide it). */
async function phoneOf(client, chatId) {
  if (!chatId.endsWith('@lid')) return chatId.split('@')[0];
  try {
    const [r] = await client.getContactLidAndPhone([chatId]);
    return r?.pn ? String(r.pn).split('@')[0] : null;
  } catch {
    return null;
  }
}

async function forwardMessage(s, client, m) {
  if (s.id !== activeId) return;
  const chatId = m.fromMe ? m.to : m.from;
  if (!chatId || chatId === 'status@broadcast') return;
  let chat = null;
  let contact = null;
  try { chat = await m.getChat(); } catch { /* deleted chat */ }
  try { contact = await m.getContact(); } catch { /* unknown sender */ }
  const me = client.info?.wid?._serialized;
  await callBackend('/webhook', {
    ...serializeMessage(m, me),
    chatId,
    messageId: m.id._serialized,
    from: m.from,
    to: m.to,
    chatName: chat?.name || null,
    isGroup: Boolean(chat?.isGroup),
    fromName: m.fromMe ? s.name : contact?.pushname || contact?.name || null,
    isMyContact: Boolean(contact?.isMyContact),
    phone: chat?.isGroup ? null : await phoneOf(client, chatId),
  });
}

// ─── Sessions ──────────────────────────────────────────────────────────────────

function addSession(id, meta = {}) {
  const s = { id, client: null, status: 'standby', qr: null, number: meta.number || null, name: meta.name || null };
  sessions.set(id, s);
  return s;
}

/** Start the session's browser (no-op when it runs). Every handler ignores a client that was replaced. */
function startClient(s) {
  if (s.client) return;
  const { id } = s;
  // A recreated container leaves Chromium's profile lock behind (it names the old hostname) and Chromium then
  // refuses the profile. Only this process opens it, and only once per session, so the lock is stale.
  for (const f of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    fs.rmSync(path.join(DATA, `session-${id}`, f), { force: true });
  }
  const client = new Client({
    authStrategy: new LocalAuth({ clientId: id, dataPath: DATA }),
    webVersion: WEB_VERSION,
    webVersionCache: { type: 'local', path: CACHE },
    // wwebjs waits 30 s for WhatsApp Web to load by default; an account with many chats on a busy server
    // takes longer, and the start then fails.
    authTimeoutMs: 120_000,
    puppeteer: {
      executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    },
  });
  const live = () => s.client === client;
  Object.assign(s, { client, status: 'initializing', qr: null, error: null });

  client.on('qr', async (qr) => {
    if (!live()) return;
    s.qr = await QRCode.toDataURL(qr, { margin: 1, width: 320 });
    s.status = 'waiting_for_qr';
    emit(s, { type: 'qr_update', qr: s.qr });
  });
  // Linking by phone number: WhatsApp renews the code every 3 minutes.
  client.on('code', (code) => {
    if (live()) s.pairingCode = code;
  });
  client.on('authenticated', () => live() && setStatus(s, 'authenticated'));
  client.on('auth_failure', (msg) => {
    if (!live()) return;
    console.warn(`[${id}] auth failure: ${msg}`);
    setStatus(s, 'auth_failure');
  });
  client.on('ready', async () => {
    if (!live()) return;
    s.number = client.info?.wid?.user || null;
    s.name = client.info?.pushname || null;
    saveState();
    if (s.id !== activeId && !s.loggingOut) {
      console.log(`[${id}] linked as ${s.number}; on standby until it becomes active`);
      return stopClient(s);
    }
    setStatus(s, 'ready');
    try {
      s.webVersion = await client.getWWebVersion();
      console.log(`[${id}] ready as ${s.number}`, { webVersionRunning: s.webVersion, webVersionRequested: WEB_VERSION });
      if (WEB_VERSION && s.webVersion !== WEB_VERSION) console.warn(`[${id}] WhatsApp Web runs ${s.webVersion}, not ${WEB_VERSION}`);
    } catch { /* informational only */ }
  });
  client.on('disconnected', async (reason) => {
    if (!live() || s.loggingOut) return;
    console.warn(`[${id}] disconnected: ${reason}`);
    setStatus(s, 'disconnected');
    // A logout invalidates the stored login: the active number starts over so a fresh QR appears.
    await stopClient(s);
    if (s.id === activeId && sessions.get(id) === s) startClient(s);
  });
  client.on('message_create', (m) => live() && forwardMessage(s, client, m).catch((e) => console.warn(`[${id}] forward failed: ${e.message}`)));
  client.on('message_ack', (m, ack) => {
    if (live()) emit(s, { type: 'message_ack', chatId: m.fromMe ? m.to : m.from, messageId: m.id._serialized, ack });
  });

  client.initialize().catch(async (e) => {
    if (!live()) return;
    console.error(`[${id}] failed to start: ${e?.message || e}`);
    await stopClient(s);
    Object.assign(s, { status: 'error', error: String(e?.message || e) });
    // The active number keeps trying (WhatsApp Web loading slowly, a network blip); the login is kept.
    setTimeout(() => {
      if (!s.client && s.status === 'error' && s.id === activeId && sessions.get(id) === s) startClient(s);
    }, 15_000);
  });
}

/** Close the session's browser; its login stays on disk. */
async function stopClient(s) {
  const client = s.client;
  if (!client) return;
  Object.assign(s, { client: null, status: 'standby', qr: null, pairingCode: null });
  await client.destroy().catch(() => {});
}

async function waitForStatus(s, statuses, ms = 90_000) {
  for (let t = 0; t < ms; t += 1000) {
    if (statuses.includes(s.status)) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new HttpError(504, 'WhatsApp did not start in time; try again');
}

/** Unlink the number from WhatsApp (it leaves the phone's Linked devices) and forget its login. */
async function logoutSession(s, { restart = true } = {}) {
  if (s.loggingOut) throw new HttpError(400, 'This number is already logging out');
  s.loggingOut = true;
  try {
    startClient(s); // a number on standby needs its browser to log out
    await waitForStatus(s, ['ready', 'waiting_for_qr', 'auth_failure', 'error']);
    if (s.status === 'ready') await s.client.logout().catch((e) => console.warn(`[${s.id}] logout: ${e.message}`));
    await stopClient(s);
    fs.rmSync(path.join(DATA, `session-${s.id}`), { recursive: true, force: true });
    Object.assign(s, { number: null, name: null });
    saveState();
  } finally {
    s.loggingOut = false;
  }
  // The active number shows a fresh QR right away.
  if (restart && s.id === activeId) startClient(s);
}

async function removeSession(id) {
  const s = sessions.get(id);
  if (!s) return;
  if (s.client || s.number) await logoutSession(s, { restart: false });
  sessions.delete(id);
  await stopClient(s);
  fs.rmSync(path.join(DATA, `session-${id}`), { recursive: true, force: true });
}

function sessionInfo(s) {
  return { id: s.id, status: s.loggingOut ? 'logging_out' : s.status, number: s.number, name: s.name, qr: s.qr, active: s.id === activeId, error: s.error || null };
}

// ─── HTTP ──────────────────────────────────────────────────────────────────────

class HttpError extends Error {
  constructor(status, error, extra = {}) {
    super(error);
    this.status = status;
    this.extra = extra;
  }
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 80 * 1024 * 1024) throw new HttpError(413, 'Request too large');
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Invalid JSON');
  }
}

/** The active session, ready to talk to WhatsApp. */
function ready() {
  const s = sessions.get(activeId);
  if (!s) throw new HttpError(503, 'No active WhatsApp session', { status: 'no_session' });
  if (s.status !== 'ready') throw new HttpError(503, 'WhatsApp is not connected', { status: s.status });
  return s;
}

async function resolveTo(client, to) {
  const id = toChatId(to);
  if (!id) throw new HttpError(400, 'Missing recipient');
  if (id.endsWith('@c.us')) {
    const wid = await client.getNumberId(id.split('@')[0]);
    if (!wid) throw new HttpError(404, 'This number is not on WhatsApp');
    return wid._serialized;
  }
  return id;
}

async function getMessage(client, id) {
  const m = id ? await client.getMessageById(id) : null;
  if (!m) throw new HttpError(404, 'Message not found');
  return m;
}

const routes = [];
const route = (method, pattern, handler) => routes.push({ method, pattern, handler });

route('GET', /^\/health$/, async () => ({ ok: true }));

route('GET', /^\/status$/, async () => {
  const s = sessions.get(activeId);
  if (!s) return { status: 'no_session' };
  return { status: s.status, number: s.number, name: s.name, qr: s.qr, pairingCode: s.pairingCode || null, webVersion: s.webVersion || null, session: s.id };
});

// Link the active number with a code typed on the phone instead of scanning the QR.
route('POST', /^\/pairing-code$/, async (req) => {
  const s = sessions.get(activeId);
  if (!s || s.status !== 'waiting_for_qr') throw new HttpError(400, 'The number is not waiting to be linked', { status: s?.status });
  const phone = String((await readJson(req)).phone || '').replace(/\D/g, '');
  if (phone.length < 8 || phone.startsWith('0')) throw new HttpError(400, 'Use the international format with the country code, e.g. 6281234567890');
  s.pairingCode = await s.client.requestPairingCode(phone);
  return { code: s.pairingCode };
});

// Sessions: list, add, switch, remove.
route('GET', /^\/sessions$/, async () => [...sessions.values()].map(sessionInfo));

route('POST', /^\/sessions$/, async (req) => {
  const { id } = await readJson(req);
  if (!validSessionId(id)) throw new HttpError(400, 'Session id: lowercase letters, digits, - and _ (max 32)');
  if (sessions.has(id)) throw new HttpError(400, 'A session with this id already exists');
  const s = addSession(id);
  if (!activeId) activeId = id;
  saveState();
  startClient(s); // runs until its QR is scanned, then goes on standby unless it is the active one
  return sessionInfo(s);
});

route('POST', /^\/sessions\/([^/]+)\/activate$/, async (req, [id]) => {
  const s = sessions.get(id);
  if (!s) throw new HttpError(404, 'Session not found');
  const previous = sessions.get(activeId);
  activeId = id;
  saveState();
  if (previous && previous !== s) await stopClient(previous);
  startClient(s);
  emit(s, { type: 'status_change', status: s.status });
  if (s.qr) emit(s, { type: 'qr_update', qr: s.qr });
  return sessionInfo(s);
});

route('POST', /^\/sessions\/([^/]+)\/logout$/, async (req, [id]) => {
  const s = sessions.get(id);
  if (!s) throw new HttpError(404, 'Session not found');
  await logoutSession(s);
  return sessionInfo(s);
});

route('DELETE', /^\/sessions\/([^/]+)$/, async (req, [id]) => {
  if (!sessions.has(id)) throw new HttpError(404, 'Session not found');
  await removeSession(id);
  if (activeId === id) {
    activeId = sessions.keys().next().value || null;
    if (activeId) startClient(sessions.get(activeId));
  }
  saveState();
  return { removed: id, active: activeId };
});

// Messaging (active session).
route('POST', /^\/send$/, async (req) => {
  const { client } = ready();
  const body = await readJson(req);
  if (!body.message) throw new HttpError(400, 'Missing message');
  const to = await resolveTo(client, body.to);
  const opts = body.quotedMessageId ? { quotedMessageId: body.quotedMessageId } : {};
  const m = await client.sendMessage(to, body.message, opts);
  return { success: true, messageId: m.id._serialized, chatId: to };
});

route('POST', /^\/send-media$/, async (req) => {
  const { client } = ready();
  const body = await readJson(req);
  if (!body.data || !body.mimetype) throw new HttpError(400, 'Missing data or mimetype');
  const to = await resolveTo(client, body.to);
  const media = new MessageMedia(body.mimetype, body.data, body.filename || undefined);
  const opts = { caption: body.caption || undefined };
  if (body.quotedMessageId) opts.quotedMessageId = body.quotedMessageId;
  if (!body.mimetype.startsWith('image/') && !body.mimetype.startsWith('video/')) opts.sendMediaAsDocument = true;
  const m = await client.sendMessage(to, media, opts);
  return { success: true, messageId: m.id._serialized, chatId: to };
});

route('POST', /^\/send-document$/, async (req) => {
  const { client } = ready();
  const body = await readJson(req);
  if (!/^https?:\/\//.test(body.fileUrl || '')) throw new HttpError(400, 'fileUrl must be http(s)');
  const to = await resolveTo(client, body.to);
  const media = await MessageMedia.fromUrl(body.fileUrl, { unsafeMime: true, filename: body.filename });
  if (body.filename) media.filename = body.filename;
  const m = await client.sendMessage(to, media, { caption: body.caption || undefined, sendMediaAsDocument: true });
  return { success: true, messageId: m.id._serialized, chatId: to };
});

route('POST', /^\/forward$/, async (req) => {
  const { client } = ready();
  const body = await readJson(req);
  const m = await getMessage(client, body.messageId);
  await m.forward(await resolveTo(client, body.toChatId));
  return { success: true };
});

route('GET', /^\/conversations$/, async (req, _m, url, res) => {
  const { client } = ready();
  const limit = Math.max(1, Number(url.searchParams.get('limit')) || 50);
  const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
  const chats = (await client.getChats())
    .filter((c) => c.id._serialized !== 'status@broadcast')
    .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
  send(res, 200, chats.slice(offset, offset + limit).map(serializeChat), { 'x-total-chats': String(chats.length) });
});

route('GET', /^\/messages\/([^/]+)$/, async (req, [chatId], url, res) => {
  const s = ready();
  const limit = Math.min(5000, Math.max(1, Number(url.searchParams.get('limit')) || 50));
  const before = Number(url.searchParams.get('before')) || null;
  const inlineImages = url.searchParams.get('media') === 'images';
  const { client } = s; // the browser this request started on, even if the active number switches meanwhile
  const chat = await client.getChatById(chatId).catch(() => null);
  if (!chat) throw new HttpError(404, 'Chat not found');
  // fetchMessages has no "before": fetch more until the page is full or the phone has nothing older.
  let want = before ? limit * 2 : limit + 1;
  let msgs;
  for (;;) {
    msgs = await chat.fetchMessages({ limit: want });
    const enough = (before ? msgs.filter((m) => m.timestamp < before).length : msgs.length) > limit;
    if (enough || msgs.length < want || want >= 5000) break;
    want = Math.min(5000, want * 2);
  }
  const { page, hasMore, historyEnd } = pageMessages(msgs, limit, before, msgs.length < want);
  const me = client.info?.wid?._serialized;
  const out = [];
  for (const m of page) {
    const row = serializeMessage(m, me);
    if (inlineImages && m.hasMedia && m.type === 'image') {
      const media = await m.downloadMedia().catch(() => null);
      if (media) row.media = { mimetype: media.mimetype, filename: media.filename || undefined, data: media.data };
    }
    out.push(row);
  }
  send(res, 200, out, { 'x-has-more': hasMore ? '1' : '0', 'x-history-end': historyEnd ? '1' : '0' });
});

route('GET', /^\/media$/, async (req, _m, url, res) => {
  const { client } = ready();
  const m = await getMessage(client, url.searchParams.get('message_id'));
  if (!m.hasMedia) throw new HttpError(404, 'This message has no media');
  const media = await m.downloadMedia().catch(() => null);
  if (!media) throw new HttpError(410, 'The media is no longer available on WhatsApp');
  const bytes = Buffer.from(media.data, 'base64');
  res.writeHead(200, {
    'content-type': media.mimetype || 'application/octet-stream',
    'content-length': bytes.length,
    'x-filename': encodeURIComponent(media.filename || ''),
  });
  res.end(bytes);
});

route('POST', /^\/mark-read\/([^/]+)$/, async (req, [chatId]) => {
  const { client } = ready();
  return { success: Boolean(await client.sendSeen(chatId)) };
});

route('POST', /^\/sync-history\/([^/]+)$/, async (req, [chatId]) => {
  const { client } = ready();
  const chat = await client.getChatById(chatId).catch(() => null);
  if (!chat) throw new HttpError(404, 'Chat not found');
  return { requested: Boolean(await chat.syncHistory().catch(() => false)) };
});

route('GET', /^\/review-chats$/, async () => {
  const { client } = ready();
  return (await client.getChats())
    .filter((c) => !c.isGroup && c.id.server !== 'broadcast' && c.id._serialized !== 'status@broadcast')
    .map((c) => ({ id: c.id._serialized, name: c.name || c.id.user, timestamp: c.timestamp || null, isGroup: false }));
});

route('GET', /^\/directory$/, async (req, _m, url) => {
  const { client } = ready();
  const filter = {
    q: (url.searchParams.get('q') || '').trim(),
    digits: (url.searchParams.get('digits') || '').replace(/\D/g, ''),
    exact: url.searchParams.get('exact') === '1',
  };
  const limit = Math.max(1, Number(url.searchParams.get('limit')) || 20);
  const byId = new Map();
  for (const c of await client.getChats()) {
    byId.set(c.id._serialized, { id: c.id._serialized, name: c.name, number: c.isGroup ? null : c.id.user, isGroup: c.isGroup, isMyContact: false, hasChat: true });
  }
  for (const c of await client.getContacts()) {
    if (!c.isUser && !c.isGroup) continue;
    const prev = byId.get(c.id._serialized);
    byId.set(c.id._serialized, {
      id: c.id._serialized,
      name: prev?.name || c.name || c.pushname || null,
      number: c.isGroup ? null : c.number || c.id.user,
      isGroup: c.isGroup,
      isMyContact: Boolean(c.isMyContact),
      hasChat: Boolean(prev),
    });
  }
  return [...byId.values()].filter((e) => matchesDirectory(e, filter)).slice(0, limit);
});

route('GET', /^\/labels$/, async () => {
  const { client } = ready();
  try {
    return (await client.getLabels()).map((l) => ({ id: String(l.id), name: l.name, color: l.hexColor || null }));
  } catch {
    throw new HttpError(404, 'Labels need a WhatsApp Business account');
  }
});

route('POST', /^\/labels\/([^/]+)$/, async (req, [chatId]) => {
  const { client } = ready();
  const { add = [], remove = [] } = await readJson(req);
  const chat = await client.getChatById(chatId).catch(() => null);
  if (!chat) throw new HttpError(404, 'Chat not found');
  const current = new Set((await chat.getLabels().catch(() => [])).map((l) => String(l.id)));
  add.forEach((l) => current.add(String(l)));
  remove.forEach((l) => current.delete(String(l)));
  try {
    await client.addOrRemoveLabels([...current], [chatId]);
  } catch (e) {
    throw new HttpError(400, String(e?.message || e));
  }
  return { success: true, labels: [...current] };
});

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://bridge');
  try {
    if (url.pathname !== '/health' && req.headers.authorization !== `Bearer ${TOKEN}`) {
      throw new HttpError(401, 'Unauthorized');
    }
    for (const r of routes) {
      const match = r.method === req.method && url.pathname.match(r.pattern);
      if (!match) continue;
      const params = match.slice(1).map(decodeURIComponent);
      // A handler that writes its own response (headers, bytes) returns nothing.
      const out = await r.handler(req, params, url, res);
      if (out !== undefined) send(res, 200, out);
      return;
    }
    throw new HttpError(404, 'Not found');
  } catch (e) {
    // A request still running while the active number switches loses its browser: a retryable 503, not a bug.
    const switching = e?.name === 'TargetCloseError' || /Target closed|Session closed/.test(e?.message || '');
    if (switching) e = new HttpError(503, 'WhatsApp is switching numbers; try again', { status: 'switching' });
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error(`${req.method} ${url.pathname}:`, e);
    if (!res.headersSent) send(res, status, { error: e.message || String(e), ...(e.extra || {}) });
  }
});

const state = loadState();
for (const meta of state.sessions.filter((m) => validSessionId(m.id))) addSession(meta.id, meta);
activeId = sessions.has(state.active) ? state.active : sessions.keys().next().value || null;
saveState();
if (activeId) startClient(sessions.get(activeId));
server.listen(PORT, () => console.log(`WhatsApp bridge on :${PORT}, sessions: ${[...sessions.keys()].join(', ') || 'none'}, active: ${activeId}`));

async function shutdown() {
  server.close();
  await Promise.allSettled([...sessions.values()].map((s) => stopClient(s)));
  process.exit(0);
}
// wwebjs leaves promises behind when a browser dies mid-start (a page evaluate on a closed target): log them
// instead of letting one session's failure kill every session.
process.on('unhandledRejection', (e) => console.warn('unhandled rejection:', e?.message || e));
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
