import { $, $$, esc, money, setCurrency, api, toast, chime, unlockAudio, ago, clock, staffSession, STATUS_LABEL, REQUEST_LABEL, icon, heroIcon } from './common.js';

const auth = staffSession('admin');
const call = (path, opts = {}) => api(path, { ...opts, token: auth.get() }).catch((e) => {
  if (e.status === 401) { auth.clear(); showLogin(); }
  throw e;
});

let tab = 'live';
let socket;
let settings = {};
let menuData = { categories: [], items: [] };

// ---------- auth ----------
function showLogin() {
  socket?.disconnect();
  $('#shell').hidden = true;
  $('#login').hidden = false;
  $('#password').focus();
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  unlockAudio();
  try {
    const r = await api('/auth/login', { method: 'POST', body: { role: 'admin', secret: $('#password').value } });
    auth.set(r.token);
    $('#password').value = '';
    start();
  } catch (err) { toast(err.message, 'bad'); }
});
$('#logout').addEventListener('click', () => { auth.clear(); showLogin(); });

async function start() {
  if (!auth.get()) return showLogin();
  try {
    settings = await call('/admin/settings');
  } catch { return; }
  setCurrency(settings.currency);
  $('#side-name').textContent = settings.restaurant_name;
  $('#login').hidden = true;
  $('#shell').hidden = false;
  connect();
  show(location.hash.slice(1) || 'live');
}

function connect() {
  socket?.disconnect();
  // eslint-disable-next-line no-undef
  socket = io({ auth: { staffToken: auth.get() } });
  const liveRefresh = debounce(() => {
    if (tab === 'live') renderLive();
    else if (tab === 'orders') renderOrders();
    else $('#live-dot').hidden = false;
  }, 250);
  socket.on('order:new', (o) => { chime(); toast(`New order · Table ${o.table_label}`); liveRefresh(); });
  socket.on('order:update', (o) => {
    if (o.status === 'ready') { chime(); toast(`Order #${o.id} is ready · serve to Table ${o.table_label}`, 'ok'); }
    liveRefresh();
  });
  socket.on('order:deleted', liveRefresh);
  socket.on('request:new', (r) => { chime(); toast(`Table ${r.table_label}: ${REQUEST_LABEL[r.type] || r.type}`); liveRefresh(); });
  socket.on('request:update', liveRefresh);
  socket.on('session:update', (s) => {
    if (s.payment_status === 'verifying' || s.payment_status === 'requested') chime();
    liveRefresh();
    if (tab === 'tables') renderTables();
  });
  socket.on('menu:update', debounce(() => { if (tab === 'menu' && !document.activeElement?.closest('#tab-menu')) renderMenu(); }, 300));
}

function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }

// ---------- navigation ----------
const renderers = { live: renderLive, orders: renderOrders, menu: renderMenu, tables: renderTables, bills: renderBills, reviews: renderReviews, settings: renderSettings };
function show(name) {
  if (!renderers[name]) name = 'live';
  tab = name;
  history.replaceState(null, '', `#${name}`);
  $$('#nav button').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
  $$('.tab').forEach((s) => { s.hidden = s.id !== `tab-${name}`; });
  if (name === 'live') $('#live-dot').hidden = true;
  renderers[name]();
}
window.addEventListener('hashchange', () => { if (!$('#shell').hidden && location.hash.slice(1) !== tab) show(location.hash.slice(1)); });
$('#nav').addEventListener('click', (e) => { const b = e.target.closest('[data-tab]'); if (b) show(b.dataset.tab); });

// ---------- LIVE ----------
const PAY_LABEL = { unpaid: 'Unpaid', requested: 'Bill requested', verifying: 'Paid online · verify', paid: 'Paid' };
const PAY_KIND = { unpaid: '', requested: 'warn', verifying: 'warn', paid: 'ok' };
const METHOD_LABEL = { online: 'UPI', cash: 'Cash', counter: 'Counter' };

