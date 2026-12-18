import { $, $$, esc, money, setCurrency, api, toast, ago, minutesSince, STATUS_LABEL, icon, heroIcon } from './common.js';

const token = decodeURIComponent(location.pathname.split('/')[2] || '');
const base = `/t/${encodeURIComponent(token)}`;
const store = {
  cartKey: `dineflow.cart.${token}`,
  visitKey: `dineflow.visit.${token}`,
  reviewedKey: (sid) => `dineflow.reviewed.${sid}`,
};

const state = {
  restaurant: null,
  table: null,
  menu: [],
  items: new Map(),
  session: null,
  orders: [],
  requests: [],
  cart: new Map(JSON.parse(localStorage.getItem(store.cartKey) || '[]')),
  view: 'menu',
  filter: { q: '', veg: false },
  bill: null,
};

// ---------- boot ----------
async function boot() {
  try {
    const d = await api(base);
    state.restaurant = d.restaurant;
    state.table = d.table;
    state.requests = d.requests;
    setCurrency(d.restaurant.currency);
    setMenu(d.menu);
    document.title = `${d.restaurant.name} · Table ${d.table.label}`;
    $('#r-name').textContent = d.restaurant.name;
    $('#r-tagline').textContent = d.restaurant.tagline || '';
    $('#t-label').textContent = `Table ${d.table.label}`;
    $('#wifi-btn').hidden = !d.restaurant.has_wifi;
    $('#boot').hidden = true;
    $('#app').hidden = false;
    renderMenu();
    renderCartBar();
    renderRequestButtons();
    await refreshSession();
    connect();
    await maybeAskForReview();
  } catch (e) {
    fatal(e.message);
  }
}

function fatal(msg) {
  $('#boot').hidden = true;
  $('#app').hidden = true;
  $('#fatal').hidden = false;
  $('#fatal-msg').textContent = msg;
}

function setMenu(menu) {
  state.menu = menu;
  state.items = new Map(menu.flatMap((c) => c.items.map((i) => [i.id, i])));
  // Drop cart lines for items that disappeared or sold out.
  let changed = false;
  for (const [id, qty] of state.cart) {
    const it = state.items.get(id);
    if (!it || it.sold_out) { state.cart.delete(id); changed = true; }
    else if (it.low_stock !== null && qty > it.low_stock) { state.cart.set(id, it.low_stock); changed = true; }
  }
  if (changed) { saveCart(); toast('Your cart was updated: something sold out.'); }
}

async function refreshSession() {
  const d = await api(`${base}/session`);
  state.session = d.session;
  state.orders = d.orders;
  state.requests = d.requests;
  if (d.session) localStorage.setItem(store.visitKey, String(d.session.id));
  renderOrders();
  renderRequestButtons();
  if (state.view === 'bill') await renderBill();
}

// ---------- realtime ----------
function connect() {
  // eslint-disable-next-line no-undef
  const socket = io({ auth: { tableToken: token } });
  socket.on('order:update', (o) => {
    refreshSession();
    if (o.status === 'ready') toast(`Order #${o.id} is ready — coming to your table!`, 'ok');
    else if (o.status === 'cancelled') toast(`Order #${o.id} was cancelled by the restaurant.`, 'bad');
    vibrate();
  });
  socket.on('order:new', refreshSession);
  socket.on('order:deleted', (o) => {
    refreshSession();
    toast(`Order #${o.id} was removed by the restaurant.`, 'bad');
  });
  socket.on('request:new', refreshSession);
  socket.on('request:update', refreshSession);
  socket.on('session:update', async (s) => {
    if (s.status === 'closed' && s.payment_status === 'paid') {
      localStorage.setItem(store.visitKey, String(s.id));
      state.cart.clear(); saveCart(); renderCartBar();
      state.session = null; state.orders = [];
      renderOrders();
      showReview(s);
    } else {
      await refreshSession();
    }
  });
  socket.on('menu:update', async () => {
    try {
      setMenu(await api(`${base}/menu`));
      renderMenu(); renderCartBar();
    } catch { /* keep the old menu */ }
  });
  socket.on('table:revoked', () => fatal('This table’s QR code was changed. Please scan the new code on your table.'));
  socket.on('connect', () => { if (state.table) refreshSession().catch(() => {}); });
}

