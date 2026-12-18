// Shared helpers for every DineFlow page.

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

let currency = '₹';
export const setCurrency = (c) => { currency = c || '₹'; };
export function money(paise) {
  const v = (Number(paise) || 0) / 100;
  return `${currency}${v % 1 === 0 ? v.toLocaleString('en-IN') : v.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** SQLite datetime('now') is UTC without a zone marker. */
export const parseDb = (s) => new Date(String(s).replace(' ', 'T') + 'Z');

export function ago(s) {
  const sec = Math.max(0, Math.floor((Date.now() - parseDb(s).getTime()) / 1000));
  if (sec < 60) return 'just now';
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m ago`;
}

export function minutesSince(s) {
  return Math.max(0, Math.floor((Date.now() - parseDb(s).getTime()) / 60000));
}

export function clock(s) {
  return parseDb(s).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

export async function api(path, { method = 'GET', body, token } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  let res;
  try {
    res = await fetch(`/api${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw Object.assign(new Error('No connection. Check your internet and try again.'), { status: 0 });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status });
  return data;
}

let toastTimer;
export function toast(msg, kind = '') {
  let el = $('#toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    document.body.append(el);
  }
  el.textContent = msg;
  el.className = `toast show ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = 'toast'; }, 3200);
}

/** Short two-tone chime, for new orders and calls. */
let audioCtx;
export function chime() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const now = audioCtx.currentTime;
    [880, 1320].forEach((f, i) => {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.frequency.value = f;
      o.type = 'sine';
      g.gain.setValueAtTime(0.0001, now + i * 0.18);
      g.gain.exponentialRampToValueAtTime(0.25, now + i * 0.18 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.18 + 0.35);
      o.connect(g).connect(audioCtx.destination);
      o.start(now + i * 0.18);
      o.stop(now + i * 0.18 + 0.4);
    });
  } catch { /* audio not available */ }
}
export function unlockAudio() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
  } catch { /* ignore */ }
}

export const STATUS_LABEL = {
  placed: 'Order sent', accepted: 'Accepted', preparing: 'Being prepared', ready: 'Ready to serve',
  served: 'Served', cancelled: 'Cancelled',
};
export const REQUEST_LABEL = {
  waiter: 'Call waiter', water: 'Water', bill: 'Bill / payment', cutlery: 'Cutlery', other: 'Assistance',
};

/** Staff login state (kitchen or admin), kept in localStorage. */
export function staffSession(role) {
  const key = `dineflow.${role}.token`;
  return {
    get: () => localStorage.getItem(key),
    set: (t) => localStorage.setItem(key, t),
    clear: () => localStorage.removeItem(key),
  };
}

/** Inline SVG icon from the sprite at /img/icons.svg (decorative; pair with visible text). */
export function icon(name, cls = '') {
  return `<svg class="ic ${cls}" aria-hidden="true" focusable="false"><use href="/img/icons.svg#${name}"></use></svg>`;
}

/** Big round icon used at the top of empty states and confirmation screens. */
export function heroIcon(name, tone = 'brand') {
  return `<div class="hero-ic ${tone}">${icon(name)}</div>`;
}