async function renderLive() {
  const el = $('#tab-live');
  let ov; let sessions; let board;
  try {
    [ov, sessions, board] = await Promise.all([call('/admin/overview'), call('/admin/sessions'), call('/staff/board')]);
  } catch (e) { el.innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }

  const toVerify = sessions.filter((s) => ['requested', 'verifying'].includes(s.payment_status));
  const maxTop = Math.max(1, ...ov.top_items.map((t) => t.qty));
  el.innerHTML = `
    <header><h1>Live</h1><span class="muted small">Updated ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span></header>
    <div class="tiles">
      ${tile('Revenue today', money(ov.revenue_today), 'paid bills')}
      ${tile('Orders today', ov.orders_today, `${ov.active_orders} in progress`)}
      ${tile('Tables occupied', `${ov.occupied_tables}/${ov.total_tables}`, 'open bills')}
      ${tile('Payments to confirm', ov.pending_payments, 'bill requested', ov.pending_payments > 0)}
      ${tile('Calls from tables', ov.open_requests, 'waiting', ov.open_requests > 0)}
      ${tile('Avg rating', ov.avg_rating ? `★ ${ov.avg_rating}` : '—', `${ov.review_count} reviews`)}
    </div>
    <div class="grid2">
      <div>
        ${readyPanel(board.orders.filter((o) => o.status === 'ready'))}
        ${board.requests.length ? `
        <div class="card panel"><h2>${icon('bell')} Calls from tables</h2>
          ${board.requests.map((r) => `
            <div class="list-row"><span class="tbl-chip">${esc(r.table_label)}</span>
              <span class="grow"><b>${esc(REQUEST_LABEL[r.type] || r.type)}</b>${r.note ? ` · ${esc(METHOD_LABEL[r.note] || r.note)}` : ''} <span class="muted small">${ago(r.created_at)}</span></span>
              <button class="btn small" data-resolve="${r.id}">Done</button></div>`).join('')}
        </div>` : ''}
        ${toVerify.length ? `
        <div class="card panel"><h2>${icon('wallet')} Payments to confirm</h2>
          ${toVerify.map((s) => `
            <div class="list-row"><span class="tbl-chip">${esc(s.table_label)}</span>
              <span class="grow"><b class="num">${money(s.bill.total)}</b> · ${esc(METHOD_LABEL[s.payment_method] || '')}
                <span class="pill ${PAY_KIND[s.payment_status]}">${PAY_LABEL[s.payment_status]}</span>
                ${s.payment_ref && s.payment_ref !== 'UPI' ? `<span class="muted small">Ref ${esc(s.payment_ref)}</span>` : ''}</span>
              <button class="btn ok small" data-paid="${s.id}" data-method="${esc(s.payment_method || 'cash')}">Mark paid</button></div>`).join('')}
        </div>` : ''}
        <div class="card panel"><h2>${icon('chef')} Orders in progress</h2>
          ${board.orders.some((o) => o.status !== 'ready') ? board.orders.filter((o) => o.status !== 'ready').map((o) => `
            <div class="list-row"><span class="tbl-chip">${esc(o.table_label)}</span>
              <span class="grow"><b>#${o.id}</b> · ${o.items.map((i) => `${i.qty}× ${esc(i.name)}`).join(', ')}
                <br><span class="muted small">${clock(o.created_at)} · ${ago(o.created_at)}${o.note ? ` · ${icon('note')} ${esc(o.note)}` : ''}</span></span>
              <span class="pill ${o.status === 'ready' ? 'ok' : 'brand'}">${STATUS_LABEL[o.status]}</span>
              ${nextBtn(o)}<button class="btn small danger" data-cancel="${o.id}">Cancel</button></div>`).join('') : '<p class="muted">No orders in progress.</p>'}
        </div>
        <div class="card panel"><h2>${icon('table')} Open tables</h2>
          ${sessions.length ? sessions.map((s) => `
            <div class="list-row"><span class="tbl-chip">${esc(s.table_label)}</span>
              <span class="grow">Bill #${s.id} · <b class="num">${money(s.bill.total)}</b> · <span class="muted small">since ${clock(s.opened_at)}</span>
                <span class="pill ${PAY_KIND[s.payment_status]}">${PAY_LABEL[s.payment_status]}</span></span>
              <select class="input" style="width:auto;min-height:32px;padding:2px 8px" data-method-for="${s.id}" aria-label="Payment method">
                ${['cash', 'online', 'counter'].map((m) => `<option value="${m}" ${m === (s.payment_method || 'cash') ? 'selected' : ''}>${METHOD_LABEL[m]}</option>`).join('')}
              </select>
              <button class="btn small" data-paid="${s.id}">Settle &amp; close</button></div>`).join('') : '<p class="muted">No tables are seated right now.</p>'}
        </div>
      </div>
      <div>
        <div class="card panel"><h2>${icon('flame')} Top dishes today</h2>
          ${ov.top_items.length ? `<div class="bars">${ov.top_items.map((t) => `
            <div class="bar"><span>${esc(t.name)}</span><span class="track"><span class="fill" style="width:${(t.qty / maxTop) * 100}%"></span></span><b class="num">${t.qty}</b></div>`).join('')}</div>`
            : '<p class="muted">No orders yet today.</p>'}
        </div>
        <div class="card panel"><h2>${icon('package')} Low stock</h2>
          ${ov.low_stock.length ? ov.low_stock.map((i) => `
            <div class="list-row"><span class="grow">${esc(i.name)}</span>
              <span class="pill ${i.stock === 0 ? 'bad' : 'warn'}">${i.stock === 0 ? 'Sold out' : `${i.stock} left`}</span>
              <button class="btn small" data-restock="${i.id}">+10</button></div>`).join('')
            : '<p class="muted">Everything is well stocked.</p>'}
        </div>
      </div>
    </div>`;
}

function readyPanel(ready) {
  if (!ready.length) return '';
  return `
    <div class="card panel ready-panel"><h2>${icon('bell')} Ready to serve <span class="pill ok">${ready.length}</span></h2>
      ${ready.map((o) => `
        <div class="list-row">
          <div class="serve-chip"><small>Serve to</small>Table ${esc(o.table_label)}</div>
          <span class="grow"><b>#${o.id}</b> · ${o.items.map((i) => `${i.qty}× ${esc(i.name)}`).join(', ')}
            <br><span class="muted small">ready ${ago(o.updated_at)}</span></span>
          <button class="btn ok small" data-order="${o.id}" data-status="served">${icon('check')} Served</button>
        </div>`).join('')}
    </div>`;
}