const vibrate = () => { try { navigator.vibrate?.(80); } catch { /* ignore */ } };

// ---------- views ----------
function go(view) {
  state.view = view;
  for (const v of ['menu', 'orders', 'bill', 'review']) $(`#view-${v}`).hidden = v !== view;
  $$('.tabs button').forEach((b) => b.classList.toggle('on', b.dataset.go === view));
  renderCartBar();
  if (view === 'bill') renderBill();
  window.scrollTo({ top: 0 });
}

document.addEventListener('click', (e) => {
  const goBtn = e.target.closest('[data-go]');
  if (goBtn) go(goBtn.dataset.go);
});

// ---------- menu ----------
function matches(item) {
  if (state.filter.veg && !item.veg) return false;
  const q = state.filter.q.trim().toLowerCase();
  return !q || item.name.toLowerCase().includes(q) || item.description.toLowerCase().includes(q);
}

function renderMenu() {
  const cats = state.menu.map((c) => ({ ...c, items: c.items.filter(matches) })).filter((c) => c.items.length);
  $('#chips').innerHTML = cats.map((c, i) => `<button data-cat="${c.id}" class="${i === 0 ? 'on' : ''}">${esc(c.name)}</button>`).join('');
  $('#menu').innerHTML = cats.length ? cats.map((c) => `
    <section class="cat" id="cat-${c.id}">
      <h2>${esc(c.name)}</h2>
      ${c.items.map(itemCard).join('')}
    </section>`).join('') : `<div class="empty">${heroIcon('search', 'muted')}No dishes match your search.</div>`;
}

function itemCard(it) {
  const qty = state.cart.get(it.id) || 0;
  const control = it.sold_out
    ? '<span class="pill bad">Sold out</span>'
    : qty
      ? `<div class="qty" aria-label="Quantity of ${esc(it.name)}"><button data-dec="${it.id}" aria-label="Remove one">−</button><span>${qty}</span><button data-inc="${it.id}" aria-label="Add one">+</button></div>`
      : `<button class="add-btn" data-inc="${it.id}">ADD</button>`;
  return `
    <article class="item card ${it.sold_out ? 'sold' : ''}">
      <div class="body">
        <h3><span class="veg-mark ${it.veg ? '' : 'non'}" title="${it.veg ? 'Vegetarian' : 'Non-vegetarian'}"></span>${esc(it.name)}</h3>
        ${it.description ? `<p class="desc">${esc(it.description)}</p>` : ''}
        <div class="meta">
          <span class="price num">${money(it.price)}</span>
          ${it.rating ? `<span class="pill">★ ${it.rating.avg} <span class="muted">(${it.rating.count})</span></span>` : ''}
          ${it.low_stock !== null ? `<span class="pill warn">Only ${it.low_stock} left</span>` : ''}
        </div>
      </div>
      <div class="side">
        ${it.image_url ? `<img src="${esc(it.image_url)}" alt="" loading="lazy">` : ''}
        ${control}
      </div>
    </article>`;
}

$('#menu').addEventListener('click', (e) => {
  const inc = e.target.closest('[data-inc]');
  const dec = e.target.closest('[data-dec]');
  if (inc) changeQty(Number(inc.dataset.inc), 1);
  if (dec) changeQty(Number(dec.dataset.dec), -1);
});

