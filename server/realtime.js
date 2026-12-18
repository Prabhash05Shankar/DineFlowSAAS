import { Server } from 'socket.io';
import { db, getSettings } from './db.js';
import { verifyToken } from './auth.js';

let io = null;

/**
 * Rooms:
 *   table:<id>  every phone at that table
 *   kitchen     kitchen display + admin
 *   floor       waiter app + admin (bills, payments)
 *   admin       admin dashboard only
 *   customers   every customer phone (menu / stock changes)
 */
export function attachRealtime(httpServer) {
  io = new Server(httpServer, { cors: { origin: false } });

  io.on('connection', (socket) => {
    const { tableToken, staffToken } = socket.handshake.auth || {};
    if (staffToken) {
      const p = verifyToken(staffToken, getSettings().auth_secret);
      if (!p) return socket.disconnect(true);
      // Kitchen, waiters and admins all see orders and table calls; 'floor' adds bill updates.
      socket.join('kitchen');
      if (p.role === 'admin' || p.role === 'waiter') socket.join('floor');
      if (p.role === 'admin') socket.join('admin');
      return;
    }
    if (tableToken) {
      const t = db.prepare('SELECT id FROM tables WHERE token = ? AND active = 1').get(String(tableToken));
      if (!t) return socket.disconnect(true);
      socket.join(`table:${t.id}`);
      socket.join('customers');
      return;
    }
    socket.disconnect(true);
  });
  return io;
}

const emit = (rooms, event, data) => { if (io) io.to(rooms).emit(event, data); };

export const notify = {
  orderNew: (order) => emit(['kitchen', `table:${order.table_id}`], 'order:new', order),
  orderUpdate: (order) => emit(['kitchen', `table:${order.table_id}`], 'order:update', order),
  orderDeleted: (order) => emit(['kitchen', `table:${order.table_id}`], 'order:deleted', { id: order.id, table_id: order.table_id }),
  requestNew: (req) => emit(['kitchen', `table:${req.table_id}`], 'request:new', req),
  requestUpdate: (req) => emit(['kitchen', `table:${req.table_id}`], 'request:update', req),
  sessionUpdate: (s) => emit(['floor', `table:${s.table_id}`], 'session:update', s),
  menuUpdate: () => emit(['customers', 'admin'], 'menu:update', {}),
  tableRevoked: (tableId) => emit(`table:${tableId}`, 'table:revoked', {}),
};