function tile(label, value, sub, hot = false) {
  return `<div class="card tile ${hot ? 'hot' : ''}"><div class="label">${esc(label)}</div><div class="value">${esc(value)}</div><div class="sub">${esc(sub)}</div></div>`;
}
const NEXT = { placed: ['accepted', 'Accept'], accepted: ['preparing', 'Start'], preparing: ['ready', 'Ready'], ready: ['served', 'Served'] };
function nextBtn(o) { const n = NEXT[o.status]; return n ? `<button class="btn small" data-order="${o.id}" data-status="${n[0]}">${n[1]}</button>` : ''; }

$('#tab-live').addEventListener('click', async (e) => {
  const t = e.target;
  try {
    if (t.closest('[data-resolve]')) {
      await call(`/staff/requests/${t.closest('[data-resolve]').dataset.resolve}`, { method: 'PATCH' });
    } else if (t.closest('[data-paid]')) {
      const b = t.closest('[data-paid]');
      const sel = $(`[data-method-for="${b.dataset.paid}"]`);
      const method = b.dataset.method || sel?.value || 'cash';
      if (!b.dataset.armed) {
        b.dataset.armed = '1';
        const old = b.textContent;
        b.textContent = 'Confirm?';
        setTimeout(() => { if (b.isConnected) { delete b.dataset.armed; b.textContent = old; } }, 3000);
        return;
      }
      const s = await call(`/admin/sessions/${b.dataset.paid}/paid`, { method: 'POST', body: { method } });
      toast(`Table ${s.table_label} settled · ${money(s.bill.total)}`, 'ok');
    } else if (t.closest('[data-cancel]')) {
      const b = t.closest('[data-cancel]');
      if (!armed(b, 'Cancel order?')) return;
      await call(`/admin/orders/${b.dataset.cancel}/cancel`, { method: 'POST' });
      toast(`Order #${b.dataset.cancel} cancelled`);
    } else if (t.closest('[data-order]')) {
      const b = t.closest('[data-order]');
      await call(`/staff/orders/${b.dataset.order}`, { method: 'PATCH', body: { status: b.dataset.status } });
    } else if (t.closest('[data-restock]')) {
      const id = Number(t.closest('[data-restock]').dataset.restock);
      const item = (await call('/admin/menu')).items.find((i) => i.id === id);
      await call(`/admin/items/${id}`, { method: 'PATCH', body: { stock: (item?.stock || 0) + 10 } });
    } else return;
    renderLive();
  } catch (err) { toast(err.message, 'bad'); }
});

// ---------- MENU ----------
const rupees = (p) => (p / 100).toString();
const toPaise = (v) => Math.round(Number(v) * 100);

async function renderMenu() {
  const el = $('#tab-menu');
  try { menuData = await call('/admin/menu'); } catch (e) { el.innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }
  const { categories, items } = menuData;
  const catName = new Map(categories.map((c) => [c.id, c.name]));
  el.innerHTML = `
    <header><h1>Menu &amp; stock</h1><button class="btn primary" id="add-item">+ Add dish</button></header>
    <div class="card panel">
      <h2>Categories</h2>
      <div class="row" style="flex-wrap:wrap">
        ${categories.map((c) => `<span class="pill" style="font-size:.85em;padding:5px 6px 5px 12px">${esc(c.name)}
          <button class="btn ghost small" style="min-height:22px;padding:0 6px" data-edit-cat="${c.id}" aria-label="Rename ${esc(c.name)}">${icon('edit')}</button>
          <button class="btn ghost small" style="min-height:22px;padding:0 6px" data-del-cat="${c.id}" aria-label="Delete ${esc(c.name)}">${icon('x')}</button></span>`).join('')}
        <form id="cat-form" class="row"><input class="input" name="name" placeholder="New category" style="width:180px;min-height:34px" required><button class="btn small">Add</button></form>
      </div>
    </div>
    <div class="card panel table-wrap">
      <p class="muted small" style="margin-bottom:8px">Stock: leave empty for unlimited. Items with stock go “Sold out” on customer phones at 0, and come back when you add stock.</p>
      <table class="data">
        <thead><tr><th>Dish</th><th>Category</th><th>Price (${esc(settings.currency)})</th><th>Stock</th><th>On menu</th><th></th></tr></thead>
        <tbody>
          ${items.map((i) => `
          <tr class="${i.available ? '' : 'off'}" data-row="${i.id}">
            <td><div class="row">${i.image_url ? `<img class="thumb" src="${esc(i.image_url)}" alt="">` : `<span class="thumb">${icon('image')}</span>`}<span class="veg-mark ${i.veg ? '' : 'non'}"></span><div><b>${esc(i.name)}</b><br><span class="muted small">${esc(i.description).slice(0, 60)}</span></div></div></td>
            <td>${esc(catName.get(i.category_id) || '—')}</td>
            <td class="num">${money(i.price)}</td>
            <td><div class="row" style="gap:4px">
              <input class="input stock-input num" type="number" min="0" step="1" value="${i.stock ?? ''}" placeholder="∞" data-stock="${i.id}" aria-label="Stock for ${esc(i.name)}">
              ${i.stock === 0 ? '<span class="pill bad">Sold out</span>' : i.stock !== null && i.stock <= 5 ? '<span class="pill warn">Low</span>' : ''}
            </div></td>
            <td><label class="switch"><input type="checkbox" data-avail="${i.id}" ${i.available ? 'checked' : ''} aria-label="${esc(i.name)} on menu"><span></span></label></td>
            <td style="white-space:nowrap"><button class="btn small" data-edit="${i.id}">Edit</button> <button class="btn small danger" data-del="${i.id}">Delete</button></td>
          </tr>`).join('')}
        </tbody>
      </table>
      ${items.length ? '' : '<div class="empty">No dishes yet. Add your first one.</div>'}
    </div>`;

  $('#add-item').onclick = () => itemForm();
  $('#cat-form').onsubmit = async (e) => {
    e.preventDefault();
    try { await call('/admin/categories', { method: 'POST', body: { name: e.target.name.value } }); renderMenu(); } catch (err) { toast(err.message, 'bad'); }
  };
}

