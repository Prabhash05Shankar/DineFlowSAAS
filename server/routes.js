import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import QRCode from 'qrcode';
import { db, tx, getSettings, setSetting, newToken, UPLOAD_DIR } from './db.js';
import { hashSecret, verifySecret, signToken, verifyToken } from './auth.js';
import * as svc from './services.js';
import { HttpError } from './services.js';
import { notify } from './realtime.js';

export const api = express.Router();

// Wrap handlers so thrown errors (sync or async) reach the error middleware.
const h = (fn) => (req, res, next) => Promise.resolve().then(() => fn(req, res, next)).catch(next);

// ---------- tiny in-memory rate limiter (per IP + bucket) ----------
const hits = new Map();
function limit(bucket, max, windowMs) {
  return (req, _res, next) => {
    const key = `${bucket}:${req.ip}`;
    const now = Date.now();
    const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (arr.length >= max) return next(new HttpError(429, 'Too many attempts. Please wait a moment.'));
    arr.push(now);
    hits.set(key, arr);
    next();
  };
}
setInterval(() => hits.clear(), 10 * 60 * 1000).unref();

// ---------- auth ----------
function requireRole(...roles) {
  return (req, _res, next) => {
    const raw = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const p = verifyToken(raw, getSettings().auth_secret);
    if (!p || !roles.includes(p.role)) return next(new HttpError(401, 'Please sign in again.'));
    req.staff = p;
    next();
  };
}

api.post('/auth/login', limit('login', 10, 60_000), h((req, res) => {
  const { role, secret } = req.body || {};
  const s = getSettings();
  const stored = { admin: s.admin_password_hash, kitchen: s.kitchen_pin_hash, waiter: s.waiter_pin_hash }[role];
  if (!stored || !verifySecret(secret ?? '', stored)) throw new HttpError(401, role === 'admin' ? 'Wrong password.' : 'Wrong PIN.');
  res.json({ token: signToken({ role }, s.auth_secret), role });
}));

// ---------- customer (table QR) ----------
const withTable = (req, _res, next) => {
  try { req.table = svc.tableByToken(req.params.t); next(); } catch (e) { next(e); }
};
const tableApi = express.Router({ mergeParams: true });
api.use('/t/:t', withTable, tableApi);

function publicRestaurant() {
  const s = getSettings();
  return {
    name: s.restaurant_name, tagline: s.tagline, currency: s.currency,
    has_wifi: !!s.wifi_ssid, has_upi: !!s.upi_id,
  };
}

tableApi.get('/', h((req, res) => {
  const session = svc.openSession(req.table.id);
  res.json({
    table: { id: req.table.id, label: req.table.label },
    restaurant: publicRestaurant(),
    menu: svc.publicMenu(),
    session: svc.sessionSummary(session),
    requests: svc.tableRequests(req.table.id),
  });
}));

tableApi.get('/menu', h((_req, res) => res.json(svc.publicMenu())));

tableApi.get('/wifi', h((_req, res) => {
  const s = getSettings();
  res.json({ ssid: s.wifi_ssid, password: s.wifi_password });
}));

tableApi.get('/session', h((req, res) => {
  const session = svc.openSession(req.table.id);
  res.json({
    session: svc.sessionSummary(session),
    orders: session ? svc.sessionOrders(session.id) : [],
    requests: svc.tableRequests(req.table.id),
  });
}));

tableApi.post('/orders', limit('order', 20, 60_000), h((req, res) => {
  const { order, stockChanged } = svc.placeOrder(req.table, req.body || {});
  notify.orderNew(order);
  notify.sessionUpdate(svc.sessionSummary(svc.openSession(req.table.id)));
  if (stockChanged) notify.menuUpdate();
  res.status(201).json(order);
}));

tableApi.post('/requests', limit('request', 15, 60_000), h((req, res) => {
  const { request, duplicate } = svc.createRequest(req.table, req.body || {});
  if (!duplicate) notify.requestNew(request);
  res.status(duplicate ? 200 : 201).json({ ...request, duplicate });
}));

tableApi.get('/bill', h((req, res) => {
  const session = svc.openSession(req.table.id);
  if (!session) return res.json({ session: null });
  const summary = svc.sessionSummary(session);
  res.json({ session: summary, upi_link: svc.upiLink(summary.bill.total, `Table ${req.table.label} bill #${session.id}`) });
}));

