import { db, tx, getSettings } from './db.js';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const ORDER_FLOW = ['placed', 'accepted', 'preparing', 'ready', 'served'];
export const ACTIVE_ORDER_STATUSES = ['placed', 'accepted', 'preparing', 'ready'];
export const REQUEST_TYPES = ['waiter', 'water', 'bill', 'cutlery', 'other'];
export const PAYMENT_METHODS = ['online', 'cash', 'counter'];

// ---------- tables ----------
export function tableByToken(token) {
  const t = db.prepare('SELECT * FROM tables WHERE token = ? AND active = 1').get(String(token || ''));
  if (!t) throw new HttpError(404, 'This QR code is not valid any more. Please ask the staff for help.');
  return t;
}

export function openSession(tableId) {
  return db.prepare("SELECT * FROM table_sessions WHERE table_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1").get(tableId) || null;
}

function getOrCreateSession(tableId) {
  const s = openSession(tableId);
  if (s) return s;
  const id = db.prepare('INSERT INTO table_sessions(table_id) VALUES (?)').run(tableId).lastInsertRowid;
  return db.prepare('SELECT * FROM table_sessions WHERE id = ?').get(id);
}

// ---------- menu ----------
export function publicMenu() {
  const cats = db.prepare('SELECT id, name FROM categories ORDER BY sort, id').all();
  const items = db.prepare(`SELECT id, category_id, name, description, price, veg, image_url, stock, available, prep_minutes
                            FROM menu_items ORDER BY sort, id`).all();
  const ratings = itemRatings();
  const byCat = new Map(cats.map((c) => [c.id, { ...c, items: [] }]));
  const other = { id: 0, name: 'More', items: [] };
  for (const it of items) {
    const soldOut = !it.available || (it.stock !== null && it.stock <= 0);
    const row = {
      id: it.id, name: it.name, description: it.description, price: it.price, veg: !!it.veg,
      image_url: it.image_url, prep_minutes: it.prep_minutes, sold_out: soldOut,
      low_stock: !soldOut && it.stock !== null && it.stock <= 5 ? it.stock : null,
      rating: ratings.get(it.id) || null,
    };
    (byCat.get(it.category_id) || other).items.push(row);
  }
  const out = [...byCat.values()];
  if (other.items.length) out.push(other);
  return out.filter((c) => c.items.length);
}

function itemRatings() {
  const rows = db.prepare('SELECT item_id, AVG(rating) AS avg, COUNT(*) AS n FROM reviews WHERE item_id IS NOT NULL GROUP BY item_id').all();
  return new Map(rows.map((r) => [r.item_id, { avg: Math.round(r.avg * 10) / 10, count: r.n }]));
}

// ---------- orders ----------
function orderWithItems(order) {
  if (!order) return null;
  const items = db.prepare('SELECT id, item_id, name, price, qty, note FROM order_items WHERE order_id = ? ORDER BY id').all(order.id);
  const table = db.prepare('SELECT label FROM tables WHERE id = ?').get(order.table_id);
  return { ...order, table_label: table?.label, items };
}

export function getOrder(id) {
  return orderWithItems(db.prepare('SELECT * FROM orders WHERE id = ?').get(id));
}

export function placeOrder(table, { items, note }) {
  if (!Array.isArray(items) || items.length === 0) throw new HttpError(400, 'Your cart is empty.');
  if (items.length > 50) throw new HttpError(400, 'Too many different items in one order.');

  return tx(() => {
    const session = getOrCreateSession(table.id);
    if (session.payment_status !== 'unpaid') {
      throw new HttpError(409, 'The bill for this table has already been requested. Please call a waiter to add more items.');
    }

    // Merge duplicate lines and validate.
    const lines = [];
    for (const raw of items) {
      const id = Number(raw?.id);
      const qty = Math.floor(Number(raw?.qty));
      if (!Number.isInteger(id) || !Number.isInteger(qty) || qty < 1 || qty > 50) throw new HttpError(400, 'Invalid item or quantity.');
      lines.push({ id, qty, note: String(raw.note || '').slice(0, 200) });
    }

    let total = 0;
    const resolved = [];
    for (const line of lines) {
      const item = db.prepare('SELECT * FROM menu_items WHERE id = ?').get(line.id);
      if (!item || !item.available) throw new HttpError(409, `${item ? item.name : 'An item'} is not available right now.`);
      const alreadyTaken = resolved.filter((r) => r.item.id === item.id).reduce((n, r) => n + r.qty, 0);
      if (item.stock !== null && item.stock < alreadyTaken + line.qty) {
        throw new HttpError(409, item.stock <= alreadyTaken
          ? `${item.name} just sold out.`
          : `Only ${item.stock - alreadyTaken} × ${item.name} left.`);
      }
      resolved.push({ item, qty: line.qty, note: line.note });
      total += item.price * line.qty;
    }

    const orderId = db.prepare('INSERT INTO orders(session_id, table_id, note, total) VALUES (?, ?, ?, ?)')
      .run(session.id, table.id, String(note || '').slice(0, 300), total).lastInsertRowid;
    const insLine = db.prepare('INSERT INTO order_items(order_id, item_id, name, price, qty, note) VALUES (?, ?, ?, ?, ?, ?)');
    const decStock = db.prepare('UPDATE menu_items SET stock = stock - ? WHERE id = ? AND stock IS NOT NULL');
    let stockChanged = false;
    for (const r of resolved) {
      insLine.run(orderId, r.item.id, r.item.name, r.item.price, r.qty, r.note);
      if (r.item.stock !== null) { decStock.run(r.qty, r.item.id); stockChanged = true; }
    }
    return { order: getOrder(orderId), sessionId: session.id, stockChanged };
  });
}