$('#tab-menu').addEventListener('change', async (e) => {
  const t = e.target;
  try {
    if (t.dataset.stock) {
      await call(`/admin/items/${t.dataset.stock}`, { method: 'PATCH', body: { stock: t.value === '' ? null : Number(t.value) } });
      toast('Stock updated', 'ok');
      renderMenu();
    } else if (t.dataset.avail) {
      await call(`/admin/items/${t.dataset.avail}`, { method: 'PATCH', body: { available: t.checked } });
      t.closest('tr').classList.toggle('off', !t.checked);
    }
  } catch (err) { toast(err.message, 'bad'); renderMenu(); }
});

$('#tab-menu').addEventListener('click', async (e) => {
  const t = e.target;
  try {
    if (t.closest('[data-edit]')) itemForm(menuData.items.find((i) => i.id === Number(t.closest('[data-edit]').dataset.edit)));
    else if (t.closest('[data-del]')) {
      const b = t.closest('[data-del]');
      if (!b.dataset.armed) { b.dataset.armed = '1'; b.textContent = 'Confirm'; return; }
      await call(`/admin/items/${b.dataset.del}`, { method: 'DELETE' });
      toast('Dish deleted'); renderMenu();
    } else if (t.closest('[data-del-cat]')) {
      await call(`/admin/categories/${t.closest('[data-del-cat]').dataset.delCat}`, { method: 'DELETE' });
      renderMenu();
    } else if (t.closest('[data-edit-cat]')) {
      const id = Number(t.closest('[data-edit-cat]').dataset.editCat);
      const c = menuData.categories.find((x) => x.id === id);
      const m = modal(`
        <h2>Rename category</h2>
        <form class="stack" style="margin-top:14px"><input class="input" name="name" value="${esc(c.name)}" required>
        <div class="row" style="justify-content:flex-end"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Save</button></div></form>`);
      m.querySelector('form').onsubmit = async (ev) => {
        ev.preventDefault();
        try { await call(`/admin/categories/${id}`, { method: 'PATCH', body: { name: ev.target.name.value } }); m.remove(); renderMenu(); } catch (err) { toast(err.message, 'bad'); }
      };
    }
  } catch (err) { toast(err.message, 'bad'); }
});

/** Shrink a photo in the browser so uploads are small and phones load the menu fast. */
async function shrinkPhoto(file, max = 1000) {
  if (!/^image\/(jpeg|png|webp)$/.test(file.type) && !file.type.startsWith('image/')) throw new Error('Please choose a photo (JPG, PNG or WebP).');
  let bmp;
  try { bmp = await createImageBitmap(file); } catch { throw new Error('This photo format is not supported. Please use JPG, PNG or WebP.'); }
  const scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bmp.width * scale);
  canvas.height = Math.round(bmp.height * scale);
  canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not read this photo.'))), 'image/jpeg', 0.85));
}