$('#chips').addEventListener('click', (e) => {
  const b = e.target.closest('[data-cat]');
  if (!b) return;
  $$('#chips button').forEach((x) => x.classList.toggle('on', x === b));
  $(`#cat-${b.dataset.cat}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
});

$('#q').addEventListener('input', (e) => { state.filter.q = e.target.value; renderMenu(); });
$('#veg-only').addEventListener('change', (e) => { state.filter.veg = e.target.checked; renderMenu(); });

// ---------- cart ----------
function saveCart() { localStorage.setItem(store.cartKey, JSON.stringify([...state.cart])); }

function changeQty(id, delta) {
  const it = state.items.get(id);
  if (!it || it.sold_out) return;
  const next = (state.cart.get(id) || 0) + delta;
  if (it.low_stock !== null && next > it.low_stock) return toast(`Only ${it.low_stock} left.`);
  if (next > 20) return toast('That’s a lot! Call a waiter for large orders.');
  if (next <= 0) state.cart.delete(id); else state.cart.set(id, next);
  saveCart();
  renderMenu();
  renderCartBar();
  if ($('#cart-modal')) renderCartModal();
}

function cartTotals() {
  let count = 0; let total = 0;
  for (const [id, qty] of state.cart) {
    const it = state.items.get(id);
    if (!it) continue;
    count += qty; total += it.price * qty;
  }
  return { count, total };
}

function renderCartBar() {
  const { count, total } = cartTotals();
  $('#cart-bar').hidden = !count || state.view !== 'menu';
  $('#cart-count').textContent = `${count} item${count === 1 ? '' : 's'} · View cart`;
  $('#cart-total').textContent = money(total);
}

$('#open-cart').addEventListener('click', () => {
  modal('cart-modal', '');
  renderCartModal();
});

let cartNote = '';
function renderCartModal() {
  const m = $('#cart-modal .modal');
  if (!m) return;
  const { count, total } = cartTotals();
  if (!count) { closeModal('cart-modal'); return; }
  const lines = [...state.cart].map(([id, qty]) => ({ it: state.items.get(id), qty })).filter((l) => l.it);
  m.innerHTML = `
    <div class="spread"><h2>Your order</h2><button class="btn ghost small" data-close>Close</button></div>
    <p class="muted small">Table ${esc(state.table.label)}</p>
    <div>
      ${lines.map(({ it, qty }) => `
        <div class="cart-line">
          ${it.image_url ? `<img class="cart-thumb" src="${esc(it.image_url)}" alt="">` : `<span class="veg-mark ${it.veg ? '' : 'non'}"></span>`}
          <span class="name">${esc(it.name)}<br><span class="muted small num">${money(it.price)}</span></span>
          <div class="qty"><button data-dec="${it.id}" aria-label="Remove one">−</button><span>${qty}</span><button data-inc="${it.id}" aria-label="Add one">+</button></div>
          <b class="num" style="min-width:64px;text-align:right">${money(it.price * qty)}</b>
        </div>`).join('')}
    </div>
    <label class="field" style="margin-top:14px">
      <span>Cooking instructions (optional)</span>
      <textarea class="input" id="order-note" maxlength="300" placeholder="Less spicy, no onion…">${esc(cartNote)}</textarea>
    </label>
    <div class="totals">
      <div class="spread grand"><span>Item total</span><span class="num">${money(total)}</span></div>
      <p class="muted small">Taxes are added on the final bill.</p>
    </div>
    <button class="btn primary lg block" id="place-order">Confirm &amp; send order · ${money(total)}</button>`;
  m.querySelector('#order-note').addEventListener('input', (e) => { cartNote = e.target.value; });
  m.querySelector('#place-order').addEventListener('click', placeOrder);
  m.onclick = (e) => {
    const inc = e.target.closest('[data-inc]');
    const dec = e.target.closest('[data-dec]');
    if (inc) changeQty(Number(inc.dataset.inc), 1);
    if (dec) changeQty(Number(dec.dataset.dec), -1);
  };
}

async function placeOrder(e) {
  const btn = e.currentTarget;
  btn.disabled = true;
  btn.textContent = 'Sending to kitchen…';
  try {
    const items = [...state.cart].map(([id, qty]) => ({ id, qty }));
    const order = await api(`${base}/orders`, { method: 'POST', body: { items, note: cartNote } });
    state.cart.clear(); saveCart(); cartNote = '';
    closeModal('cart-modal');
    renderMenu(); renderCartBar();
    toast(`Order #${order.id} sent to the kitchen!`, 'ok');
    await refreshSession();
    go('orders');
  } catch (err) {
    toast(err.message, 'bad');
    btn.disabled = false;
    btn.textContent = 'Try again';
    if (err.status === 409) {
      try { setMenu(await api(`${base}/menu`)); renderMenu(); renderCartBar(); renderCartModal(); } catch { /* ignore */ }
    }
  }
}

// ---------- orders / live tracking ----------
const STEPS = ['placed', 'accepted', 'preparing', 'ready', 'served'];
const STEP_LABEL = ['Sent', 'Accepted', 'Cooking', 'Ready', 'Served'];

function eta(order) {
  const prep = Math.max(5, ...order.items.map((i) => state.items.get(i.item_id)?.prep_minutes || 10));
  return Math.max(1, prep - minutesSince(order.created_at));
}

function renderOrders() {
  const active = state.orders.filter((o) => !['served', 'cancelled'].includes(o.status)).length;
  const badge = $('#orders-badge');
  badge.hidden = !active;
  badge.textContent = active;

  const el = $('#orders');
  if (!state.orders.length) {
    el.innerHTML = `<div class="empty">${heroIcon('chef')}No orders yet.<br><button class="btn primary" style="margin-top:14px" data-go="menu">Browse the menu</button></div>`;
    return;
  }
  const sid = state.session?.id;
  const canReview = sid && state.orders.some((o) => o.status === 'served') && !localStorage.getItem(store.reviewedKey(sid));
  el.innerHTML = (canReview ? `
    <div class="card order spread">
      <div><b>Enjoying your meal?</b><p class="muted small">Tell us how the food was.</p></div>
      <button class="btn primary small" id="rate-now">Rate</button>
    </div>` : '') + state.orders.map((o) => {
    const idx = STEPS.indexOf(o.status);
    const cancelled = o.status === 'cancelled';
    return `
      <article class="card order">
        <div class="spread">
          <h3>Order #${o.id}</h3>
          <span class="pill ${cancelled ? 'bad' : o.status === 'served' ? 'ok' : o.status === 'ready' ? 'ok' : 'brand'}">${STATUS_LABEL[o.status]}</span>
        </div>
        <p class="muted small">${ago(o.created_at)} · ${money(o.total)}</p>
        ${cancelled ? '' : `
        <div class="steps" role="img" aria-label="Status: ${STATUS_LABEL[o.status]}">
          ${STEPS.map((s, i) => `<div class="step ${i < idx || o.status === 'served' ? 'done' : i === idx ? 'now' : ''}"><i>${i < idx || o.status === 'served' ? icon('check') : ''}</i>${STEP_LABEL[i]}</div>`).join('')}
        </div>
        ${['placed', 'accepted', 'preparing'].includes(o.status) ? `<div class="eta">${icon('clock')} Usually ready in about ${eta(o)} min</div>` : ''}
        ${o.status === 'ready' ? `<div class="eta">${icon('bell')} Your food is ready and on its way!</div>` : ''}`}
        <ul>${o.items.map((i) => `<li class="spread"><span>${i.qty} × ${esc(i.name)}</span><span class="num muted">${money(i.price * i.qty)}</span></li>`).join('')}</ul>
        ${o.note ? `<p class="muted small" style="margin-top:8px">${icon('note')} ${esc(o.note)}</p>` : ''}
      </article>`;
  }).join('');
  $('#rate-now')?.addEventListener('click', () => showReview(state.session));
}

// Keep the "ready in N min" text fresh.
setInterval(() => { if (state.view === 'orders') renderOrders(); }, 30_000);

// ---------- service requests ----------
function renderRequestButtons() {
  const open = new Set(state.requests.map((r) => r.type));
  $$('[data-req]').forEach((b) => {
    const on = open.has(b.dataset.req);
    b.classList.toggle('on', on);
    b.querySelector('b').textContent = on ? 'On the way' : b.dataset.req === 'waiter' ? 'Call waiter' : 'Water';
  });
}

$$('[data-req]').forEach((b) => b.addEventListener('click', async () => {
  if (b.classList.contains('on')) return toast('Already asked — someone is on the way.');
  b.disabled = true;
  try {
    const r = await api(`${base}/requests`, { method: 'POST', body: { type: b.dataset.req } });
    state.requests = [...state.requests.filter((x) => x.id !== r.id), r];
    renderRequestButtons();
    toast(b.dataset.req === 'water' ? 'Water is on the way' : 'A waiter is on the way', 'ok');
  } catch (e) {
    toast(e.message, 'bad');
  } finally {
    b.disabled = false;
  }
}));

// ---------- wifi ----------
$('#wifi-btn').addEventListener('click', async () => {
  try {
    const w = await api(`${base}/wifi`);
    modal('wifi-modal', `
      <div class="spread"><h2 class="row">${icon('wifi')} Free Wi-Fi</h2><button class="btn ghost small" data-close>Close</button></div>
      <div class="stack" style="margin-top:14px">
        <div><p class="muted small">Network</p><p style="font-weight:800;font-size:1.1rem">${esc(w.ssid)}</p></div>
        <div><p class="muted small">Password</p><div class="wifi-pass" id="wifi-pass">${esc(w.password || '(no password)')}</div></div>
        ${w.password ? '<button class="btn primary lg block" id="copy-pass">Copy password</button>' : ''}
      </div>`);
    $('#copy-pass')?.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(w.password); toast('Password copied', 'ok'); } catch {
        const r = document.createRange(); r.selectNodeContents($('#wifi-pass'));
        getSelection().removeAllRanges(); getSelection().addRange(r);
        toast('Long-press to copy');
      }
    });
  } catch (e) { toast(e.message, 'bad'); }
});