tableApi.post('/pay', limit('pay', 10, 60_000), h((req, res) => {
  const summary = svc.requestPayment(req.table, req.body || {});
  notify.sessionUpdate(summary);
  // Paying at the table also pings the floor staff.
  if (summary.payment_method !== 'online' || summary.payment_status === 'verifying') {
    const { request, duplicate } = svc.createRequest(req.table, { type: 'bill', note: summary.payment_method });
    if (!duplicate) notify.requestNew(request);
  }
  res.json({
    session: summary,
    upi_link: summary.payment_method === 'online' ? svc.upiLink(summary.bill.total, `Table ${req.table.label} bill #${summary.id}`) : null,
  });
}));

tableApi.post('/reviews', limit('review', 5, 60_000), h((req, res) => {
  res.status(201).json(svc.addReview(req.table, req.body || {}));
}));

// Items from a (possibly closed) visit, for the review screen.
tableApi.get('/visit/:sid', h((req, res) => {
  const s = db.prepare('SELECT * FROM table_sessions WHERE id = ? AND table_id = ?').get(Number(req.params.sid), req.table.id);
  if (!s) throw new HttpError(404, 'Visit not found.');
  const reviewed = !!db.prepare('SELECT 1 FROM reviews WHERE session_id = ? AND item_id IS NULL').get(s.id);
  res.json({ session: svc.sessionSummary(s), reviewed });
}));

// ---------- staff (kitchen + admin) ----------
const staff = express.Router();
api.use('/staff', requireRole('kitchen', 'waiter', 'admin'), staff);

staff.get('/board', h((_req, res) => res.json({ orders: svc.activeOrders(), requests: svc.openRequests() })));

staff.patch('/orders/:id', h((req, res) => {
  // Waiters only deliver food; cooking steps and cancelling stay with the kitchen and admin.
  if (req.staff.role === 'waiter' && req.body?.status !== 'served') throw new HttpError(403, 'Waiters can only mark food as served.');
  const { order, stockChanged } = svc.updateOrderStatus(Number(req.params.id), String(req.body?.status || ''));
  notify.orderUpdate(order);
  if (stockChanged) notify.menuUpdate();
  const session = db.prepare('SELECT * FROM table_sessions WHERE id = ?').get(order.session_id);
  notify.sessionUpdate(svc.sessionSummary(session));
  res.json(order);
}));

staff.patch('/requests/:id', h((req, res) => {
  const r = svc.resolveRequest(Number(req.params.id));
  notify.requestUpdate(r);
  res.json(r);
}));

// ---------- floor (waiter app + admin) ----------
const floor = express.Router();
api.use('/floor', requireRole('waiter', 'admin'), floor);

floor.get('/tables', h((_req, res) => res.json(svc.floorTables())));
floor.get('/tables/:id', h((req, res) => res.json(svc.floorTable(Number(req.params.id)))));
floor.get('/menu', h((_req, res) => res.json(svc.publicMenu())));

// Take an order at the table for guests who don't use the QR menu.
floor.post('/tables/:id/orders', h((req, res) => {
  const table = db.prepare('SELECT * FROM tables WHERE id = ? AND active = 1').get(Number(req.params.id));
  if (!table) throw new HttpError(404, 'Table not found.');
  const { order, stockChanged } = svc.placeOrder(table, req.body || {});
  notify.orderNew(order);
  notify.sessionUpdate(svc.sessionSummary(svc.openSession(table.id)));
  if (stockChanged) notify.menuUpdate();
  res.status(201).json(order);
}));

// Waiters settle cash bills at the table. UPI and counter payments are confirmed by the admin.
floor.post('/sessions/:id/cash', h((req, res) => {
  const session = db.prepare('SELECT * FROM table_sessions WHERE id = ?').get(Number(req.params.id));
  if (!session) throw new HttpError(404, 'Bill not found.');
  if (req.staff.role === 'waiter' && session.payment_method && session.payment_method !== 'cash') {
    throw new HttpError(403, 'This table chose to pay online or at the counter. The manager confirms those payments.');
  }
  const s = svc.markPaid(session.id, 'cash');
  notify.sessionUpdate(s);
  notify.requestUpdate({ table_id: s.table_id, status: 'done', all: true });
  res.json(s);
}));

// ---------- admin ----------
const admin = express.Router();
api.use('/admin', requireRole('admin'), admin);

admin.get('/overview', h((_req, res) => res.json(svc.overview())));
admin.get('/orders', h((req, res) => {
  res.json(svc.recentOrders(Math.min(Number(req.query.limit) || 100, 500), String(req.query.filter || 'all')));
}));

function afterOrderChange(order, stockChanged) {
  if (stockChanged) notify.menuUpdate();
  const session = db.prepare('SELECT * FROM table_sessions WHERE id = ?').get(order.session_id);
  if (session) notify.sessionUpdate(svc.sessionSummary(session));
}