async function uploadPhoto(itemId, blob) {
  const res = await fetch(`/api/admin/items/${itemId}/image`, {
    method: 'POST', headers: { 'Content-Type': blob.type || 'image/jpeg', Authorization: `Bearer ${auth.get()}` }, body: blob,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Photo upload failed.');
  return data;
}

function itemForm(item) {
  const it = item || { name: '', description: '', price: 0, veg: 1, image_url: '', stock: null, available: 1, prep_minutes: 15, category_id: menuData.categories[0]?.id };
  const linkValue = it.image_url && !it.image_url.startsWith('/uploads/') ? it.image_url : '';
  let photo = null; // null = unchanged, Blob = new upload, 'remove' = clear it
  let previewUrl = null;
  const m = modal(`
    <h2>${item ? 'Edit dish' : 'Add a dish'}</h2>
    <form class="stack" style="margin-top:14px">
      <div class="field"><span>Photo</span>
        <div class="photo-field">
          <div class="photo-preview" id="photo-preview">${it.image_url ? `<img src="${esc(it.image_url)}" alt="">` : icon('image')}</div>
          <div class="stack" style="gap:8px">
            <label class="btn small">${icon('image')} ${it.image_url ? 'Change photo' : 'Upload photo'}
              <input type="file" name="photo" accept="image/jpeg,image/png,image/webp" hidden></label>
            <button type="button" class="btn small ghost" id="photo-remove" ${it.image_url ? '' : 'hidden'}>${icon('trash')} Remove photo</button>
          </div>
        </div>
        <details style="margin-top:6px"><summary class="muted small">Or use a photo link</summary>
          <input class="input" name="image_url" style="margin-top:6px" value="${esc(linkValue)}" placeholder="https://…"></details>
      </div>
      <label class="field"><span>Name</span><input class="input" name="name" value="${esc(it.name)}" maxlength="80" required></label>
      <label class="field"><span>Description</span><textarea class="input" name="description" maxlength="300">${esc(it.description)}</textarea></label>
      <div class="form-grid">
        <label class="field"><span>Price (${esc(settings.currency)})</span><input class="input" name="price" type="number" min="0" step="0.01" value="${item ? rupees(it.price) : ''}" required></label>
        <label class="field"><span>Category</span><select class="input" name="category_id">
          ${menuData.categories.map((c) => `<option value="${c.id}" ${c.id === it.category_id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
          <option value="" ${it.category_id ? '' : 'selected'}>— none —</option></select></label>
        <label class="field"><span>Stock (empty = unlimited)</span><input class="input" name="stock" type="number" min="0" step="1" value="${it.stock ?? ''}"></label>
        <label class="field"><span>Prep time (min)</span><input class="input" name="prep_minutes" type="number" min="0" max="240" value="${it.prep_minutes}"></label>
      </div>
      <div class="row">
        <label class="row small"><input type="checkbox" name="veg" ${it.veg ? 'checked' : ''}> Vegetarian</label>
        <label class="row small"><input type="checkbox" name="available" ${it.available ? 'checked' : ''}> Show on menu</label>
      </div>
      <div class="row" style="justify-content:flex-end"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">${item ? 'Save changes' : 'Add dish'}</button></div>
    </form>`);
  const form = m.querySelector('form');
  const preview = m.querySelector('#photo-preview');
  const removeBtn = m.querySelector('#photo-remove');
  const setPreview = (src) => { preview.innerHTML = src ? `<img src="${esc(src)}" alt="">` : icon('image'); removeBtn.hidden = !src; };

  form.photo.onchange = async () => {
    const file = form.photo.files[0];
    if (!file) return;
    try {
      photo = await shrinkPhoto(file);
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      previewUrl = URL.createObjectURL(photo);
      setPreview(previewUrl);
    } catch (err) { toast(err.message, 'bad'); }
    form.photo.value = '';
  };
  removeBtn.onclick = () => { photo = 'remove'; form.image_url.value = ''; setPreview(null); };

  form.onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    const btn = f.querySelector('button.primary');
    const body = {
      name: f.name.value, description: f.description.value, price: toPaise(f.price.value),
      category_id: f.category_id.value || null, stock: f.stock.value === '' ? null : Number(f.stock.value),
      prep_minutes: Number(f.prep_minutes.value), veg: f.veg.checked, available: f.available.checked,
    };
    const link = f.image_url.value.trim();
    if (photo === 'remove') body.image_url = '';
    else if (!(photo instanceof Blob) && link !== linkValue) body.image_url = link;
    btn.disabled = true;
    try {
      const saved = await call(item ? `/admin/items/${item.id}` : '/admin/items', { method: item ? 'PATCH' : 'POST', body });
      if (photo instanceof Blob) {
        btn.textContent = 'Uploading photo…';
        await uploadPhoto(saved.id, photo);
      }
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      m.remove();
      toast(item ? 'Dish updated' : 'Dish added', 'ok');
      renderMenu();
    } catch (err) {
      toast(err.message, 'bad');
      btn.disabled = false;
      btn.textContent = item ? 'Save changes' : 'Add dish';
    }
  };
}

/** Two-tap confirm on a button, without a browser dialog. Returns true on the second tap. */
function armed(btn, label) {
  if (btn.dataset.armed) return true;
  btn.dataset.armed = '1';
  const old = btn.innerHTML;
  btn.textContent = label;
  setTimeout(() => { if (btn.isConnected) { delete btn.dataset.armed; btn.innerHTML = old; } }, 3000);
  return false;
}

// ---------- ORDERS ----------
let orderFilter = 'all';
const ORDER_FILTERS = [['all', 'All'], ['active', 'In progress'], ['served', 'Served'], ['cancelled', 'Cancelled']];

async function renderOrders() {
  const el = $('#tab-orders');
  let rows;
  try { rows = await call(`/admin/orders?filter=${orderFilter}&limit=200`); } catch (e) { el.innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }
  const kind = (st) => (st === 'cancelled' ? 'bad' : st === 'served' || st === 'ready' ? 'ok' : 'brand');
  el.innerHTML = `
    <header><h1>Orders</h1>
      <div class="filters">${ORDER_FILTERS.map(([k, l]) => `<button data-filter="${k}" class="${k === orderFilter ? 'on' : ''}">${l}</button>`).join('')}</div></header>
    <p class="muted small" style="margin:-8px 0 14px">Cancel keeps the order on record but takes it off the bill. Delete removes it completely.
      Unserved items go back into stock. Orders on a paid bill can't be changed.</p>
    <div class="card panel table-wrap">
      ${rows.length ? `<table class="data">
        <thead><tr><th>Order</th><th>Table</th><th>Time</th><th>Items</th><th style="text-align:right">Total</th><th>Status</th><th></th></tr></thead>
        <tbody>${rows.map((o) => {
          const locked = o.bill_status === 'paid';
          return `
          <tr class="order-row ${o.status}">
            <td><b>#${o.id}</b></td>
            <td><span class="tbl-chip">${esc(o.table_label)}</span></td>
            <td class="small" style="white-space:nowrap">${clock(o.created_at)}<br><span class="muted">${ago(o.created_at)}</span></td>
            <td class="small items">${o.items.map((i) => `${i.qty}× ${esc(i.name)}`).join(', ')}${o.note ? `<br><span class="muted">${icon('note')} ${esc(o.note)}</span>` : ''}</td>
            <td class="num" style="text-align:right">${money(o.total)}</td>
            <td><span class="pill ${kind(o.status)}">${o.status === 'ready' ? `Ready · serve to ${esc(o.table_label)}` : STATUS_LABEL[o.status]}</span>${locked ? '<br><span class="muted small">Bill paid</span>' : ''}</td>
            <td style="white-space:nowrap;text-align:right">
              ${locked ? '' : `
                ${o.status !== 'cancelled' ? `<button class="btn small" data-cancel-order="${o.id}">${icon('ban')} Cancel</button>` : ''}
                <button class="btn small danger" data-delete-order="${o.id}">${icon('trash')} Delete</button>`}
            </td>
          </tr>`;
        }).join('')}</tbody></table>` : `<div class="empty">${heroIcon('list', 'muted')}No orders here.</div>`}
    </div>`;
}

$('#tab-orders').addEventListener('click', async (e) => {
  const f = e.target.closest('[data-filter]');
  if (f) { orderFilter = f.dataset.filter; renderOrders(); return; }
  const c = e.target.closest('[data-cancel-order]');
  const d = e.target.closest('[data-delete-order]');
  try {
    if (c) {
      if (!armed(c, 'Confirm cancel')) return;
      await call(`/admin/orders/${c.dataset.cancelOrder}/cancel`, { method: 'POST' });
      toast(`Order #${c.dataset.cancelOrder} cancelled`);
    } else if (d) {
      if (!armed(d, 'Delete for good?')) return;
      await call(`/admin/orders/${d.dataset.deleteOrder}`, { method: 'DELETE' });
      toast(`Order #${d.dataset.deleteOrder} deleted`);
    } else return;
    renderOrders();
  } catch (err) { toast(err.message, 'bad'); renderOrders(); }
});

// ---------- TABLES ----------
let tablesData = null;
async function renderTables() {
  const el = $('#tab-tables');
  try { tablesData = await call('/admin/tables'); } catch (e) { el.innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }
  const local = /\/\/(localhost|127\.)/.test(tablesData.base_url);
  el.innerHTML = `
    <header><h1>Tables &amp; QR codes</h1>
      <div class="row"><button class="btn" id="print-qr">${icon('printer')} Print all QR codes</button><button class="btn primary" id="add-table">+ Add table</button></div></header>
    <div class="notice">QR codes open <b>${esc(tablesData.base_url)}</b>.
      ${local ? 'Phones cannot reach “localhost”: set your Wi-Fi or public address in Settings → Public URL.' : 'Phones must be able to reach this address. Change it in Settings → Public URL.'}</div>
    <div class="qr-grid">
      ${tablesData.tables.map((t) => `
        <div class="card qr-card ${t.active ? '' : 'off'}">
          <div class="spread"><b style="font-size:1.2rem">${esc(t.label)}</b>
            <span class="pill ${t.session_id ? 'brand' : 'ok'}">${!t.active ? 'Disabled' : t.session_id ? 'Occupied' : 'Free'}</span></div>
          <img src="${t.qr}" alt="QR code for table ${esc(t.label)}">
          <a class="url" href="${esc(t.url)}" target="_blank" rel="noopener">${esc(t.url)}</a>
          <p class="muted small">${t.seats} seats</p>
          <div class="row" style="justify-content:center;flex-wrap:wrap">
            <a class="btn small" href="${t.qr}" download="table-${esc(t.label)}-qr.png">Download</a>
            <button class="btn small" data-edit-table="${t.id}">Edit</button>
            <button class="btn small" data-rotate="${t.id}" title="Make a new QR code. The old printed one stops working.">New code</button>
          </div>
        </div>`).join('')}
    </div>`;
  $('#add-table').onclick = () => tableForm();
  $('#print-qr').onclick = printQr;
}

$('#tab-tables').addEventListener('click', async (e) => {
  const t = e.target;
  try {
    if (t.closest('[data-edit-table]')) tableForm(tablesData.tables.find((x) => x.id === Number(t.closest('[data-edit-table]').dataset.editTable)));
    else if (t.closest('[data-rotate]')) {
      const b = t.closest('[data-rotate]');
      if (!b.dataset.armed) { b.dataset.armed = '1'; b.textContent = 'Old code will stop — confirm'; return; }
      await call(`/admin/tables/${b.dataset.rotate}/rotate`, { method: 'POST' });
      toast('New QR code created. Print and replace the old one.', 'ok');
      renderTables();
    }
  } catch (err) { toast(err.message, 'bad'); }
});

function tableForm(table) {
  const m = modal(`
    <h2>${table ? `Edit table ${esc(table.label)}` : 'Add a table'}</h2>
    <form class="stack" style="margin-top:14px">
      <div class="form-grid">
        <label class="field"><span>Table name / number</span><input class="input" name="label" value="${esc(table?.label || '')}" maxlength="20" placeholder="e.g. T9 or Patio 2" required></label>
        <label class="field"><span>Seats</span><input class="input" name="seats" type="number" min="1" max="30" value="${table?.seats || 4}"></label>
      </div>
      ${table ? `<label class="row small"><input type="checkbox" name="active" ${table.active ? 'checked' : ''}> Accept orders from this table</label>` : ''}
      <div class="row" style="justify-content:flex-end"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">${table ? 'Save' : 'Add table'}</button></div>
    </form>`);
  m.querySelector('form').onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    const body = { label: f.label.value, seats: Number(f.seats.value) };
    if (table) body.active = f.active.checked;
    try {
      await call(table ? `/admin/tables/${table.id}` : '/admin/tables', { method: table ? 'PATCH' : 'POST', body });
      m.remove();
      renderTables();
    } catch (err) { toast(err.message, 'bad'); }
  };
}