// ---------- bill & payment ----------
async function renderBill() {
  const el = $('#bill');
  let d;
  try { d = await api(`${base}/bill`); } catch (e) { el.innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }
  state.bill = d;
  const s = d.session;
  if (!s || !s.bill.items.length) {
    el.innerHTML = `<div class="empty">${heroIcon('receipt')}Your bill will appear here once you order.<br><button class="btn primary" style="margin-top:14px" data-go="menu">Order now</button></div>`;
    return;
  }
  const b = s.bill;
  const r = state.restaurant;
  el.innerHTML = `
    <div class="card bill-card">
      <div class="spread"><b>${esc(r.name)}</b><span class="muted small">Table ${esc(state.table.label)} · Bill #${s.id}</span></div>
      <div style="margin:12px 0;border-top:1px dashed var(--line)"></div>
      ${b.items.map((i) => `<div class="bill-line"><span>${i.qty} × ${esc(i.name)}</span><span class="num">${money(i.amount)}</span></div>`).join('')}
      <div style="margin:10px 0;border-top:1px dashed var(--line)"></div>
      <div class="bill-line muted"><span>Subtotal</span><span class="num">${money(b.subtotal)}</span></div>
      ${b.tax ? `<div class="bill-line muted"><span>Tax (${b.tax_percent}%)</span><span class="num">${money(b.tax)}</span></div>` : ''}
      ${b.service_charge ? `<div class="bill-line muted"><span>Service charge (${b.service_percent}%)</span><span class="num">${money(b.service_charge)}</span></div>` : ''}
      <div class="bill-line" style="font-size:1.2rem;font-weight:800;margin-top:6px"><span>Total</span><span class="num">${money(b.total)}</span></div>
      ${b.pending_orders ? `<p class="muted small" style="margin-top:6px">${b.pending_orders} order(s) still being served.</p>` : ''}
    </div>
    ${paymentSection(s, d.upi_link)}`;
  bindPayment(s);
}

