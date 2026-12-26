// Мессенджер: сервер без внешних зависимостей. Запуск: node server.js
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PORT = process.env.PORT || 3000;
const DB = process.env.DB_FILE || path.join(__dirname, 'data.json');
const INVITE = process.env.INVITE_CODE || '';
let db = { users: {}, sessions: {}, chats: {} };
if (fs.existsSync(DB)) db = JSON.parse(fs.readFileSync(DB, 'utf8'));
let timer;
const save = () => { clearTimeout(timer); timer = setTimeout(() => {
  fs.writeFileSync(DB + '.tmp', JSON.stringify(db), { mode: 0o600 }); fs.renameSync(DB + '.tmp', DB); }, 200); };
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const online = new Map(); // имя -> Set открытых соединений
const push = (name, ev) => (online.get(name) || []).forEach(r => r.write(`data: ${JSON.stringify(ev)}\n\n`));
const hash = (p, salt) => crypto.scryptSync(p, salt, 32).toString('hex');
const fails = new Map();
const files = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'],
  '/manifest.json': ['manifest.json', 'application/manifest+json'], '/sw.js': ['sw.js', 'text/javascript'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
  '/icon-192.png': ['icon-192.png', 'image/png'], '/icon-512.png': ['icon-512.png', 'image/png'] };
const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
const body = req => new Promise((ok, no) => { let s = ''; req.on('data', d => { s += d; if (s.length > 100000) req.destroy(); });
  req.on('end', () => { try { const v = JSON.parse(s || '{}'); v && typeof v === 'object' ? ok(v) : no(); } catch { no(); } }); });
const phone = v => { let d = String(v || '').replace(/[\s()+-]/g, ''); if (/^8\d{10}$/.test(d)) d = '7' + d.slice(1); return /^\d{10,15}$/.test(d) ? '+' + d : ''; };
const chatsOf = me => Object.values(db.chats).filter(c => c.members.includes(me));
const ice = () => { const l = [{ urls: 'stun:stun.l.google.com:19302' }];
  if (process.env.TURN_URL) l.push({ urls: process.env.TURN_URL, username: process.env.TURN_USER, credential: process.env.TURN_PASS });
  return l; };

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (req.method === 'GET' && has(files, url.pathname)) {
    const [f, type] = files[url.pathname];
    res.writeHead(200, { 'Content-Type': type.startsWith('image/png') ? type : type + '; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
    return fs.createReadStream(path.join(__dirname, f)).pipe(res);
  }
  try {
    const b = req.method === 'POST' ? await body(req) : {};
    if (url.pathname === '/api/auth' && req.method === 'POST') {
      const name = phone(b.name), pass = String(b.pass || '');
      if (!name || pass.length < 8 || pass.length > 100)
        return send(res, 400, { error: 'Введите номер вида +7XXXXXXXXXX и пароль от 8 символов' });
      const f = fails.get(name) || { n: 0, t: 0 };
      if (f.n >= 5 && Date.now() - f.t < 60000) return send(res, 429, { error: 'Слишком много попыток, подождите минуту' });
      if (b.register) {
        if (INVITE && b.invite !== INVITE) return send(res, 403, { error: 'Неверный код приглашения' });
        if (has(db.users, name)) return send(res, 409, { error: 'Этот номер уже зарегистрирован' });
        const nick = String(b.nick || '').trim().slice(0, 30);
        if (!nick) return send(res, 400, { error: 'Введите ваше имя' });
        const salt = crypto.randomBytes(16).toString('hex');
        db.users[name] = { salt, hash: hash(pass, salt), nick };
      } else if (!has(db.users, name) || hash(pass, db.users[name].salt) !== db.users[name].hash) {
        fails.set(name, { n: f.n + 1, t: Date.now() });
        return send(res, 401, { error: 'Неверное имя или пароль' });
      }
      fails.delete(name);
      const token = crypto.randomBytes(32).toString('hex');
      db.sessions[token] = name; save();
      return send(res, 200, { token, name });
    }
    const token = url.searchParams.get('token') || (req.headers.authorization || '').slice(7);
    if (!has(db.sessions, token)) return send(res, 401, { error: 'Войдите заново' });
    const me = db.sessions[token];

    if (url.pathname === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
      res.write(': ok\n\n');
      if (!online.has(me)) online.set(me, new Set());
      online.get(me).add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 25000);
      req.on('close', () => { clearInterval(ping); online.get(me).delete(res); });
      return;
    }
    if (url.pathname === '/api/state') return send(res, 200, { me, chats: chatsOf(me), ice: ice(), names: Object.fromEntries([me, ...chatsOf(me).flatMap(c => c.members)].map(m => [m, db.users[m].nick || m])) });
    if (url.pathname === '/api/chat' && req.method === 'POST') {
      const others = [...new Set((Array.isArray(b.members) ? b.members : []).map(x => phone(x) || String(x).trim()))].filter(x => x && x !== me);
      const missing = others.filter(x => !has(db.users, x));
      if (!others.length || others.length > 49 || missing.length)
        return send(res, 400, { error: missing.length ? 'Нет такого пользователя: ' + missing.join(', ') : 'Укажите собеседника' });
      const members = [me, ...others].sort(), group = members.length > 2;
      let chat = !group && Object.values(db.chats).find(c => !c.group && c.members.join() === members.join());
      if (!chat) {
        chat = { id: crypto.randomUUID(), members, group, title: group ? String(b.title || 'Группа').slice(0, 40) : '', messages: [] };
        db.chats[chat.id] = chat; save();
        members.forEach(m => push(m, { type: 'chat', chat }));
      }
      return send(res, 200, { chat });
    }
    if (req.method === 'POST' && (url.pathname === '/api/message' || url.pathname === '/api/signal')) {
      const chat = has(db.chats, b.chat) ? db.chats[b.chat] : null;
      if (!chat || !chat.members.includes(me)) return send(res, 403, { error: 'Нет доступа' });
      if (url.pathname === '/api/message') {
        const text = String(b.text || '').trim().slice(0, 4000);
        if (!text) return send(res, 400, { error: 'Пусто' });
        const msg = { from: me, text, at: Date.now() };
        chat.messages.push(msg); if (chat.messages.length > 1000) chat.messages.shift(); save();
        chat.members.forEach(m => push(m, { type: 'message', chat: chat.id, msg }));
        return send(res, 200, {});
      }
      if (chat.group) return send(res, 400, { error: 'Звонки только один на один' });
      const to = chat.members.find(m => m !== me);
      if (!online.get(to)?.size) return send(res, 409, { error: 'Собеседник не в сети' });
      push(to, { type: 'signal', chat: chat.id, from: me, data: b.data });
      return send(res, 200, {});
    }
    send(res, 404, { error: 'Не найдено' });
  } catch { send(res, 400, { error: 'Ошибка запроса' }); }
}).listen(PORT, () => console.log('http://localhost:' + PORT));