function printQr() {
  $('#print-sheet').innerHTML = tablesData.tables.filter((t) => t.active).map((t) => `
    <div class="print-card">
      <h2>${esc(settings.restaurant_name)}</h2>
      <div class="tbl">Table ${esc(t.label)}</div>
      <img src="${t.qr}" alt="">
      <p><b>Scan to see the menu &amp; order</b></p>
      <p>Call a waiter · Wi-Fi · Pay your bill</p>
    </div>`).join('');
  window.print();
}

// ---------- BILLS ----------
async function renderBills() {
  const el = $('#tab-bills');
  let rows;
  try { rows = await call('/admin/sessions?status=closed&limit=200'); } catch (e) { el.innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }
  const total = rows.reduce((n, s) => n + s.bill.total, 0);
  el.innerHTML = `
    <header><h1>Bills</h1><span class="muted">${rows.length} recent bills · ${money(total)}</span></header>
    <div class="card panel table-wrap">
      ${rows.length ? `<table class="data">
        <thead><tr><th>Bill</th><th>Table</th><th>Closed</th><th>Items</th><th>Method</th><th style="text-align:right">Total</th></tr></thead>
        <tbody>${rows.map((s) => `
          <tr><td>#${s.id}</td><td><span class="tbl-chip">${esc(s.table_label)}</span></td>
            <td class="small">${s.closed_at ? new Date(s.closed_at.replace(' ', 'T') + 'Z').toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : ''}</td>
            <td class="small">${s.bill.items.map((i) => `${i.qty}× ${esc(i.name)}`).join(', ')}</td>
            <td>${esc(METHOD_LABEL[s.payment_method] || '—')}${s.payment_ref && s.payment_ref !== 'UPI' ? `<br><span class="muted small">${esc(s.payment_ref)}</span>` : ''}</td>
            <td class="num" style="text-align:right"><b>${money(s.bill.total)}</b></td></tr>`).join('')}
        </tbody></table>` : '<div class="empty">No settled bills yet.</div>'}
    </div>`;
}