export function sessionOrders(sessionId) {
  return db.prepare('SELECT * FROM orders WHERE session_id = ? ORDER BY id DESC').all(sessionId).map(orderWithItems);
}

export function activeOrders() {
  const marks = ACTIVE_ORDER_STATUSES.map(() => '?').join(',');
  return db.prepare(`SELECT * FROM orders WHERE status IN (${marks}) ORDER BY id`).all(...ACTIVE_ORDER_STATUSES).map(orderWithItems);
}

const ORDER_FILTERS = {
  active: "o.status IN ('placed','accepted','preparing','ready')",
  served: "o.status = 'served'",
  cancelled: "o.status = 'cancelled'",
};

export function recentOrders(limit = 50, filter = 'all') {
  const where = ORDER_FILTERS[filter] ? `WHERE ${ORDER_FILTERS[filter]}` : '';
  return db.prepare(`SELECT o.*, s.payment_status AS bill_status FROM orders o
                     JOIN table_sessions s ON s.id = o.session_id ${where} ORDER BY o.id DESC LIMIT ?`)
    .all(limit).map(orderWithItems);
}

function restoreStock(orderId) {
  const lines = db.prepare('SELECT item_id, qty FROM order_items WHERE order_id = ?').all(orderId);
  const inc = db.prepare('UPDATE menu_items SET stock = stock + ? WHERE id = ? AND stock IS NOT NULL');
  let changed = false;
  for (const l of lines) if (l.item_id && inc.run(l.qty, l.item_id).changes > 0) changed = true;
  return changed;
}

function loadEditableOrder(id) {
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
  if (!order) throw new HttpError(404, 'Order not found.');
  const session = db.prepare('SELECT * FROM table_sessions WHERE id = ?').get(order.session_id);
  return { order, session };
}

/**
 * Move an order along, or cancel it.
 * Kitchen staff can cancel only unserved orders; an admin may also cancel a served one
 * (for example a complaint), which takes it off the bill. Paid bills are never changed.
 */
export function updateOrderStatus(id, status, { admin = false } = {}) {
  if (![...ORDER_FLOW, 'cancelled'].includes(status)) throw new HttpError(400, 'Unknown status.');
  return tx(() => {
    const { order, session } = loadEditableOrder(id);
    const canCancelServed = admin && status === 'cancelled' && order.status === 'served';
    if (order.status === 'cancelled' || (order.status === 'served' && !canCancelServed)) {
      throw new HttpError(409, `Order is already ${order.status}.`);
    }
    if (status === 'cancelled' && session?.payment_status === 'paid') {
      throw new HttpError(409, 'This bill is already paid, so its orders can no longer change.');
    }
    db.prepare("UPDATE orders SET status = ?, updated_at = datetime('now') WHERE id = ?").run(status, id);
    let stockChanged = false;
    if (status === 'cancelled') {
      // Unserved food goes back into stock; food that was already served was used up.
      if (order.status !== 'served') stockChanged = restoreStock(id);
      if (session && session.payment_status !== 'unpaid') storeBill(session.id);
    }
    return { order: getOrder(id), stockChanged };
  });
}