admin.post('/orders/:id/cancel', h((req, res) => {
  const { order, stockChanged } = svc.updateOrderStatus(Number(req.params.id), 'cancelled', { admin: true });
  notify.orderUpdate(order);
  afterOrderChange(order, stockChanged);
  res.json(order);
}));

admin.delete('/orders/:id', h((req, res) => {
  const { order, stockChanged } = svc.deleteOrder(Number(req.params.id));
  notify.orderDeleted(order);
  afterOrderChange(order, stockChanged);
  res.json({ ok: true, id: order.id });
}));
admin.get('/sessions', h((req, res) => {
  res.json(req.query.status === 'closed' ? svc.closedSessions(Math.min(Number(req.query.limit) || 50, 500)) : svc.openSessions());
}));
admin.post('/sessions/:id/paid', h((req, res) => {
  const s = svc.markPaid(Number(req.params.id), req.body?.method);
  notify.sessionUpdate(s);
  notify.requestUpdate({ table_id: s.table_id, status: 'done', all: true });
  res.json(s);
}));
admin.get('/reviews', h((_req, res) => res.json(svc.listReviews())));

// Menu
admin.get('/menu', h((_req, res) => {
  res.json({
    categories: db.prepare('SELECT * FROM categories ORDER BY sort, id').all(),
    items: db.prepare('SELECT * FROM menu_items ORDER BY sort, id').all(),
  });
}));

function cleanItem(b, partial = false) {
  const out = {};
  const str = (k, max) => { if (b[k] !== undefined) out[k] = String(b[k] ?? '').trim().slice(0, max); };
  str('name', 80); str('description', 300); str('image_url', 500);
  if (b.price !== undefined) {
    const p = Math.round(Number(b.price));
    if (!Number.isInteger(p) || p < 0) throw new HttpError(400, 'Price must be a positive amount.');
    out.price = p;
  }
  if (b.stock !== undefined) {
    if (b.stock === null || b.stock === '') out.stock = null;
    else {
      const st = Math.floor(Number(b.stock));
      if (!Number.isInteger(st) || st < 0) throw new HttpError(400, 'Stock must be 0 or more (leave empty for unlimited).');
      out.stock = st;
    }
  }
  if (b.category_id !== undefined) out.category_id = b.category_id === null || b.category_id === '' ? null : Number(b.category_id);
  if (b.veg !== undefined) out.veg = b.veg ? 1 : 0;
  if (b.available !== undefined) out.available = b.available ? 1 : 0;
  if (b.prep_minutes !== undefined) out.prep_minutes = Math.max(0, Math.min(240, Math.floor(Number(b.prep_minutes) || 0)));
  if (!partial) {
    if (!out.name) throw new HttpError(400, 'Name is required.');
    if (out.price === undefined) throw new HttpError(400, 'Price is required.');
  } else if (out.name === '') throw new HttpError(400, 'Name cannot be empty.');
  if (out.image_url && !/^(https?:\/\/|\/)/i.test(out.image_url)) throw new HttpError(400, 'Image must be an http(s) URL.');
  return out;
}

admin.post('/items', h((req, res) => {
  const it = cleanItem(req.body || {});
  const cols = Object.keys(it);
  const id = db.prepare(`INSERT INTO menu_items(${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((c) => it[c])).lastInsertRowid;
  notify.menuUpdate();
  res.status(201).json(db.prepare('SELECT * FROM menu_items WHERE id = ?').get(id));
}));

admin.patch('/items/:id', h((req, res) => {
  const it = cleanItem(req.body || {}, true);
  const cols = Object.keys(it);
  if (!cols.length) throw new HttpError(400, 'Nothing to update.');
  const before = db.prepare('SELECT image_url FROM menu_items WHERE id = ?').get(Number(req.params.id));
  if (before && it.image_url !== undefined && it.image_url !== before.image_url) removeUpload(before.image_url);
  const r = db.prepare(`UPDATE menu_items SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...cols.map((c) => it[c]), Number(req.params.id));
  if (!r.changes) throw new HttpError(404, 'Item not found.');
  notify.menuUpdate();
  res.json(db.prepare('SELECT * FROM menu_items WHERE id = ?').get(Number(req.params.id)));
}));

admin.delete('/items/:id', h((req, res) => {
  const id = Number(req.params.id);
  const item = db.prepare('SELECT image_url FROM menu_items WHERE id = ?').get(id);
  if (!item) throw new HttpError(404, 'Item not found.');
  db.prepare('DELETE FROM menu_items WHERE id = ?').run(id);
  removeUpload(item.image_url);
  notify.menuUpdate();
  res.json({ ok: true });
}));