// ---------- REVIEWS ----------
async function renderReviews() {
  const el = $('#tab-reviews');
  let r;
  try { r = await call('/admin/reviews'); } catch (e) { el.innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }
  const stars = (n) => '★'.repeat(n) + '☆'.repeat(5 - n);
  el.innerHTML = `
    <header><h1>Reviews</h1></header>
    <div class="grid2">
      <div class="card panel"><h2>Latest feedback</h2>
        ${r.visits.length ? r.visits.map((v) => `
          <div class="list-row" style="align-items:flex-start">
            <span class="tbl-chip">${esc(v.table_label || '?')}</span>
            <div class="grow">
              <div style="color:#f59f00;font-size:1.1rem">${stars(v.rating)}</div>
              ${v.comment ? `<p>${esc(v.comment)}</p>` : ''}
              ${v.items.length ? `<p class="muted small">${v.items.map((i) => `${esc(i.item_name)} ${i.rating}★`).join(' · ')}</p>` : ''}
              <p class="muted small">${ago(v.created_at)}</p>
            </div>
          </div>`).join('') : '<div class="empty">No reviews yet. Customers are asked for one after they pay.</div>'}
      </div>
      <div class="card panel"><h2>Dish ratings</h2>
        ${r.items.length ? r.items.map((i) => `
          <div class="list-row"><span class="grow">${esc(i.item_name)}</span><b>★ ${i.avg}</b><span class="muted small">${i.count}</span></div>`).join('')
          : '<p class="muted">No dish ratings yet.</p>'}
      </div>
    </div>`;
}