/** Remove an order completely (admin only). Not allowed on paid bills, so sales records stay true. */
export function deleteOrder(id) {
  return tx(() => {
    const { order, session } = loadEditableOrder(id);
    if (session?.payment_status === 'paid') {
      throw new HttpError(409, 'This bill is already paid, so its orders can no longer be deleted.');
    }
    const snapshot = getOrder(id);
    const stockChanged = ['placed', 'accepted', 'preparing', 'ready'].includes(order.status) ? restoreStock(id) : false;
    db.prepare('DELETE FROM orders WHERE id = ?').run(id);
    if (session && session.payment_status !== 'unpaid') storeBill(session.id);
    return { order: snapshot, stockChanged };
  });
}

// ---------- bill ----------
export function computeBill(sessionId) {
  const settings = getSettings();
  const orders = sessionOrders(sessionId).filter((o) => o.status !== 'cancelled');
  const lines = new Map();
  for (const o of orders) {
    for (const it of o.items) {
      const key = `${it.item_id}|${it.price}|${it.name}`;
      const cur = lines.get(key) || { item_id: it.item_id, name: it.name, price: it.price, qty: 0 };
      cur.qty += it.qty;
      lines.set(key, cur);
    }
  }
  const items = [...lines.values()].map((l) => ({ ...l, amount: l.price * l.qty }));
  const subtotal = items.reduce((n, l) => n + l.amount, 0);
  const taxPercent = Number(settings.tax_percent) || 0;
  const servicePercent = Number(settings.service_charge_percent) || 0;
  const tax = Math.round((subtotal * taxPercent) / 100);
  const service_charge = Math.round((subtotal * servicePercent) / 100);
  return {
    items, subtotal, tax, tax_percent: taxPercent, service_charge, service_percent: servicePercent,
    total: subtotal + tax + service_charge,
    pending_orders: orders.filter((o) => o.status !== 'served').length,
  };
}

function storeBill(sessionId) {
  const b = computeBill(sessionId);
  db.prepare('UPDATE table_sessions SET subtotal = ?, tax = ?, service_charge = ?, total = ? WHERE id = ?')
    .run(b.subtotal, b.tax, b.service_charge, b.total, sessionId);
  return b;
}

export function sessionSummary(session) {
  if (!session) return null;
  const table = db.prepare('SELECT label FROM tables WHERE id = ?').get(session.table_id);
  return {
    id: session.id, table_id: session.table_id, table_label: table?.label, status: session.status,
    payment_method: session.payment_method, payment_status: session.payment_status, payment_ref: session.payment_ref,
    opened_at: session.opened_at, closed_at: session.closed_at, paid_at: session.paid_at,
    bill: computeBill(session.id),
  };
}

export function upiLink(amountPaise, note) {
  const s = getSettings();
  if (!s.upi_id) return null;
  const params = new URLSearchParams({
    pa: s.upi_id, pn: s.upi_payee_name || s.restaurant_name, am: (amountPaise / 100).toFixed(2), cu: 'INR', tn: note,
  });
  return `upi://pay?${params.toString()}`;
}

export function requestPayment(table, { method, ref }) {
  if (!PAYMENT_METHODS.includes(method)) throw new HttpError(400, 'Choose online, cash or pay at counter.');
  return tx(() => {
    const session = openSession(table.id);
    if (!session) throw new HttpError(409, 'There is nothing to pay yet.');
    if (session.payment_status === 'paid') throw new HttpError(409, 'This bill is already paid.');
    const bill = storeBill(session.id);
    if (bill.total <= 0) throw new HttpError(409, 'There is nothing to pay yet.');
    // Online payment needs staff to verify the UPI credit; cash/counter wait for staff to collect.
    const status = method === 'online' && ref ? 'verifying' : 'requested';
    db.prepare('UPDATE table_sessions SET payment_method = ?, payment_status = ?, payment_ref = ? WHERE id = ?')
      .run(method, status, ref ? String(ref).slice(0, 60) : null, session.id);
    return sessionSummary(db.prepare('SELECT * FROM table_sessions WHERE id = ?').get(session.id));
  });
}

