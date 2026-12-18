import { $, $$, esc, money, api, toast, chime, unlockAudio, ago, minutesSince, staffSession, STATUS_LABEL, REQUEST_LABEL, icon, heroIcon } from './common.js';

const auth = staffSession('waiter');
// An admin may open the waiter app with their own session.
const token = () => auth.get() || staffSession('admin').get();
const call = (path, opts = {}) => api(path, { ...opts, token: token() }).catch((e) => {
  if (e.status === 401) { auth.clear(); showLogin(); }
  throw e;
});

let state = { orders: [], requests: [], tables: [] };
let view = 'tasks';
let socket;
let soundOn = localStorage.getItem('dineflow.waiter.sound') !== 'off';
let openTableId = null;

const REQUEST_ICON = { waiter: 'bell', water: 'droplet', bill: 'receipt', cutlery: 'utensils', other: 'bell' };
const METHOD_LABEL = { online: 'UPI', cash: 'Cash', counter: 'Counter' };

// ---------- auth ----------
function showLogin() {
  socket?.disconnect();
  $('#app').hidden = true;
  $('#login').hidden = false;
  $('#pin').focus();
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  unlockAudio();
  try {
    const r = await api('/auth/login', { method: 'POST', body: { role: 'waiter', secret: $('#pin').value } });
    auth.set(r.token);
    $('#pin').value = '';
    start();
  } catch (err) { toast(err.message, 'bad'); }
});

$('#logout').addEventListener('click', () => { auth.clear(); showLogin(); });
$('#sound').addEventListener('click', () => {
  soundOn = !soundOn;
  localStorage.setItem('dineflow.waiter.sound', soundOn ? 'on' : 'off');
  unlockAudio();
  if (soundOn) chime();
  renderSound();
});
document.addEventListener('pointerdown', unlockAudio, { once: true });
function renderSound() {
  $('#sound').innerHTML = icon(soundOn ? 'volume' : 'volume-off');
  $('#sound').setAttribute('aria-label', soundOn ? 'Sound on' : 'Sound off');
}

async function start() {
  if (!token()) return showLogin();
  try { await load(); } catch { return; }
  $('#login').hidden = true;
  $('#app').hidden = false;
  $('#r-name').textContent = 'On shift';
  renderSound();
  render();
  connect();
}

async function load() {
  const [board, tables] = await Promise.all([call('/staff/board'), call('/floor/tables')]);
  state = { orders: board.orders, requests: board.requests, tables };
}

const refresh = debounce(async () => {
  try {
    await load();
    render();
    if (openTableId !== null && $('#table-sheet')) openTable(openTableId, { keepScroll: true });
  } catch { /* shown by call() */ }
}, 200);

function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }

function connect() {
  socket?.disconnect();
  // eslint-disable-next-line no-undef
  socket = io({ auth: { staffToken: token() } });
  socket.on('connect', () => { $('#conn').classList.add('on'); refresh(); });
  socket.on('disconnect', () => $('#conn').classList.remove('on'));
  socket.on('order:update', (o) => {
    if (o.status === 'ready') alert(`Food ready · serve to Table ${o.table_label}`);
    refresh();
  });
  socket.on('order:new', refresh);
  socket.on('order:deleted', refresh);
  socket.on('request:new', (r) => { alert(`Table ${r.table_label}: ${REQUEST_LABEL[r.type] || r.type}`); refresh(); });
  socket.on('request:update', refresh);
  socket.on('session:update', (s) => {
    if (s.payment_method === 'cash' && s.payment_status === 'requested') alert(`Table ${s.table_label} wants to pay cash`);
    refresh();
  });
  socket.on('menu:update', () => { menuCache = null; });
}

function alert(msg) {
  if (soundOn) chime();
  try { navigator.vibrate?.([120, 60, 120]); } catch { /* ignore */ }
  toast(msg, 'ok');
}

// ---------- views ----------
$$('[data-view]').forEach((b) => b.addEventListener('click', () => {
  view = b.dataset.view;
  $$('[data-view]').forEach((x) => x.classList.toggle('on', x === b));
  $('#view-tasks').hidden = view !== 'tasks';
  $('#view-tables').hidden = view !== 'tables';
  render();
  window.scrollTo({ top: 0 });
}));

function cashToCollect() {
  return state.tables.filter((t) => t.session && t.session.payment_method === 'cash' && t.session.payment_status === 'requested');
}

/** Calls to show; a cash bill request is shown once, as a "Collect cash" card. */
function visibleCalls(cash) {
  const cashTables = new Set(cash.map((t) => t.id));
  return state.requests.filter((r) => !(r.type === 'bill' && cashTables.has(r.table_id)));
}