// Dish photos. The body is the raw image; the browser shrinks it before sending.
const IMAGE_TYPES = {
  'image/jpeg': { ext: 'jpg', magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  'image/png': { ext: 'png', magic: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  'image/webp': { ext: 'webp', magic: (b) => b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP' },
};

function removeUpload(url) {
  if (!url || !url.startsWith('/uploads/')) return;
  const file = path.join(UPLOAD_DIR, path.basename(url));
  fs.rm(file, { force: true }, () => {});
}

admin.post('/items/:id/image', express.raw({ type: Object.keys(IMAGE_TYPES), limit: '5mb' }), h((req, res) => {
  const id = Number(req.params.id);
  const item = db.prepare('SELECT image_url FROM menu_items WHERE id = ?').get(id);
  if (!item) throw new HttpError(404, 'Item not found.');
  const kind = IMAGE_TYPES[(req.get('content-type') || '').split(';')[0].trim()];
  if (!kind || !Buffer.isBuffer(req.body) || req.body.length < 16 || !kind.magic(req.body)) {
    throw new HttpError(400, 'Please choose a JPG, PNG or WebP photo.');
  }
  const name = `dish-${id}-${newToken(6)}.${kind.ext}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, name), req.body);
  db.prepare('UPDATE menu_items SET image_url = ? WHERE id = ?').run(`/uploads/${name}`, id);
  removeUpload(item.image_url);
  notify.menuUpdate();
  res.status(201).json(db.prepare('SELECT * FROM menu_items WHERE id = ?').get(id));
}));

admin.delete('/items/:id/image', h((req, res) => {
  const id = Number(req.params.id);
  const item = db.prepare('SELECT image_url FROM menu_items WHERE id = ?').get(id);
  if (!item) throw new HttpError(404, 'Item not found.');
  db.prepare("UPDATE menu_items SET image_url = '' WHERE id = ?").run(id);
  removeUpload(item.image_url);
  notify.menuUpdate();
  res.json({ ok: true });
}));

admin.post('/categories', h((req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 60);
  if (!name) throw new HttpError(400, 'Category name is required.');
  const sort = (db.prepare('SELECT MAX(sort) AS m FROM categories').get().m ?? -1) + 1;
  const id = db.prepare('INSERT INTO categories(name, sort) VALUES (?, ?)').run(name, sort).lastInsertRowid;
  notify.menuUpdate();
  res.status(201).json({ id, name, sort });
}));

admin.patch('/categories/:id', h((req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 60);
  if (!name) throw new HttpError(400, 'Category name is required.');
  const r = db.prepare('UPDATE categories SET name = ? WHERE id = ?').run(name, Number(req.params.id));
  if (!r.changes) throw new HttpError(404, 'Category not found.');
  notify.menuUpdate();
  res.json({ ok: true });
}));

admin.delete('/categories/:id', h((req, res) => {
  const id = Number(req.params.id);
  const used = db.prepare('SELECT COUNT(*) AS n FROM menu_items WHERE category_id = ?').get(id).n;
  if (used) throw new HttpError(409, `Move or delete the ${used} item(s) in this category first.`);
  db.prepare('DELETE FROM categories WHERE id = ?').run(id);
  notify.menuUpdate();
  res.json({ ok: true });
}));

// Tables & QR codes
function baseUrl(req) {
  const s = getSettings();
  return (s.public_url || process.env.PUBLIC_URL || req.app.get('defaultPublicUrl') || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
}

admin.get('/tables', h(async (req, res) => {
  const base = baseUrl(req);
  const rows = db.prepare(`SELECT t.*, s.id AS session_id, s.payment_status
                           FROM tables t LEFT JOIN table_sessions s ON s.table_id = t.id AND s.status = 'open'
                           ORDER BY t.id`).all();
  const out = await Promise.all(rows.map(async (t) => {
    const url = `${base}/t/${t.token}`;
    return { ...t, url, qr: await QRCode.toDataURL(url, { margin: 1, width: 360, errorCorrectionLevel: 'M' }) };
  }));
  res.json({ base_url: base, tables: out });
}));

admin.post('/tables', h((req, res) => {
  const label = String(req.body?.label || '').trim().slice(0, 20);
  const seats = Math.max(1, Math.min(30, Math.floor(Number(req.body?.seats) || 4)));
  if (!label) throw new HttpError(400, 'Table name is required.');
  if (db.prepare('SELECT 1 FROM tables WHERE label = ?').get(label)) throw new HttpError(409, 'A table with that name already exists.');
  const id = db.prepare('INSERT INTO tables(label, token, seats) VALUES (?, ?, ?)').run(label, newToken(), seats).lastInsertRowid;
  res.status(201).json({ id });
}));

admin.patch('/tables/:id', h((req, res) => {
  const id = Number(req.params.id);
  const t = db.prepare('SELECT * FROM tables WHERE id = ?').get(id);
  if (!t) throw new HttpError(404, 'Table not found.');
  const label = req.body?.label !== undefined ? String(req.body.label).trim().slice(0, 20) : t.label;
  const seats = req.body?.seats !== undefined ? Math.max(1, Math.min(30, Math.floor(Number(req.body.seats) || 4))) : t.seats;
  const active = req.body?.active !== undefined ? (req.body.active ? 1 : 0) : t.active;
  if (!label) throw new HttpError(400, 'Table name is required.');
  if (db.prepare('SELECT 1 FROM tables WHERE label = ? AND id != ?').get(label, id)) throw new HttpError(409, 'A table with that name already exists.');
  db.prepare('UPDATE tables SET label = ?, seats = ?, active = ? WHERE id = ?').run(label, seats, active, id);
  if (!active) notify.tableRevoked(id);
  res.json({ ok: true });
}));

// New QR code for a table (old printed code stops working).
admin.post('/tables/:id/rotate', h((req, res) => {
  const id = Number(req.params.id);
  const r = db.prepare('UPDATE tables SET token = ? WHERE id = ?').run(newToken(), id);
  if (!r.changes) throw new HttpError(404, 'Table not found.');
  notify.tableRevoked(id);
  res.json({ ok: true });
}));

// Settings
const PUBLIC_SETTING_KEYS = ['restaurant_name', 'tagline', 'currency', 'tax_percent', 'service_charge_percent',
  'wifi_ssid', 'wifi_password', 'upi_id', 'upi_payee_name', 'public_url'];

admin.get('/settings', h((req, res) => {
  const s = getSettings();
  const out = Object.fromEntries(PUBLIC_SETTING_KEYS.map((k) => [k, s[k] ?? '']));
  out.default_public_url = req.app.get('defaultPublicUrl') || '';
  res.json(out);
}));

admin.put('/settings', h((req, res) => {
  const b = req.body || {};
  for (const k of ['tax_percent', 'service_charge_percent']) {
    if (b[k] !== undefined && !(Number(b[k]) >= 0 && Number(b[k]) <= 50)) throw new HttpError(400, 'Percentages must be between 0 and 50.');
  }
  if (b.public_url && !/^https?:\/\/[^\s]+$/i.test(b.public_url)) throw new HttpError(400, 'Public URL must start with http:// or https://');
  if (b.upi_id && !/^[\w.\-]{2,}@[a-zA-Z]{2,}$/.test(String(b.upi_id).trim())) throw new HttpError(400, 'That does not look like a UPI ID (name@bank).');
  tx(() => {
    for (const k of PUBLIC_SETTING_KEYS) if (b[k] !== undefined) setSetting(k, String(b[k]).trim().slice(0, 200));
  });
  notify.menuUpdate();
  res.json({ ok: true });
}));

admin.put('/credentials', h((req, res) => {
  const { current_password, new_password, new_kitchen_pin, new_waiter_pin } = req.body || {};
  if (!verifySecret(current_password ?? '', getSettings().admin_password_hash)) throw new HttpError(401, 'Current password is wrong.');
  if (new_password !== undefined && new_password !== '') {
    if (String(new_password).length < 6) throw new HttpError(400, 'Password must be at least 6 characters.');
    setSetting('admin_password_hash', hashSecret(new_password));
  }
  if (new_kitchen_pin !== undefined && new_kitchen_pin !== '') {
    if (!/^\d{4,8}$/.test(String(new_kitchen_pin))) throw new HttpError(400, 'Kitchen PIN must be 4–8 digits.');
    setSetting('kitchen_pin_hash', hashSecret(new_kitchen_pin));
  }
  if (new_waiter_pin !== undefined && new_waiter_pin !== '') {
    if (!/^\d{4,8}$/.test(String(new_waiter_pin))) throw new HttpError(400, 'Waiter PIN must be 4–8 digits.');
    setSetting('waiter_pin_hash', hashSecret(new_waiter_pin));
  }
  res.json({ ok: true });
}));

// ---------- errors ----------
api.use((_req, _res, next) => next(new HttpError(404, 'Not found.')));
// eslint-disable-next-line no-unused-vars
api.use((err, _req, res, _next) => {
  const status = err.status || (err.type === 'entity.parse.failed' ? 400 : 500);
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 ? 'Something went wrong. Please try again.' : err.message });
});