function paymentSection(s, upiLink) {
  const r = state.restaurant;
  if (s.payment_status === 'unpaid') {
    return `
      <h3 style="margin-top:20px">How would you like to pay?</h3>
      <div class="pay-options">
        <button class="pay-opt" data-pay="online" ${r.has_upi ? '' : 'disabled'}>
          ${icon('phone')}<span><b>Pay online (UPI)</b><span class="muted small">${r.has_upi ? 'GPay, PhonePe, Paytm or any UPI app' : 'Not available at this restaurant'}</span></span>
        </button>
        <button class="pay-opt" data-pay="cash">${icon('cash')}<span><b>Cash at the table</b><span class="muted small">A waiter will bring the bill</span></span></button>
        <button class="pay-opt" data-pay="counter">${icon('store')}<span><b>Pay at the counter</b><span class="muted small">Card, cash or UPI on your way out</span></span></button>
      </div>`;
  }
  if (s.payment_method === 'online' && s.payment_status === 'requested') {
    return `
      <div class="status-box warn">
        <p>Pay <b>${money(s.bill.total)}</b> with any UPI app, then tap “I’ve paid”.</p>
      </div>
      <div class="stack" style="margin-top:12px">
        ${upiLink ? `<a class="btn primary lg block" href="${esc(upiLink)}">Open UPI app · ${money(s.bill.total)}</a>` : ''}
        <label class="field"><span>UPI reference / UTR (optional)</span><input class="input" id="pay-ref" inputmode="numeric" maxlength="40" placeholder="12-digit reference"></label>
        <button class="btn ok lg block" id="paid-btn">I’ve paid</button>
        <button class="btn ghost block" id="change-method">Pay another way</button>
      </div>`;
  }
  const msg = {
    'online:verifying': ['hourglass', 'Payment received — the restaurant is confirming it. This usually takes a minute.'],
    'cash:requested': ['cash', 'A waiter is bringing your bill. Please keep cash ready.'],
    'counter:requested': ['store', `Please pay at the counter. Mention Table ${state.table.label}, bill #${s.id}.`],
  }[`${s.payment_method}:${s.payment_status}`] || ['hourglass', 'Waiting for the restaurant to confirm your payment.'];
  return `<div class="status-box warn">${icon(msg[0])}<span>${esc(msg[1])}</span></div>
    ${s.payment_status === 'requested' ? '<button class="btn ghost block" id="change-method" style="margin-top:8px">Pay another way</button>' : ''}`;
}

