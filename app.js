const $ = id => document.getElementById(id);
let names = {};
let token = localStorage.getItem('token'), me, chats = {}, current, ice, es, call;

async function api(path, data) {
  const r = await fetch('/api/' + path, { method: data ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + token }, body: data ? JSON.stringify(data) : undefined });
  const j = await r.json();
  if (!r.ok) throw Object.assign(new Error(j.error), { status: r.status });
  return j;
}
const show = id => ['auth', 'home', 'chat'].forEach(s => $(s).hidden = s !== id);
const nameOf = m => names[m] || m;
const title = c => c.group ? c.title : nameOf(c.members.find(m => m !== me));

const el = (tag, cls, text) => Object.assign(document.createElement(tag), { className: cls, textContent: text });
function renderList() {
  const q = $('search').value.trim().toLowerCase();
  const list = Object.values(chats).filter(c => title(c).toLowerCase().includes(q))
    .sort((a, b) => (b.messages.at(-1)?.at || 0) - (a.messages.at(-1)?.at || 0));
  $('list').replaceChildren(...list.map(c => {
    const b = el('button', '', ''), name = title(c), last = c.messages.at(-1);
    const av = el('i', 'av', name[0].toUpperCase()), mid = el('span', 'mid', '');
    av.style.background = `hsl(${[...name].reduce((n, x) => n + x.charCodeAt(0) * 37, 0) % 360} 55% 48%)`;
    mid.append(el('span', '', name), el('span', '', last ? last.text : 'Нет сообщений'));
    b.append(av, mid, el('span', 'time', last ? new Date(last.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''));
    b.onclick = () => open_(c.id);
    return b;
  }));
}
$('search').oninput = renderList;
function bubble(m) {
  const d = document.createElement('div'), s = document.createElement('small');
  d.className = 'm' + (m.from === me ? ' own' : '');
  s.textContent = nameOf(m.from) + ' · ' + new Date(m.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  d.append(s, m.text);
  $('msgs').append(d);
  $('msgs').scrollTop = 1e9;
}
function open_(id) {
  current = id; const c = chats[id];
  show('chat'); $('title').textContent = title(c);
  $('audio').hidden = $('video').hidden = c.group;
  $('msgs').replaceChildren(); c.messages.forEach(bubble);
}
async function refresh() {
  const s = await api('state');
  me = s.me; ice = s.ice; names = s.names; chats = Object.fromEntries(s.chats.map(c => [c.id, c]));
  $('who').textContent = nameOf(me); renderList();
  if (current) open_(current);
}
async function start() {
  try { await refresh(); } catch (e) { if (e.status === 401) logout(); else setTimeout(start, 3000); return; }
  if (!current) show('home');
  es?.close();
  es = new EventSource('/api/events?token=' + token);
  es.onopen = () => refresh().catch(() => {}); // догрузить пропущенное после обрыва
  es.onmessage = e => {
    const v = JSON.parse(e.data);
    if (v.type === 'chat') { chats[v.chat.id] = v.chat; renderList(); refresh().catch(() => {}); }
    if (v.type === 'message' && chats[v.chat]) {
      chats[v.chat].messages.push(v.msg); renderList();
      if (current === v.chat) bubble(v.msg);
    }
    if (v.type === 'signal') onSignal(v).catch(e => { alert(e.message); end(true); });
  };
}
function logout() { localStorage.removeItem('token'); es?.close(); token = current = null; show('auth'); }

async function auth(register) {
  try {
    const r = await api('auth', { name: $('name').value, nick: $('nick').value, pass: $('pass').value, invite: $('invite').value, register });
    token = r.token; localStorage.setItem('token', token); start();
  } catch (e) { alert(e.message); }
}
$('login').onclick = () => auth(false);
$('reg').onclick = () => auth(true);
$('out').onclick = logout;
$('back').onclick = () => { current = null; show('home'); };
$('new').onclick = async () => {
  const who = prompt('Номер телефона собеседника (для группы — несколько через запятую)');
  if (!who) return;
  const members = who.split(',');
  const t = members.length > 1 ? prompt('Название группы') : '';
  try { const { chat } = await api('chat', { members, title: t }); chats[chat.id] = chat; await refresh(); open_(chat.id); }
  catch (e) { alert(e.message); }
};
async function sendMsg() {
  const text = $('text').value.trim();
  if (!text) return;
  try { await api('message', { chat: current, text }); $('text').value = ''; } catch (e) { alert(e.message); }
}
$('sendBtn').onclick = sendMsg;
$('text').onkeydown = e => { if (e.key === 'Enter') sendMsg(); };

// --- Звонки (WebRTC) ---
const signal = (chat, data) => api('signal', { chat, data });
function ui(status, incoming) {
  $('call').hidden = false; $('status').textContent = status;
  $('accept').hidden = !incoming; $('mute').hidden = incoming;
}
async function media(c, video) {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video });
  if (call !== c) { stream.getTracks().forEach(t => t.stop()); return false; }
  c.stream = stream; $('local').srcObject = stream;
  const pc = c.pc = new RTCPeerConnection({ iceServers: ice });
  stream.getTracks().forEach(t => pc.addTrack(t, stream));
  pc.ontrack = e => $('remote').srcObject = e.streams[0];
  pc.onicecandidate = e => e.candidate && signal(c.chat, { kind: 'ice', id: c.id, candidate: e.candidate }).catch(() => {});
  pc.onconnectionstatechange = () => {
    if (call !== c) return;
    if (pc.connectionState === 'connected') $('status').textContent = 'Разговор: ' + c.peer;
    if (pc.connectionState === 'failed') { alert('Не удалось соединиться (возможно, нужен TURN-сервер)'); end(true); }
  };
  return true;
}
const flush = async c => { while (c.queue.length) await c.pc.addIceCandidate(c.queue.shift()); };
async function dial(video) {
  if (call) return;
  const c = call = { id: Math.random().toString(36).slice(2), chat: current, peer: title(chats[current]), queue: [] };
  ui('Звоним: ' + c.peer, false);
  try {
    if (!await media(c, video)) return;
    await c.pc.setLocalDescription(await c.pc.createOffer());
    await signal(c.chat, { kind: 'offer', id: c.id, sdp: c.pc.localDescription, video });
  } catch (e) { alert(e.message); end(true); }
}
$('audio').onclick = () => dial(false);
$('video').onclick = () => dial(true);
$('accept').onclick = async () => {
  const c = call; $('accept').hidden = true; $('mute').hidden = false;
  try {
    if (!await media(c, c.video)) return;
    await c.pc.setRemoteDescription(c.offer);
    await flush(c);
    await c.pc.setLocalDescription(await c.pc.createAnswer());
    await signal(c.chat, { kind: 'answer', id: c.id, sdp: c.pc.localDescription });
  } catch (e) { alert(e.message); end(true); }
};
async function onSignal({ chat, from, data }) {
  if (data.kind === 'offer') {
    if (call) return signal(chat, { kind: 'end', id: data.id });
    call = { id: data.id, chat, peer: nameOf(from), offer: data.sdp, video: data.video, queue: [] };
    ui((data.video ? 'Видеозвонок: ' : 'Звонок: ') + nameOf(from), true);
    navigator.vibrate?.([500, 300, 500]);
    return;
  }
  const c = call;
  if (!c || c.id !== data.id) return;
  if (data.kind === 'end') return end(false);
  if (data.kind === 'answer') { await c.pc.setRemoteDescription(data.sdp); await flush(c); }
  if (data.kind === 'ice') { c.queue.push(data.candidate); if (c.pc?.remoteDescription) await flush(c); }
}
function end(notify) {
  const c = call; if (!c) return;
  call = null;
  if (notify) signal(c.chat, { kind: 'end', id: c.id }).catch(() => {});
  c.pc?.close(); c.stream?.getTracks().forEach(t => t.stop());
  $('local').srcObject = $('remote').srcObject = null; $('call').hidden = true;
}
$('hang').onclick = () => end(true);
$('mute').onclick = () => {
  const t = call?.stream?.getAudioTracks()[0]; if (!t) return;
  t.enabled = !t.enabled; $('mute').textContent = t.enabled ? 'Микрофон' : 'Микрофон выкл.';
};
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js');
if (token) start(); else show('auth');
