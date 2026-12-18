// End-to-end flow against a real server with an in-memory database.
process.env.DB_PATH = ':memory:';
process.env.ADMIN_PASSWORD = 'secret-admin';
process.env.KITCHEN_PIN = '4321';
process.env.WAITER_PIN = '8765';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { io as connectSocket } from 'socket.io-client';

const { createApp } = await import('../server/index.js');
const { attachRealtime } = await import('../server/realtime.js');

let server; let base; let adminToken; let kitchenToken; let table; let table2;
const sockets = [];

async function req(path, { method = 'GET', body, token } = {}) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

function socket(auth) {
  const s = connectSocket(base, { auth, transports: ['websocket'] });
  sockets.push(s);
  return new Promise((resolve) => s.on('connect', () => resolve(s)));
}
const nextEvent = (s, ev) => new Promise((resolve) => s.once(ev, resolve));

before(async () => {
  server = http.createServer(createApp());
  attachRealtime(server);
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  sockets.forEach((s) => s.disconnect());
  server.close();
  server.closeAllConnections?.();
});

test('staff login rejects bad secrets and accepts good ones', async () => {
  assert.equal((await req('/auth/login', { method: 'POST', body: { role: 'admin', secret: 'nope' } })).status, 401);
  const a = await req('/auth/login', { method: 'POST', body: { role: 'admin', secret: 'secret-admin' } });
  assert.equal(a.status, 200);
  adminToken = a.body.token;
  const k = await req('/auth/login', { method: 'POST', body: { role: 'kitchen', secret: '4321' } });
  kitchenToken = k.body.token;
  assert.equal((await req('/admin/overview', { token: kitchenToken })).status, 401, 'kitchen cannot open admin');
  assert.equal((await req('/staff/board')).status, 401);
});

test('every table has its own QR code', async () => {
  const r = await req('/admin/tables', { token: adminToken });
  assert.equal(r.body.tables.length, 8);
  const tokens = new Set(r.body.tables.map((t) => t.token));
  assert.equal(tokens.size, 8);
  assert.match(r.body.tables[0].qr, /^data:image\/png;base64,/);
  assert.ok(r.body.tables[0].url.endsWith(`/t/${r.body.tables[0].token}`));
  [table, table2] = r.body.tables;
});

