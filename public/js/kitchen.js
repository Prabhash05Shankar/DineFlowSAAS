import { $, esc, api, toast, chime, unlockAudio, minutesSince, clock, staffSession, REQUEST_LABEL, icon } from './common.js';

const auth = staffSession('kitchen');
// Admins may open the kitchen display with their own session.
const token = () => auth.get() || staffSession('admin').get();
let state = { orders: [], requests: [] };
let soundOn = localStorage.getItem('dineflow.kitchen.sound') !== 'off';
let socket;

const COLUMN = { placed: 'new', accepted: 'cooking', preparing: 'cooking', ready: 'ready' };
const NEXT = {
  placed: [['accepted', 'Accept', 'primary']],
  accepted: [['preparing', 'Start cooking', 'primary']],
  preparing: [['ready', 'Mark ready', 'ok']],
  ready: [['served', 'Served', 'ok']], // label gets the table added in ticket()
};

async function start() {
  if (!token()) return showLogin();
  try {
    state = await api('/staff/board', { token: token() });
  } catch (e) {
    if (e.status === 401) { auth.clear(); return showLogin(); }
    toast(e.message, 'bad');
  }
  $('#login').hidden = true;
  $('#kds').hidden = false;
  render();
  connect();
}

function showLogin() {
  $('#kds').hidden = true;
  $('#login').hidden = false;
  $('#pin').focus();
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  unlockAudio();
  try {
    const r = await api('/auth/login', { method: 'POST', body: { role: 'kitchen', secret: $('#pin').value } });
    auth.set(r.token);
    $('#pin').value = '';
    start();
  } catch (err) { toast(err.message, 'bad'); }
});

$('#logout').addEventListener('click', () => { auth.clear(); socket?.disconnect(); showLogin(); });
$('#sound').addEventListener('click', () => {
  soundOn = !soundOn;
  localStorage.setItem('dineflow.kitchen.sound', soundOn ? 'on' : 'off');
  unlockAudio();
  if (soundOn) chime();
  renderSound();
});
document.addEventListener('pointerdown', unlockAudio, { once: true });

function renderSound() { $('#sound').innerHTML = soundOn ? `${icon('volume')} Sound on` : `${icon('volume-off')} Sound off`; }

function connect() {
  socket?.disconnect();
  // eslint-disable-next-line no-undef
  socket = io({ auth: { staffToken: token() } });
  socket.on('connect', async () => {
    $('#conn').classList.add('on');
    try { state = await api('/staff/board', { token: token() }); render(); } catch { /* ignore */ }
  });
  socket.on('disconnect', () => $('#conn').classList.remove('on'));
  socket.on('order:new', (o) => {
    upsert(o);
    if (soundOn) chime();
    toast(`New order · Table ${o.table_label}`);
  });
  socket.on('order:update', upsert);
  socket.on('order:deleted', (o) => { state.orders = state.orders.filter((x) => x.id !== o.id); render(); });
  socket.on('request:new', (r) => {
    state.requests = [...state.requests.filter((x) => x.id !== r.id), r];
    renderAlerts();
    if (soundOn) chime();
  });
  socket.on('request:update', async (r) => {
    if (r.all) {
      try { state = await api('/staff/board', { token: token() }); render(); } catch { /* ignore */ }
      return;
    }
    state.requests = state.requests.filter((x) => x.id !== r.id);
    renderAlerts();
  });
}

function upsert(o) {
  state.orders = state.orders.filter((x) => x.id !== o.id);
  if (COLUMN[o.status]) state.orders.push(o);
  state.orders.sort((a, b) => a.id - b.id);
  render();
}

function render() {
  renderSound();
  renderAlerts();
  for (const col of ['new', 'cooking', 'ready']) {
    const list = state.orders.filter((o) => COLUMN[o.status] === col);
    $(`#c-${col}`).textContent = list.length;
    $(`#l-${col}`).innerHTML = list.length ? list.map(ticket).join('') : '<div class="empty">Nothing here</div>';
  }
}

function ticket(o) {
  const mins = minutesSince(o.created_at);
  const heat = mins >= 25 ? 'late' : mins >= 15 ? 'warm' : '';
  return `
    <article class="ticket ${heat}">
      ${o.status === 'ready' ? `
      <div class="serve-to">
        <span class="serve-label">${icon('bell')} Serve to</span>
        <span class="serve-table">Table ${esc(o.table_label)}</span>
        <span class="serve-wait">ready ${minutesSince(o.updated_at)}m</span>
      </div>` : ''}
      <div class="head">
        <span class="tbl">${esc(o.table_label)}</span>
        <span class="muted">#${o.id} · ${clock(o.created_at)}</span>
        <span class="timer">${mins}m</span>
      </div>
      ${o.status === 'preparing' ? '<p class="muted small">Cooking</p>' : o.status === 'accepted' ? '<p class="muted small">Accepted · not started</p>' : ''}
      <ul>${o.items.map((i) => `<li><b>${i.qty}×</b>${esc(i.name)}${i.note ? ` <span class="muted">(${esc(i.note)})</span>` : ''}</li>`).join('')}</ul>
      ${o.note ? `<div class="note">${icon('note')} ${esc(o.note)}</div>` : ''}
      <div class="actions">
        ${NEXT[o.status].map(([s, label, kind]) => `<button class="btn ${kind}" data-id="${o.id}" data-status="${s}">${s === 'served' ? `${icon('check')} Served to ${esc(o.table_label)}` : label}</button>`).join('')}
        ${o.status === 'placed' ? `<button class="btn danger" data-id="${o.id}" data-status="cancelled">Reject</button>` : ''}
      </div>
    </article>`;
}

function renderAlerts() {
  $('#alerts').innerHTML = state.requests.map((r) => `
    <div class="alert">
      ${icon(r.type === 'water' ? 'droplet' : r.type === 'bill' ? 'receipt' : 'bell')}<span class="t">${esc(r.table_label)}</span>
      <span>${esc(REQUEST_LABEL[r.type] || r.type)}${r.type === 'bill' && r.note ? ` · ${esc(r.note)}` : ''}</span>
      <button class="btn small" data-req="${r.id}">Done</button>
    </div>`).join('');
}

document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-status]');
  if (b) {
    if (b.dataset.status === 'cancelled' && !confirmInline(b)) return;
    b.disabled = true;
    try {
      upsert(await api(`/staff/orders/${b.dataset.id}`, { method: 'PATCH', body: { status: b.dataset.status }, token: token() }));
    } catch (err) {
      toast(err.message, 'bad');
      b.disabled = false;
    }
    return;
  }
  const r = e.target.closest('[data-req]');
  if (r) {
    r.disabled = true;
    try {
      await api(`/staff/requests/${r.dataset.req}`, { method: 'PATCH', token: token() });
      state.requests = state.requests.filter((x) => String(x.id) !== r.dataset.req);
      renderAlerts();
    } catch (err) { toast(err.message, 'bad'); r.disabled = false; }
  }
});

/** Two-tap confirm without a browser dialog. */
function confirmInline(btn) {
  if (btn.dataset.armed) return true;
  btn.dataset.armed = '1';
  btn.textContent = 'Tap again to reject';
  setTimeout(() => { if (btn.isConnected) { delete btn.dataset.armed; btn.textContent = 'Reject'; } }, 3000);
  return false;
}

// Timers and clock.
setInterval(() => {
  $('#clock').textContent = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (!$('#kds').hidden) render();
}, 30_000);
$('#clock').textContent = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

start();