function render() {
  const ready = state.orders.filter((o) => o.status === 'ready');
  const cash = cashToCollect();
  const calls = visibleCalls(cash);
  const total = ready.length + calls.length + cash.length;
  $('#tasks-badge').hidden = !total;
  $('#tasks-badge').textContent = total;
  document.title = total ? `(${total}) Waiter · DineFlow` : 'Waiter · DineFlow';
  if (view === 'tasks') renderTasks(ready, cash, calls); else renderTables();
}

function renderTasks(ready, cash, calls) {
  const el = $('#view-tasks');
  if (!ready.length && !calls.length && !cash.length) {
    el.innerHTML = `<div class="empty">${heroIcon('check-circle', 'ok')}<b>All caught up</b><br>New food, calls and bills will appear here.</div>`;
    return;
  }
  el.innerHTML = `
    ${ready.length ? `
    <section class="w-section"><h2>${icon('bell')} Ready to serve <span class="count">${ready.length}</span></h2>
      ${ready.map((o) => `
        <article class="card task serve">
          <div class="task-head">
            <div class="task-ic">${icon('utensils')}</div>
            <div class="grow"><div class="task-kicker">Serve to</div><div class="task-table">Table ${esc(o.table_label)}</div></div>
            <span class="age">${minutesSince(o.updated_at)}m</span>
          </div>
          <ul>${o.items.map((i) => `<li><b>${i.qty}×</b>${esc(i.name)}${i.note ? ` <span class="muted">(${esc(i.note)})</span>` : ''}</li>`).join('')}</ul>
          ${o.note ? `<p class="muted small">${icon('note')} ${esc(o.note)}</p>` : ''}
          <button class="btn ok lg block" data-served="${o.id}">${icon('check')} Served to ${esc(o.table_label)}</button>
        </article>`).join('')}
    </section>` : ''}
    ${calls.length ? `
    <section class="w-section"><h2>${icon('bell')} Table calls <span class="count">${calls.length}</span></h2>
      ${calls.map((r) => `
        <article class="card task call">
          <div class="task-head">
            <div class="task-ic">${icon(REQUEST_ICON[r.type] || 'bell')}</div>
            <div class="grow"><div class="task-kicker">${esc(REQUEST_LABEL[r.type] || r.type)}${r.type === 'bill' && r.note ? ` · ${esc(METHOD_LABEL[r.note] || r.note)}` : ''}</div>
              <div class="task-table">Table ${esc(r.table_label)}</div></div>
            <span class="age">${ago(r.created_at)}</span>
          </div>
          <button class="btn primary block" data-done="${r.id}">${icon('check')} Done</button>
        </article>`).join('')}
    </section>` : ''}
    ${cash.length ? `
    <section class="w-section"><h2>${icon('cash')} Collect cash <span class="count">${cash.length}</span></h2>
      ${cash.map((t) => `
        <article class="card task cash">
          <div class="task-head">
            <div class="task-ic">${icon('cash')}</div>
            <div class="grow"><div class="task-kicker">Bill #${t.session.id} · cash</div><div class="task-table">Table ${esc(t.label)}</div></div>
            <b class="num" style="font-size:1.2rem">${money(t.session.bill.total)}</b>
          </div>
          <button class="btn block" data-cash="${t.session.id}" data-amount="${t.session.bill.total}">${icon('wallet')} Cash collected · close bill</button>
        </article>`).join('')}
    </section>` : ''}`;
}

function tableState(t) {
  if (!t.session) return { cls: 'free', text: 'Free' };
  const attn = t.ready || t.calls || ['requested', 'verifying'].includes(t.session.payment_status);
  return { cls: attn ? 'busy attn' : 'busy', text: `Seated · ${money(t.session.bill.total)}` };
}

function renderTables() {
  const el = $('#view-tables');
  el.innerHTML = `
    <section class="w-section"><h2>${icon('table')} Tables</h2>
      <div class="t-grid">
        ${state.tables.map((t) => {
          const st = tableState(t);
          return `
          <button class="t-tile ${st.cls}" data-table="${t.id}">
            <span class="t-label">${esc(t.label)}</span>
            <span class="small muted">${st.text} · ${t.seats} seats</span>
            <span class="t-badges">
              ${t.ready ? `<span class="pill ok">${t.ready} ready</span>` : ''}
              ${t.calls ? `<span class="pill brand">${t.calls} call${t.calls > 1 ? 's' : ''}</span>` : ''}
              ${t.cooking ? `<span class="pill">${t.cooking} cooking</span>` : ''}
              ${t.session && t.session.payment_status !== 'unpaid' ? `<span class="pill warn">Bill · ${esc(METHOD_LABEL[t.session.payment_method] || '')}</span>` : ''}
            </span>
          </button>`;
        }).join('')}
      </div>
    </section>`;
}