export function markPaid(sessionId, method) {
  return tx(() => {
    const session = db.prepare('SELECT * FROM table_sessions WHERE id = ?').get(sessionId);
    if (!session) throw new HttpError(404, 'Bill not found.');
    if (session.status === 'closed') throw new HttpError(409, 'This bill is already closed.');
    storeBill(session.id);
    const m = PAYMENT_METHODS.includes(method) ? method : (session.payment_method || 'cash');
    db.prepare(`UPDATE table_sessions SET payment_status = 'paid', payment_method = ?, status = 'closed',
                paid_at = datetime('now'), closed_at = datetime('now') WHERE id = ?`).run(m, session.id);
    // Anything still on the board is considered served once the table settles up.
    db.prepare(`UPDATE orders SET status = 'served', updated_at = datetime('now')
                WHERE session_id = ? AND status IN ('placed','accepted','preparing','ready')`).run(session.id);
    db.prepare(`UPDATE service_requests SET status = 'done', resolved_at = datetime('now') WHERE table_id = ? AND status = 'open'`)
      .run(session.table_id);
    return sessionSummary(db.prepare('SELECT * FROM table_sessions WHERE id = ?').get(session.id));
  });
}

export function openSessions() {
  return db.prepare("SELECT * FROM table_sessions WHERE status = 'open' ORDER BY id").all().map(sessionSummary);
}

export function closedSessions(limit = 50) {
  return db.prepare("SELECT * FROM table_sessions WHERE status = 'closed' ORDER BY closed_at DESC, id DESC LIMIT ?").all(limit).map(sessionSummary);
}

// ---------- service requests ----------
export function createRequest(table, { type, note }) {
  if (!REQUEST_TYPES.includes(type)) throw new HttpError(400, 'Unknown request.');
  const existing = db.prepare("SELECT * FROM service_requests WHERE table_id = ? AND type = ? AND status = 'open'").get(table.id, type);
  if (existing) return { request: { ...existing, table_label: table.label }, duplicate: true };
  const id = db.prepare('INSERT INTO service_requests(table_id, type, note) VALUES (?, ?, ?)')
    .run(table.id, type, String(note || '').slice(0, 200)).lastInsertRowid;
  return { request: getRequest(id), duplicate: false };
}

export function getRequest(id) {
  return db.prepare(`SELECT r.*, t.label AS table_label FROM service_requests r JOIN tables t ON t.id = r.table_id WHERE r.id = ?`).get(id);
}

export function openRequests() {
  return db.prepare(`SELECT r.*, t.label AS table_label FROM service_requests r JOIN tables t ON t.id = r.table_id
                     WHERE r.status = 'open' ORDER BY r.id`).all();
}

export function resolveRequest(id) {
  const r = db.prepare("UPDATE service_requests SET status = 'done', resolved_at = datetime('now') WHERE id = ? AND status = 'open'").run(id);
  if (!r.changes) throw new HttpError(404, 'Request not found or already handled.');
  return getRequest(id);
}

export function tableRequests(tableId) {
  return db.prepare("SELECT * FROM service_requests WHERE table_id = ? AND status = 'open' ORDER BY id").all(tableId);
}

// ---------- reviews ----------
export function addReview(table, { session_id, rating, comment, items }) {
  const sid = Number(session_id);
  const session = db.prepare('SELECT * FROM table_sessions WHERE id = ? AND table_id = ?').get(sid, table.id);
  if (!session) throw new HttpError(400, 'We could not find your visit for this table.');
  // Reviews are accepted for 6 hours after the visit opened.
  const age = db.prepare("SELECT (julianday('now') - julianday(?)) * 24 AS h").get(session.opened_at).h;
  if (age > 6) throw new HttpError(409, 'Reviews for this visit are closed.');
  if (db.prepare('SELECT 1 FROM reviews WHERE session_id = ? AND item_id IS NULL').get(sid)) {
    throw new HttpError(409, 'You already reviewed this visit. Thank you!');
  }

  const r = Math.round(Number(rating));
  if (!(r >= 1 && r <= 5)) throw new HttpError(400, 'Please pick 1 to 5 stars.');
  const orderedIds = new Set(
    db.prepare('SELECT DISTINCT oi.item_id FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.session_id = ? AND o.status != \'cancelled\'')
      .all(sid).map((x) => x.item_id),
  );

  return tx(() => {
    const ins = db.prepare('INSERT INTO reviews(session_id, table_id, item_id, item_name, rating, comment) VALUES (?, ?, ?, ?, ?, ?)');
    ins.run(sid, table.id, null, null, r, String(comment || '').slice(0, 1000));
    for (const it of Array.isArray(items) ? items : []) {
      const ir = Math.round(Number(it?.rating));
      const iid = Number(it?.item_id);
      if (!orderedIds.has(iid) || !(ir >= 1 && ir <= 5)) continue;
      const name = db.prepare('SELECT name FROM menu_items WHERE id = ?').get(iid)?.name || null;
      ins.run(sid, table.id, iid, name, ir, String(it.comment || '').slice(0, 300));
    }
    return { ok: true };
  });
}