function bindPayment(s) {
  $$('[data-pay]').forEach((b) => b.addEventListener('click', () => pay(b.dataset.pay)));
  $('#paid-btn')?.addEventListener('click', () => pay('online', $('#pay-ref').value.trim() || 'UPI'));
  $('#change-method')?.addEventListener('click', () => {
    // Show the method picker again without changing server state until a new method is picked.
    $('#bill').querySelector('.status-box')?.remove();
    $('#bill').insertAdjacentHTML('beforeend', paymentSection({ ...s, payment_status: 'unpaid' }));
    $('#change-method')?.remove();
    $('#paid-btn')?.closest('.stack')?.remove();
    $$('[data-pay]').forEach((b) => b.addEventListener('click', () => pay(b.dataset.pay)));
  });
}

async function pay(method, ref) {
  try {
    await api(`${base}/pay`, { method: 'POST', body: { method, ref } });
    if (method !== 'online') toast(method === 'cash' ? 'A waiter is on the way with your bill' : 'Please head to the counter', 'ok');
    await renderBill();
  } catch (e) { toast(e.message, 'bad'); }
}

// ---------- reviews ----------
async function maybeAskForReview() {
  if (state.session) return;
  const sid = localStorage.getItem(store.visitKey);
  if (!sid || localStorage.getItem(store.reviewedKey(sid))) return;
  try {
    const v = await api(`${base}/visit/${sid}`);
    if (v.reviewed) { localStorage.setItem(store.reviewedKey(sid), '1'); return; }
    if (v.session.payment_status === 'paid' && v.session.bill.items.length) showReview(v.session);
  } catch { /* old visit, ignore */ }
}