// ---------- actions ----------
/** Two-tap confirm on a button, without a browser dialog. */
function armed(btn, label) {
  if (btn.dataset.armed) return true;
  btn.dataset.armed = '1';
  const old = btn.innerHTML;
  btn.textContent = label;
  setTimeout(() => { if (btn.isConnected) { delete btn.dataset.armed; btn.innerHTML = old; } }, 3000);
  return false;
}

document.addEventListener('click', async (e) => {
  const t = e.target;
  const served = t.closest('[data-served]');
  const done = t.closest('[data-done]');
  const cash = t.closest('[data-cash]');
  const tile = t.closest('[data-table]');
  try {
    if (served) {
      served.disabled = true;
      await call(`/staff/orders/${served.dataset.served}`, { method: 'PATCH', body: { status: 'served' } });
      toast('Marked as served', 'ok');
    } else if (done) {
      done.disabled = true;
      await call(`/staff/requests/${done.dataset.done}`, { method: 'PATCH' });
    } else if (cash) {
      if (!armed(cash, `Got ${money(Number(cash.dataset.amount))}? Tap to close`)) return;
      cash.disabled = true;
      const s = await call(`/floor/sessions/${cash.dataset.cash}/cash`, { method: 'POST' });
      toast(`Table ${s.table_label} paid · ${money(s.bill.total)}`, 'ok');
    } else if (tile) {
      openTable(Number(tile.dataset.table));
      return;
    } else return;
    refresh();
  } catch (err) {
    toast(err.message, 'bad');
    refresh();
  }
});