// ---------- SETTINGS ----------
async function renderSettings() {
  const el = $('#tab-settings');
  try { settings = await call('/admin/settings'); } catch (e) { el.innerHTML = `<div class="empty">${esc(e.message)}</div>`; return; }
  const s = settings;
  const f = (name, label, attrs = '', hint = '') => `
    <label class="field"><span>${label}</span><input class="input" name="${name}" value="${esc(s[name])}" ${attrs}>${hint ? `<small class="muted">${hint}</small>` : ''}</label>`;
  el.innerHTML = `
    <header><h1>Settings</h1></header>
    <form class="card panel stack" id="settings-form">
      <h2>Restaurant</h2>
      <div class="form-grid">
        ${f('restaurant_name', 'Restaurant name', 'maxlength="60" required')}
        ${f('tagline', 'Tagline', 'maxlength="80"')}
        ${f('currency', 'Currency symbol', 'maxlength="4"')}
        ${f('tax_percent', 'Tax / GST %', 'type="number" min="0" max="50" step="0.01"')}
        ${f('service_charge_percent', 'Service charge %', 'type="number" min="0" max="50" step="0.01"')}
      </div>
      <h2 style="margin-top:8px">Guest Wi-Fi</h2>
      <div class="form-grid">
        ${f('wifi_ssid', 'Network name', 'maxlength="64"', 'Leave empty to hide the Wi-Fi button.')}
        ${f('wifi_password', 'Password', 'maxlength="64"')}
      </div>
      <h2 style="margin-top:8px">Online payment (UPI)</h2>
      <div class="form-grid">
        ${f('upi_id', 'UPI ID', 'maxlength="60" placeholder="yourshop@okaxis"', 'Customers pay straight to this UPI ID. Leave empty to turn off online payment.')}
        ${f('upi_payee_name', 'Payee name', 'maxlength="60"')}
      </div>
      <h2 style="margin-top:8px">QR code address</h2>
      ${f('public_url', 'Public URL', `type="url" placeholder="${esc(s.default_public_url || 'https://menu.yourrestaurant.com')}"`,
        `The address printed inside every table QR code. Empty = ${esc(s.default_public_url || 'this server’s address')}. Changing it changes all QR codes: reprint them.`)}
      <div class="row" style="justify-content:flex-end"><button class="btn primary">Save settings</button></div>
    </form>
    <form class="card panel stack" id="cred-form" autocomplete="off">
      <h2>Sign-in</h2>
      <div class="form-grid">
        <label class="field"><span>Current admin password</span><input class="input" type="password" name="current_password" autocomplete="current-password" required></label>
        <label class="field"><span>New admin password</span><input class="input" type="password" name="new_password" autocomplete="new-password" minlength="6" placeholder="Leave empty to keep"></label>
        <label class="field"><span>New kitchen PIN</span><input class="input" name="new_kitchen_pin" inputmode="numeric" pattern="\\d{4,8}" placeholder="4–8 digits, empty to keep"></label>
        <label class="field"><span>New waiter PIN</span><input class="input" name="new_waiter_pin" inputmode="numeric" pattern="\\d{4,8}" placeholder="4–8 digits, empty to keep"></label>
      </div>
      <div class="row" style="justify-content:flex-end"><button class="btn">Update sign-in</button></div>
    </form>`;

  $('#settings-form').onsubmit = async (e) => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(e.target));
    try {
      await call('/admin/settings', { method: 'PUT', body });
      settings = { ...settings, ...body };
      setCurrency(settings.currency);
      $('#side-name').textContent = settings.restaurant_name;
      toast('Settings saved', 'ok');
    } catch (err) { toast(err.message, 'bad'); }
  };
  $('#cred-form').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await call('/admin/credentials', { method: 'PUT', body: Object.fromEntries(new FormData(e.target)) });
      e.target.reset();
      toast('Sign-in updated', 'ok');
    } catch (err) { toast(err.message, 'bad'); }
  };
}

// ---------- modal ----------
function modal(html) {
  const wrap = document.createElement('div');
  wrap.className = 'modal-backdrop';
  wrap.innerHTML = `<div class="modal" role="dialog" aria-modal="true">${html}</div>`;
  wrap.addEventListener('click', (e) => { if (e.target === wrap || e.target.closest('[data-close]')) wrap.remove(); });
  document.body.append(wrap);
  wrap.querySelector('input, textarea, select')?.focus();
  return wrap;
}
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $$('.modal-backdrop').forEach((m) => m.remove()); });

// Keep "x min ago" fresh on the live tab.
setInterval(() => { if (tab === 'live' && !$('#shell').hidden && !document.querySelector('.modal-backdrop')) renderLive(); }, 60_000);

start();