function starInput(name, value = 0) {
  return `<div class="stars" data-stars="${esc(name)}" data-value="${value}" role="radiogroup" aria-label="Rating">
    ${[1, 2, 3, 4, 5].map((n) => `<button type="button" data-n="${n}" class="${n <= value ? 'on' : ''}" aria-label="${n} star${n > 1 ? 's' : ''}">★</button>`).join('')}
  </div>`;
}

function showReview(session) {
  const el = $('#review');
  const sid = session.id;
  if (localStorage.getItem(store.reviewedKey(sid))) return;
  const items = session.bill.items.filter((i) => i.item_id);
  const paid = session.payment_status === 'paid';
  el.innerHTML = `
    <div class="hero">
      ${paid ? heroIcon('check-circle', 'ok') : heroIcon('utensils')}
      <h2>${paid ? 'Payment received. Thank you!' : 'How was your meal?'}</h2>
      <p class="muted">${paid ? 'How was your meal today?' : 'Your feedback goes straight to the chef.'}</p>
    </div>
    <div class="card" style="padding:18px">
      <div style="text-align:center">${starInput('overall')}</div>
      ${items.length ? `<h3 style="margin:18px 0 4px;font-size:1rem">Rate the dishes</h3>
        ${items.map((i) => `<div class="review-item"><span>${esc(i.name)}</span>${starInput(`item-${i.item_id}`).replace('class="stars"', 'class="stars sm"')}</div>`).join('')}` : ''}
      <label class="field" style="margin-top:16px"><span>Anything to tell us? (optional)</span>
        <textarea class="input" id="review-text" maxlength="1000" placeholder="What did you love? What could be better?"></textarea></label>
      <button class="btn primary lg block" id="send-review" style="margin-top:14px">Send review</button>
      <button class="btn ghost block" data-go="menu" style="margin-top:6px">Skip</button>
    </div>`;
  el.onclick = (e) => {
    const star = e.target.closest('[data-n]');
    if (!star) return;
    const group = star.parentElement;
    group.dataset.value = star.dataset.n;
    [...group.children].forEach((b) => b.classList.toggle('on', Number(b.dataset.n) <= Number(star.dataset.n)));
  };
  $('#send-review').addEventListener('click', async (e) => {
    const rating = Number($('[data-stars="overall"]').dataset.value);
    if (!rating) return toast('Tap the stars to rate your meal.');
    const itemRatings = items.map((i) => ({ item_id: i.item_id, rating: Number($(`[data-stars="item-${i.item_id}"]`).dataset.value) }))
      .filter((x) => x.rating);
    e.currentTarget.disabled = true;
    try {
      await api(`${base}/reviews`, { method: 'POST', body: { session_id: sid, rating, comment: $('#review-text').value, items: itemRatings } });
      localStorage.setItem(store.reviewedKey(sid), '1');
      el.innerHTML = `<div class="hero">${heroIcon('heart')}<h2>Thanks for the feedback!</h2>
        <p class="muted">We hope to see you again soon.</p>
        <button class="btn primary" data-go="menu" style="margin-top:16px">Back to menu</button></div>`;
      renderOrders();
    } catch (err) {
      if (err.status === 409) localStorage.setItem(store.reviewedKey(sid), '1');
      toast(err.message, 'bad');
      e.currentTarget.disabled = false;
    }
  });
  go('review');
}

// ---------- modal helper ----------
function modal(id, html) {
  closeModal(id);
  const wrap = document.createElement('div');
  wrap.className = 'modal-backdrop';
  wrap.id = id;
  wrap.innerHTML = `<div class="modal" role="dialog" aria-modal="true">${html}</div>`;
  wrap.addEventListener('click', (e) => { if (e.target === wrap || e.target.closest('[data-close]')) closeModal(id); });
  document.body.append(wrap);
  return wrap;
}
function closeModal(id) { $(`#${id}`)?.remove(); }
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $$('.modal-backdrop').forEach((m) => m.remove()); });

boot();