export function listReviews(limit = 100) {
  const visits = db.prepare(`SELECT r.*, t.label AS table_label FROM reviews r LEFT JOIN tables t ON t.id = r.table_id
                             WHERE r.item_id IS NULL ORDER BY r.id DESC LIMIT ?`).all(limit);
  const itemRows = db.prepare('SELECT session_id, item_name, rating FROM reviews WHERE item_id IS NOT NULL AND session_id = ?');
  const perItem = db.prepare(`SELECT item_id, item_name, ROUND(AVG(rating), 1) AS avg, COUNT(*) AS count
                              FROM reviews WHERE item_id IS NOT NULL GROUP BY item_id ORDER BY avg DESC, count DESC`).all();
  return {
    visits: visits.map((v) => ({ ...v, items: itemRows.all(v.session_id) })),
    items: perItem,
  };
}

// ---------- dashboard stats ----------
export function overview() {
  const today = "date(datetime('now','localtime'))";
  const one = (sql, ...a) => db.prepare(sql).get(...a);
  return {
    revenue_today: one(`SELECT COALESCE(SUM(total),0) AS v FROM table_sessions WHERE payment_status = 'paid' AND date(datetime(paid_at,'localtime')) = ${today}`).v,
    orders_today: one(`SELECT COUNT(*) AS v FROM orders WHERE status != 'cancelled' AND date(datetime(created_at,'localtime')) = ${today}`).v,
    active_orders: one("SELECT COUNT(*) AS v FROM orders WHERE status IN ('placed','accepted','preparing','ready')").v,
    occupied_tables: one("SELECT COUNT(*) AS v FROM table_sessions WHERE status = 'open'").v,
    total_tables: one('SELECT COUNT(*) AS v FROM tables WHERE active = 1').v,
    pending_payments: one("SELECT COUNT(*) AS v FROM table_sessions WHERE status = 'open' AND payment_status IN ('requested','verifying')").v,
    open_requests: one("SELECT COUNT(*) AS v FROM service_requests WHERE status = 'open'").v,
    avg_rating: one('SELECT ROUND(AVG(rating),1) AS v FROM reviews WHERE item_id IS NULL').v,
    review_count: one('SELECT COUNT(*) AS v FROM reviews WHERE item_id IS NULL').v,
    top_items: db.prepare(`SELECT oi.name, SUM(oi.qty) AS qty FROM order_items oi JOIN orders o ON o.id = oi.order_id
                           WHERE o.status != 'cancelled' AND date(datetime(o.created_at,'localtime')) = ${today}
                           GROUP BY oi.name ORDER BY qty DESC LIMIT 5`).all(),
    low_stock: db.prepare('SELECT id, name, stock FROM menu_items WHERE stock IS NOT NULL AND stock <= 5 AND available = 1 ORDER BY stock').all(),
  };
}

// ---------- floor (waiter app) ----------
/** Every table with what needs doing there, for the waiter's table map. */
export function floorTables() {
  const tables = db.prepare('SELECT id, label, seats FROM tables WHERE active = 1 ORDER BY id').all();
  const count = (sql) => new Map(db.prepare(sql).all().map((r) => [r.table_id, r.n]));
  const ready = count("SELECT table_id, COUNT(*) AS n FROM orders WHERE status = 'ready' GROUP BY table_id");
  const cooking = count("SELECT table_id, COUNT(*) AS n FROM orders WHERE status IN ('placed','accepted','preparing') GROUP BY table_id");
  const calls = count("SELECT table_id, COUNT(*) AS n FROM service_requests WHERE status = 'open' GROUP BY table_id");
  return tables.map((t) => {
    const s = openSession(t.id);
    return {
      ...t,
      session: s ? sessionSummary(s) : null,
      ready: ready.get(t.id) || 0,
      cooking: cooking.get(t.id) || 0,
      calls: calls.get(t.id) || 0,
    };
  });
}

export function floorTable(tableId) {
  const t = db.prepare('SELECT id, label, seats, active FROM tables WHERE id = ?').get(tableId);
  if (!t || !t.active) throw new HttpError(404, 'Table not found.');
  const s = openSession(t.id);
  return {
    table: t,
    session: sessionSummary(s),
    orders: s ? sessionOrders(s.id) : [],
    requests: tableRequests(t.id),
  };
}
