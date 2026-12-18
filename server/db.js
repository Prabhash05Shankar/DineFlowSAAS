import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { hashSecret } from './auth.js';

const DB_PATH = process.env.DB_PATH || path.resolve('data', 'dineflow.db');
if (DB_PATH !== ':memory:') fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

/** Dish photos uploaded by the owner live next to the database. */
export const UPLOAD_DIR = process.env.UPLOAD_DIR
  || (DB_PATH === ':memory:' ? path.join(os.tmpdir(), 'dineflow-uploads') : path.join(path.dirname(DB_PATH), 'uploads'));
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

export const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS categories (
  id    INTEGER PRIMARY KEY AUTOINCREMENT,
  name  TEXT NOT NULL,
  sort  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS menu_items (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  category_id   INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  name          TEXT NOT NULL,
  description   TEXT NOT NULL DEFAULT '',
  price         INTEGER NOT NULL,              -- in paise / cents
  veg           INTEGER NOT NULL DEFAULT 1,
  image_url     TEXT NOT NULL DEFAULT '',
  stock         INTEGER,                       -- NULL = unlimited
  available     INTEGER NOT NULL DEFAULT 1,
  prep_minutes  INTEGER NOT NULL DEFAULT 15,
  sort          INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS tables (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  label   TEXT NOT NULL UNIQUE,
  token   TEXT NOT NULL UNIQUE,
  seats   INTEGER NOT NULL DEFAULT 4,
  active  INTEGER NOT NULL DEFAULT 1
);

-- One dining visit at a table. All orders during the visit share a bill.
CREATE TABLE IF NOT EXISTS table_sessions (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  table_id        INTEGER NOT NULL REFERENCES tables(id),
  status          TEXT NOT NULL DEFAULT 'open',      -- open | closed
  payment_method  TEXT,                              -- online | cash | counter
  payment_status  TEXT NOT NULL DEFAULT 'unpaid',    -- unpaid | requested | verifying | paid
  payment_ref     TEXT,
  subtotal        INTEGER NOT NULL DEFAULT 0,
  tax             INTEGER NOT NULL DEFAULT 0,
  service_charge  INTEGER NOT NULL DEFAULT 0,
  total           INTEGER NOT NULL DEFAULT 0,
  opened_at       TEXT NOT NULL DEFAULT (datetime('now')),
  closed_at       TEXT,
  paid_at         TEXT
);

CREATE TABLE IF NOT EXISTS orders (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id  INTEGER NOT NULL REFERENCES table_sessions(id),
  table_id    INTEGER NOT NULL REFERENCES tables(id),
  status      TEXT NOT NULL DEFAULT 'placed', -- placed | accepted | preparing | ready | served | cancelled
  note        TEXT NOT NULL DEFAULT '',
  total       INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS order_items (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id  INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  item_id   INTEGER REFERENCES menu_items(id) ON DELETE SET NULL,
  name      TEXT NOT NULL,
  price     INTEGER NOT NULL,
  qty       INTEGER NOT NULL,
  note      TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS service_requests (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  table_id    INTEGER NOT NULL REFERENCES tables(id),
  type        TEXT NOT NULL,                  -- waiter | water | bill | other
  note        TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'open',   -- open | done
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at TEXT
);

CREATE TABLE IF NOT EXISTS reviews (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id  INTEGER REFERENCES table_sessions(id),
  table_id    INTEGER REFERENCES tables(id),
  item_id     INTEGER REFERENCES menu_items(id) ON DELETE SET NULL,
  item_name   TEXT,
  rating      INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment     TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_orders_status   ON orders(status);
CREATE INDEX IF NOT EXISTS idx_orders_session  ON orders(session_id);
CREATE INDEX IF NOT EXISTS idx_sessions_table  ON table_sessions(table_id, status);
CREATE INDEX IF NOT EXISTS idx_requests_status ON service_requests(status);
`);

/** Run fn inside a transaction; rolls back on throw. */
export function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// ---------- settings ----------
const DEFAULT_SETTINGS = {
  restaurant_name: 'DineFlow Bistro',
  tagline: 'Scan. Order. Relax.',
  currency: '₹',
  tax_percent: '5',
  service_charge_percent: '0',
  wifi_ssid: 'DineFlow-Guest',
  wifi_password: 'welcome123',
  upi_id: '',
  upi_payee_name: '',
};

export function getSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const out = { ...DEFAULT_SETTINGS };
  for (const r of rows) out[r.key] = r.value;
  return out;
}

export function setSetting(key, value) {
  db.prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, value == null ? null : String(value));
}

export function newToken(bytes = 9) {
  return crypto.randomBytes(bytes).toString('base64url');
}

// ---------- first-run seed ----------
function seed() {
  const has = db.prepare("SELECT 1 FROM settings WHERE key = 'admin_password_hash'").get();
  if (has) return null;

  const adminPassword = process.env.ADMIN_PASSWORD || 'admin123';
  const kitchenPin = process.env.KITCHEN_PIN || '1234';

  tx(() => {
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) setSetting(k, v);
    setSetting('admin_password_hash', hashSecret(adminPassword));
    setSetting('kitchen_pin_hash', hashSecret(kitchenPin));
    setSetting('auth_secret', crypto.randomBytes(32).toString('hex'));

    const cats = ['Starters', 'Mains', 'Breads & Rice', 'Desserts', 'Beverages'];
    const catId = {};
    cats.forEach((name, i) => {
      catId[name] = Number(db.prepare('INSERT INTO categories(name, sort) VALUES (?, ?)').run(name, i).lastInsertRowid);
    });

    const items = [
      ['Starters', 'Paneer Tikka', 'Char-grilled cottage cheese, mint chutney', 26000, 1, 20, 15],
      ['Starters', 'Chicken 65', 'Crispy spiced chicken, curry leaves', 29000, 0, null, 15],
      ['Starters', 'Veg Spring Rolls', 'Crunchy rolls with sweet chilli dip', 19000, 1, null, 10],
      ['Mains', 'Butter Chicken', 'Smoky tandoori chicken in velvety tomato gravy', 38000, 0, 25, 20],
      ['Mains', 'Dal Makhani', 'Black lentils slow-cooked overnight', 24000, 1, null, 15],
      ['Mains', 'Kadai Paneer', 'Paneer, peppers, freshly ground kadai masala', 30000, 1, null, 18],
      ['Breads & Rice', 'Butter Naan', 'Tandoor-baked, brushed with butter', 6000, 1, null, 8],
      ['Breads & Rice', 'Jeera Rice', 'Basmati tempered with cumin', 16000, 1, null, 10],
      ['Breads & Rice', 'Chicken Biryani', 'Dum-cooked basmati, raita on the side', 34000, 0, 15, 25],
      ['Desserts', 'Gulab Jamun', 'Two warm dumplings in rose syrup', 12000, 1, null, 5],
      ['Desserts', 'Sizzling Brownie', 'Walnut brownie, vanilla ice cream, hot fudge', 22000, 1, 10, 10],
      ['Beverages', 'Masala Chai', 'Ginger, cardamom, house blend', 6000, 1, null, 5],
      ['Beverages', 'Fresh Lime Soda', 'Sweet, salted or mixed', 9000, 1, null, 5],
      ['Beverages', 'Mango Lassi', 'Alphonso mango, thick yoghurt', 14000, 1, null, 5],
    ];
    const ins = db.prepare(`INSERT INTO menu_items(category_id, name, description, price, veg, stock, prep_minutes, sort)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    items.forEach(([cat, name, desc, price, veg, stock, prep], i) => ins.run(catId[cat], name, desc, price, veg, stock, prep, i));

    const insT = db.prepare('INSERT INTO tables(label, token, seats) VALUES (?, ?, ?)');
    for (let i = 1; i <= 8; i++) insT.run(`T${i}`, newToken(), i <= 4 ? 2 : 4);
  });

  return { adminPassword, kitchenPin };
}

export const seeded = seed();

// Added after the first release: databases created before the waiter app get a waiter PIN on start-up.
function ensureWaiterPin() {
  if (db.prepare("SELECT 1 FROM settings WHERE key = 'waiter_pin_hash'").get()) return null;
  const waiterPin = process.env.WAITER_PIN || '5678';
  setSetting('waiter_pin_hash', hashSecret(waiterPin));
  return waiterPin;
}
export const newWaiterPin = ensureWaiterPin();
