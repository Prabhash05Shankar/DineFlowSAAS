import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { seeded, newWaiterPin, UPLOAD_DIR } from './db.js';
import { api } from './routes.js';
import { attachRealtime } from './realtime.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const pub = path.join(here, '..', 'public');

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');
  app.use((_req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'same-origin');
    next();
  });
  app.use(express.json({ limit: '100kb' }));
  app.use('/api', api);

  const page = (file) => (_req, res) => res.sendFile(path.join(pub, file));
  app.get('/t/:token', page('table.html'));
  app.get('/kitchen', page('kitchen.html'));
  app.get('/waiter', page('waiter.html'));
  app.get('/admin', page('admin.html'));
  // Uploaded photos get a new file name on every upload, so they can be cached for long.
  app.use('/uploads', express.static(UPLOAD_DIR, { maxAge: '30d', immutable: true }), (_req, res) => res.status(404).end());
  // maxAge 0: browsers revalidate via ETag, so an update reaches every phone at once.
  app.use(express.static(pub, { extensions: ['html'], maxAge: 0 }));
  return app;
}

function lanAddress() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) return a.address;
    }
  }
  return null;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT) || 3000;
  const app = createApp();
  const lan = lanAddress();
  // QR codes must point somewhere phones can reach, so default to the LAN address, not localhost.
  if (lan) app.set('defaultPublicUrl', `http://${lan}:${port}`);
  const server = http.createServer(app);
  attachRealtime(server);
  server.listen(port, () => {
    const local = `http://localhost:${port}`;
    console.log(`\n  DineFlow is running`);
    console.log(`  Admin dashboard : ${local}/admin`);
    console.log(`  Kitchen display : ${local}/kitchen`);
    console.log(`  Waiter app      : ${local}/waiter`);
    if (lan) console.log(`  On your Wi-Fi   : http://${lan}:${port}  (QR codes point here; set a public URL in Settings to change it)`);
    if (seeded) {
      console.log(`\n  First run: admin password "${seeded.adminPassword}", kitchen PIN "${seeded.kitchenPin}".`);
      console.log('  Change both in Admin → Settings.');
    }
    if (newWaiterPin) console.log(`  Waiter PIN "${newWaiterPin}" created. Change it in Admin → Settings.`);
    console.log('');
  });
}