// ---------- table sheet ----------
async function openTable(id, { keepScroll = false } = {}) {
  openTableId = id;
  let d;
  try { d = await call(`/floor/tables/${id}`); } catch { return; }
  const existing = $('#table-sheet .modal');
  const scroll = keepScroll && existing ? existing.scrollTop : 0;
  const s = d.session;
  const canCash = s && s.bill.total > 0 && (!s.payment_method || s.payment_method === 'cash');
  const html = `
    <div class="spread"><h2>Table ${esc(d.table.label)}</h2><button class="btn ghost small" data-close>Close</button></div>
    <p class="muted small">${d.table.seats} seats · ${s ? `Bill #${s.id} · since ${ago(s.opened_at)}` : 'Free'}</p>
    ${d.requests.length ? `<div class="sheet-section"><h3>Calls</h3>
      ${d.requests.map((r) => `<div class="line">${icon(REQUEST_ICON[r.type] || 'bell')}<span class="grow"><b>${esc(REQUEST_LABEL[r.type] || r.type)}</b> <span class="muted small">${ago(r.created_at)}</span></span>
        <button class="btn small" data-done="${r.id}">Done</button></div>`).join('')}</div>` : ''}
    <div class="sheet-section"><h3>Orders</h3>
      ${d.orders.length ? d.orders.map((o) => `
        <div class="line"><span class="grow"><b>#${o.id}</b> · ${o.items.map((i) => `${i.qty}× ${esc(i.name)}`).join(', ')}
          <br><span class="muted small">${ago(o.created_at)}</span></span>
          <span class="pill ${o.status === 'ready' || o.status === 'served' ? 'ok' : o.status === 'cancelled' ? 'bad' : 'brand'}">${STATUS_LABEL[o.status]}</span>
          ${o.status === 'ready' ? `<button class="btn ok small" data-served="${o.id}">Served</button>` : ''}
        </div>`).join('') : '<p class="muted">No orders yet.</p>'}
    </div>
    ${s ? `<div class="sheet-section"><h3>Bill</h3>
      <div class="spread"><span>Total${s.bill.tax ? ' incl. tax' : ''}</span><b class="num" style="font-size:1.3rem">${money(s.bill.total)}</b></div>
      ${s.payment_status !== 'unpaid' ? `<p class="muted small" style="margin-top:4px">Guest chose ${esc(METHOD_LABEL[s.payment_method] || '—')}${s.payment_status === 'verifying' ? ' · paid online, manager to verify' : ''}</p>` : ''}
    </div>` : ''}
    <div class="sheet-actions">
      <button class="btn primary lg block" id="take-order">${icon('note')} Take order</button>
      ${canCash ? `<button class="btn lg block" data-cash="${s.id}" data-amount="${s.bill.total}">${icon('wallet')} Cash collected · close bill</button>` : ''}
    </div>`;
  if (existing) existing.innerHTML = html;
  else sheet('table-sheet', html, () => { openTableId = null; });
  $('#table-sheet .modal').scrollTop = scroll;
  $('#take-order').onclick = () => takeOrder(d.table);
}

// ---------- take an order ----------
let menuCache = null;
async function takeOrder(table) {
  menuCache = menuCache || await call('/floor/menu');
  const items = new Map(menuCache.flatMap((c) => c.items.map((i) => [i.id, i])));
  const cart = new Map();
  let q = '';
  let note = '';

  const m = sheet('order-sheet', '');
  const draw = () => {
    const total = [...cart].reduce((n, [id, qty]) => n + items.get(id).price * qty, 0);
    const count = [...cart.values()].reduce((a, b) => a + b, 0);
    const match = (i) => !q || i.name.toLowerCase().includes(q.toLowerCase());
    m.querySelector('.modal').innerHTML = `
      <div class="spread"><h2>Order · Table ${esc(table.label)}</h2><button class="btn ghost small" data-close>Close</button></div>
      <input class="input" id="pick-q" type="search" placeholder="Search dishes" value="${esc(q)}" style="margin-top:10px" aria-label="Search dishes">
      ${menuCache.map((c) => {
        const list = c.items.filter(match);
        return list.length ? `<div class="pick-cat">${esc(c.name)}</div>${list.map((i) => {
          const n = cart.get(i.id) || 0;
          return `<div class="pick ${i.sold_out ? 'sold' : ''}">
            <span class="veg-mark ${i.veg ? '' : 'non'}"></span>
            <span class="grow">${esc(i.name)}<br><span class="muted small num">${money(i.price)}${i.low_stock !== null ? ` · ${i.low_stock} left` : ''}</span></span>
            ${i.sold_out ? '<span class="pill bad">Sold out</span>' : n
              ? `<div class="qty"><button data-dec="${i.id}" aria-label="Remove one">−</button><span>${n}</span><button data-inc="${i.id}" aria-label="Add one">+</button></div>`
              : `<button class="btn small" data-inc="${i.id}">Add</button>`}
          </div>`;
        }).join('')}` : '';
      }).join('')}
      <div class="pick-bar">
        <input class="input" id="pick-note" placeholder="Note for the kitchen (optional)" value="${esc(note)}" maxlength="300">
        <button class="btn primary lg block" id="send-order" style="margin-top:8px" ${count ? '' : 'disabled'}>Send to kitchen${count ? ` · ${count} item${count > 1 ? 's' : ''} · ${money(total)}` : ''}</button>
      </div>`;
    const qi = m.querySelector('#pick-q');
    qi.oninput = () => { q = qi.value; const pos = qi.selectionStart; draw(); const n = m.querySelector('#pick-q'); n.focus(); n.setSelectionRange(pos, pos); };
    m.querySelector('#pick-note').oninput = (e) => { note = e.target.value; };
    m.querySelector('#send-order').onclick = async (e) => {
      e.currentTarget.disabled = true;
      try {
        const o = await call(`/floor/tables/${table.id}/orders`, {
          method: 'POST', body: { items: [...cart].map(([id, qty]) => ({ id, qty })), note },
        });
        m.remove();
        toast(`Order #${o.id} sent to the kitchen`, 'ok');
        menuCache = null;
        refresh();
      } catch (err) {
        toast(err.message, 'bad');
        if (err.status === 409) { menuCache = await call('/floor/menu'); }
        draw();
      }
    };
  };
  m.addEventListener('click', (e) => {
    const inc = e.target.closest('[data-inc]');
    const dec = e.target.closest('[data-dec]');
    if (!inc && !dec) return;
    const id = Number((inc || dec).dataset.inc || (inc || dec).dataset.dec);
    const it = items.get(id);
    const next = (cart.get(id) || 0) + (inc ? 1 : -1);
    if (inc && it.low_stock !== null && next > it.low_stock) return toast(`Only ${it.low_stock} left.`);
    if (next <= 0) cart.delete(id); else cart.set(id, next);
    draw();
  });
  draw();
}

// ---------- sheet helper ----------
function sheet(id, html, onClose) {
  $(`#${id}`)?.remove();
  const wrap = document.createElement('div');
  wrap.className = 'modal-backdrop';
  wrap.id = id;
  wrap.innerHTML = `<div class="modal" role="dialog" aria-modal="true">${html}</div>`;
  const close = () => { wrap.remove(); onClose?.(); };
  wrap.addEventListener('click', (e) => { if (e.target === wrap || e.target.closest('[data-close]')) close(); });
  document.body.append(wrap);
  return wrap;
}
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { $$('.modal-backdrop').forEach((m) => m.remove()); openTableId = null; }
});

// Keep the "waiting N min" numbers fresh.
setInterval(() => { if (!$('#app').hidden) render(); }, 30_000);

start();