test('scanning shows the menu; a bad code is refused', async () => {
  const r = await req(`/t/${table.token}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.table.label, 'T1');
  assert.ok(r.body.menu.length >= 4);
  assert.equal(r.body.restaurant.has_wifi, true);
  assert.equal((await req('/t/not-a-real-token')).status, 404);
  const w = await req(`/t/${table.token}/wifi`);
  assert.equal(w.body.ssid, 'DineFlow-Guest');
});

test('full dining flow: order → kitchen → live tracking → bill → pay → review', async () => {
  const kitchen = await socket({ staffToken: kitchenToken });
  const phone = await socket({ tableToken: table.token });

  const menu = (await req(`/t/${table.token}`)).body.menu;
  const items = menu.flatMap((c) => c.items);
  const naan = items.find((i) => i.name === 'Butter Naan');
  const paneer = items.find((i) => i.name === 'Paneer Tikka'); // stock 20

  // Place an order; the kitchen hears about it.
  const kitchenHears = nextEvent(kitchen, 'order:new');
  const o = await req(`/t/${table.token}/orders`, { method: 'POST', body: { items: [{ id: naan.id, qty: 2 }, { id: paneer.id, qty: 1 }], note: 'less spicy' } });
  assert.equal(o.status, 201);
  assert.equal(o.body.total, naan.price * 2 + paneer.price);
  const heard = await kitchenHears;
  assert.equal(heard.id, o.body.id);
  assert.equal(heard.table_label, 'T1');

  // Stock went down.
  const after = (await req(`/t/${table.token}/menu`)).body.flatMap((c) => c.items).find((i) => i.id === paneer.id);
  assert.equal(after.low_stock, null);
  const adminMenu = (await req('/admin/menu', { token: adminToken })).body.items.find((i) => i.id === paneer.id);
  assert.equal(adminMenu.stock, 19);

  // Kitchen board shows it; moving it along pushes updates to the phone.
  const board = await req('/staff/board', { token: kitchenToken });
  assert.ok(board.body.orders.some((x) => x.id === o.body.id));
  for (const status of ['accepted', 'preparing', 'ready', 'served']) {
    const phoneHears = nextEvent(phone, 'order:update');
    const u = await req(`/staff/orders/${o.body.id}`, { method: 'PATCH', body: { status }, token: kitchenToken });
    assert.equal(u.status, 200);
    assert.equal((await phoneHears).status, status);
  }
  assert.equal((await req(`/staff/orders/${o.body.id}`, { method: 'PATCH', body: { status: 'cancelled' }, token: kitchenToken })).status, 409);

  // Call a waiter: shows on the kitchen display; asking twice doesn't duplicate.
  const reqHeard = nextEvent(kitchen, 'request:new');
  const w1 = await req(`/t/${table.token}/requests`, { method: 'POST', body: { type: 'waiter' } });
  assert.equal(w1.status, 201);
  assert.equal((await reqHeard).table_label, 'T1');
  const w2 = await req(`/t/${table.token}/requests`, { method: 'POST', body: { type: 'waiter' } });
  assert.equal(w2.body.duplicate, true);
  assert.equal((await req(`/staff/requests/${w1.body.id}`, { method: 'PATCH', token: kitchenToken })).status, 200);

  // Bill: subtotal + 5% tax.
  const bill = (await req(`/t/${table.token}/bill`)).body.session.bill;
  const subtotal = naan.price * 2 + paneer.price;
  assert.equal(bill.subtotal, subtotal);
  assert.equal(bill.tax, Math.round(subtotal * 0.05));
  assert.equal(bill.total, subtotal + Math.round(subtotal * 0.05));

  // Pay at counter → admin confirms → phone is told and table frees up.
  const p = await req(`/t/${table.token}/pay`, { method: 'POST', body: { method: 'counter' } });
  assert.equal(p.body.session.payment_status, 'requested');
  // Further orders are blocked once the bill is requested.
  assert.equal((await req(`/t/${table.token}/orders`, { method: 'POST', body: { items: [{ id: naan.id, qty: 1 }] } })).status, 409);
  const open = (await req('/admin/sessions', { token: adminToken })).body;
  assert.equal(open.length, 1);
  const closedHeard = nextEvent(phone, 'session:update');
  const paid = await req(`/admin/sessions/${open[0].id}/paid`, { method: 'POST', body: { method: 'counter' }, token: adminToken });
  assert.equal(paid.body.payment_status, 'paid');
  const closed = await closedHeard;
  assert.equal(closed.status, 'closed');
  assert.equal((await req(`/t/${table.token}/session`)).body.session, null, 'next guests start fresh');

  // Review the visit, with per-dish ratings.
  const rv = await req(`/t/${table.token}/reviews`, { method: 'POST', body: { session_id: closed.id, rating: 5, comment: 'Lovely', items: [{ item_id: naan.id, rating: 4 }] } });
  assert.equal(rv.status, 201);
  assert.equal((await req(`/t/${table.token}/reviews`, { method: 'POST', body: { session_id: closed.id, rating: 5 } })).status, 409);
  // Another table cannot review this visit.
  assert.equal((await req(`/t/${table2.token}/reviews`, { method: 'POST', body: { session_id: closed.id, rating: 1 } })).status, 400);
  const reviews = (await req('/admin/reviews', { token: adminToken })).body;
  assert.equal(reviews.visits[0].rating, 5);
  assert.equal(reviews.items[0].item_name, 'Butter Naan');

  const ov = (await req('/admin/overview', { token: adminToken })).body;
  assert.equal(ov.revenue_today, bill.total);
  assert.equal(ov.avg_rating, 5);
});

test('stock: cannot order more than is left; sold-out items are refused; cancel restores', async () => {
  const items = (await req('/admin/menu', { token: adminToken })).body.items;
  const brownie = items.find((i) => i.name === 'Sizzling Brownie');
  await req(`/admin/items/${brownie.id}`, { method: 'PATCH', body: { stock: 2 }, token: adminToken });

  const tooMany = await req(`/t/${table2.token}/orders`, { method: 'POST', body: { items: [{ id: brownie.id, qty: 3 }] } });
  assert.equal(tooMany.status, 409);
  assert.match(tooMany.body.error, /Only 2/);

  const ok = await req(`/t/${table2.token}/orders`, { method: 'POST', body: { items: [{ id: brownie.id, qty: 2 }] } });
  assert.equal(ok.status, 201);
  const m = (await req(`/t/${table2.token}/menu`)).body.flatMap((c) => c.items).find((i) => i.id === brownie.id);
  assert.equal(m.sold_out, true);
  assert.equal((await req(`/t/${table2.token}/orders`, { method: 'POST', body: { items: [{ id: brownie.id, qty: 1 }] } })).status, 409);

  await req(`/staff/orders/${ok.body.id}`, { method: 'PATCH', body: { status: 'cancelled' }, token: kitchenToken });
  const back = (await req('/admin/menu', { token: adminToken })).body.items.find((i) => i.id === brownie.id);
  assert.equal(back.stock, 2);

  // Hidden items can't be ordered.
  await req(`/admin/items/${brownie.id}`, { method: 'PATCH', body: { available: false }, token: adminToken });
  assert.equal((await req(`/t/${table2.token}/orders`, { method: 'POST', body: { items: [{ id: brownie.id, qty: 1 }] } })).status, 409);
});

test('bad input is rejected', async () => {
  assert.equal((await req(`/t/${table2.token}/orders`, { method: 'POST', body: { items: [] } })).status, 400);
  assert.equal((await req(`/t/${table2.token}/orders`, { method: 'POST', body: { items: [{ id: 1, qty: -1 }] } })).status, 400);
  assert.equal((await req(`/t/${table2.token}/requests`, { method: 'POST', body: { type: 'pizza' } })).status, 400);
  assert.equal((await req(`/t/${table2.token}/pay`, { method: 'POST', body: { method: 'bitcoin' } })).status, 400);
  assert.equal((await req('/admin/items', { method: 'POST', body: { name: '' , price: 100 }, token: adminToken })).status, 400);
  assert.equal((await req('/admin/settings', { method: 'PUT', body: { upi_id: 'not a upi' }, token: adminToken })).status, 400);
});

test('online UPI payment needs a UPI ID and goes to verification', async () => {
  await req('/admin/settings', { method: 'PUT', body: { upi_id: 'bistro@okaxis', upi_payee_name: 'Bistro' }, token: adminToken });
  const naan = (await req('/admin/menu', { token: adminToken })).body.items.find((i) => i.name === 'Butter Naan');
  await req(`/t/${table2.token}/orders`, { method: 'POST', body: { items: [{ id: naan.id, qty: 1 }] } });
  const first = await req(`/t/${table2.token}/pay`, { method: 'POST', body: { method: 'online' } });
  assert.equal(first.body.session.payment_status, 'requested');
  assert.match(first.body.upi_link, /^upi:\/\/pay\?pa=bistro%40okaxis/);
  assert.match(first.body.upi_link, /am=63\.00/); // 60 + 5% tax
  const done = await req(`/t/${table2.token}/pay`, { method: 'POST', body: { method: 'online', ref: '123456789012' } });
  assert.equal(done.body.session.payment_status, 'verifying');
});

test('a new QR code locks out the old one', async () => {
  await req(`/admin/tables/${table2.id}/rotate`, { method: 'POST', token: adminToken });
  assert.equal((await req(`/t/${table2.token}`)).status, 404);
});

test('admin can cancel or delete an order; stock comes back and the phone and kitchen are told', async () => {
  const [, , t3] = (await req('/admin/tables', { token: adminToken })).body.tables;
  const kitchen = await socket({ staffToken: kitchenToken });
  const phone = await socket({ tableToken: t3.token });
  const items = (await req('/admin/menu', { token: adminToken })).body.items;
  const chicken = items.find((i) => i.name === 'Butter Chicken'); // stock 25
  const naan = items.find((i) => i.name === 'Butter Naan');

  const a = (await req(`/t/${t3.token}/orders`, { method: 'POST', body: { items: [{ id: chicken.id, qty: 2 }] } })).body;
  const b = (await req(`/t/${t3.token}/orders`, { method: 'POST', body: { items: [{ id: naan.id, qty: 3 }] } })).body;
  const stockNow = () => req('/admin/menu', { token: adminToken }).then((r) => r.body.items.find((i) => i.id === chicken.id).stock);
  assert.equal(await stockNow(), 23);

  // Kitchen staff cannot use the admin routes.
  assert.equal((await req(`/admin/orders/${a.id}/cancel`, { method: 'POST', token: kitchenToken })).status, 401);

  // Cancel: stays on record, stock returns, phone hears it.
  const phoneHearsCancel = nextEvent(phone, 'order:update');
  const c = await req(`/admin/orders/${a.id}/cancel`, { method: 'POST', token: adminToken });
  assert.equal(c.status, 200);
  assert.equal(c.body.status, 'cancelled');
  assert.equal((await phoneHearsCancel).status, 'cancelled');
  assert.equal(await stockNow(), 25);
  assert.equal((await req(`/admin/orders/${a.id}/cancel`, { method: 'POST', token: adminToken })).status, 409);

  // An admin may cancel a served order (takes it off the bill).
  await req(`/staff/orders/${b.id}`, { method: 'PATCH', body: { status: 'served' }, token: kitchenToken });
  assert.equal((await req(`/staff/orders/${b.id}`, { method: 'PATCH', body: { status: 'cancelled' }, token: kitchenToken })).status, 409);
  assert.equal((await req(`/admin/orders/${b.id}/cancel`, { method: 'POST', token: adminToken })).status, 200);
  assert.equal((await req(`/t/${t3.token}/bill`)).body.session.bill.total, 0);

  // Delete: gone everywhere.
  const kitchenHearsDelete = nextEvent(kitchen, 'order:deleted');
  const phoneHearsDelete = nextEvent(phone, 'order:deleted');
  assert.equal((await req(`/admin/orders/${a.id}`, { method: 'DELETE', token: adminToken })).status, 200);
  assert.equal((await kitchenHearsDelete).id, a.id);
  assert.equal((await phoneHearsDelete).id, a.id);
  assert.ok(!(await req(`/t/${t3.token}/session`)).body.orders.some((o) => o.id === a.id));
  assert.equal((await req(`/admin/orders/${a.id}`, { method: 'DELETE', token: adminToken })).status, 404);

  // Deleting an active order returns its stock.
  const d = (await req(`/t/${t3.token}/orders`, { method: 'POST', body: { items: [{ id: chicken.id, qty: 4 }] } })).body;
  assert.equal(await stockNow(), 21);
  await req(`/admin/orders/${d.id}`, { method: 'DELETE', token: adminToken });
  assert.equal(await stockNow(), 25);

  // Paid bills are locked.
  const e = (await req(`/t/${t3.token}/orders`, { method: 'POST', body: { items: [{ id: naan.id, qty: 1 }] } })).body;
  await req(`/admin/sessions/${e.session_id}/paid`, { method: 'POST', body: { method: 'cash' }, token: adminToken });
  assert.equal((await req(`/admin/orders/${e.id}/cancel`, { method: 'POST', token: adminToken })).status, 409);
  assert.equal((await req(`/admin/orders/${e.id}`, { method: 'DELETE', token: adminToken })).status, 409);

  const list = (await req('/admin/orders?filter=cancelled', { token: adminToken })).body;
  assert.ok(list.every((o) => o.status === 'cancelled'));
  assert.ok(list.some((o) => o.id === b.id));
});

test('dish photos: upload, served to phones, replace, remove; non-images refused', async () => {
  const naan = (await req('/admin/menu', { token: adminToken })).body.items.find((i) => i.name === 'Butter Naan');
  // Smallest valid PNG (1×1).
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const upload = (body, type) => fetch(`${base}/api/admin/items/${naan.id}/image`, {
    method: 'POST', headers: { 'Content-Type': type, Authorization: `Bearer ${adminToken}` }, body,
  });

  assert.equal((await upload(Buffer.from('<script>alert(1)</script> not an image'), 'image/png')).status, 400);
  assert.equal((await upload(png, 'text/html')).status, 400);

  const r1 = await upload(png, 'image/png');
  assert.equal(r1.status, 201);
  const url1 = (await r1.json()).image_url;
  assert.match(url1, /^\/uploads\/dish-\d+-[\w-]+\.png$/);
  const img = await fetch(base + url1);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/png');
  const onPhone = (await req(`/t/${table.token}/menu`)).body.flatMap((c) => c.items).find((i) => i.id === naan.id);
  assert.equal(onPhone.image_url, url1);

  // Replacing deletes the old file.
  const url2 = (await (await upload(png, 'image/png')).json()).image_url;
  assert.notEqual(url2, url1);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await fetch(base + url1)).status, 404);

  assert.equal((await req(`/admin/items/${naan.id}/image`, { method: 'DELETE', token: adminToken })).status, 200);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await fetch(base + url2)).status, 404);
  assert.equal((await req('/admin/menu', { token: adminToken })).body.items.find((i) => i.id === naan.id).image_url, '');
});

test('waiter app: sees ready food and calls, serves, takes orders, collects cash', async () => {
  const w = await req('/auth/login', { method: 'POST', body: { role: 'waiter', secret: '8765' } });
  assert.equal(w.status, 200);
  const waiterToken = w.body.token;
  assert.equal((await req('/auth/login', { method: 'POST', body: { role: 'waiter', secret: '0000' } })).status, 401);

  // Waiters can't reach the admin area.
  assert.equal((await req('/admin/overview', { token: waiterToken })).status, 401);
  assert.equal((await req('/floor/tables', { token: kitchenToken })).status, 401);

  const tables = (await req('/floor/tables', { token: waiterToken })).body;
  const t4 = tables.find((t) => t.label === 'T4');
  const t4full = (await req('/admin/tables', { token: adminToken })).body.tables.find((t) => t.id === t4.id);
  const waiterSocket = await socket({ staffToken: waiterToken });
  const naan = (await req('/admin/menu', { token: adminToken })).body.items.find((i) => i.name === 'Butter Naan');

  // Waiter takes an order for a guest without a phone; the kitchen gets it.
  const kitchen = await socket({ staffToken: kitchenToken });
  const kHears = nextEvent(kitchen, 'order:new');
  const o = await req(`/floor/tables/${t4.id}/orders`, { method: 'POST', body: { items: [{ id: naan.id, qty: 2 }], note: 'extra butter' }, token: waiterToken });
  assert.equal(o.status, 201);
  assert.equal((await kHears).table_label, 'T4');

  // Waiters only serve; they can't run the kitchen steps.
  assert.equal((await req(`/staff/orders/${o.body.id}`, { method: 'PATCH', body: { status: 'accepted' }, token: waiterToken })).status, 403);

  // Kitchen marks it ready → the waiter is told which table, then serves it.
  const wHearsReady = nextEvent(waiterSocket, 'order:update');
  await req(`/staff/orders/${o.body.id}`, { method: 'PATCH', body: { status: 'ready' }, token: kitchenToken });
  const ready = await wHearsReady;
  assert.equal(ready.status, 'ready');
  assert.equal(ready.table_label, 'T4');
  assert.equal((await req('/floor/tables', { token: waiterToken })).body.find((t) => t.id === t4.id).ready, 1);
  assert.equal((await req(`/staff/orders/${o.body.id}`, { method: 'PATCH', body: { status: 'served' }, token: waiterToken })).status, 200);

  // A guest call reaches the waiter, who marks it done.
  const wHearsCall = nextEvent(waiterSocket, 'request:new');
  await req(`/t/${t4full.token}/requests`, { method: 'POST', body: { type: 'water' } });
  const callEv = await wHearsCall;
  assert.equal(callEv.table_label, 'T4');
  assert.equal((await req(`/staff/requests/${callEv.id}`, { method: 'PATCH', token: waiterToken })).status, 200);

  // Guest asks to pay cash → waiter sees it, collects, bill closes.
  const wHearsBill = nextEvent(waiterSocket, 'session:update');
  await req(`/t/${t4full.token}/pay`, { method: 'POST', body: { method: 'cash' } });
  const billEv = await wHearsBill;
  assert.equal(billEv.payment_method, 'cash');
  const detail = (await req(`/floor/tables/${t4.id}`, { token: waiterToken })).body;
  assert.equal(detail.orders.length, 1);
  assert.equal(detail.session.bill.subtotal, naan.price * 2);
  const paid = await req(`/floor/sessions/${detail.session.id}/cash`, { method: 'POST', token: waiterToken });
  assert.equal(paid.status, 200);
  assert.equal(paid.body.payment_status, 'paid');
  assert.equal((await req('/floor/tables', { token: waiterToken })).body.find((t) => t.id === t4.id).session, null);

  // Counter / UPI bills stay with the manager.
  const o2 = await req(`/floor/tables/${t4.id}/orders`, { method: 'POST', body: { items: [{ id: naan.id, qty: 1 }] }, token: waiterToken });
  await req(`/t/${t4full.token}/pay`, { method: 'POST', body: { method: 'counter' } });
  const sid = (await req(`/floor/tables/${t4.id}`, { token: waiterToken })).body.session.id;
  assert.equal(o2.status, 201);
  assert.equal((await req(`/floor/sessions/${sid}/cash`, { method: 'POST', token: waiterToken })).status, 403);
});
