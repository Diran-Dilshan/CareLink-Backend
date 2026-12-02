import { Server } from 'socket.io';
import jwt from 'jsonwebtoken';
import { User } from '../models/index.js';

let ioInstance = null;

/**
 * Initialize Socket.IO server with strict JWT authentication and private per-user rooms.
 * No patient data is ever emitted to public/unauthenticated channels.
 */
export const initRealtimeServer = (httpServer, allowedOrigins = []) => {
  const origins = allowedOrigins.length > 0 ? allowedOrigins : ['http://localhost:5173'];

  ioInstance = new Server(httpServer, {
    cors: {
      origin: origins,
      credentials: true,
    },
  });

  // Authenticate every Socket.IO client using the CareLink JWT
  ioInstance.use(async (socket, next) => {
    try {
      const rawToken =
        socket.handshake.auth?.token ||
        socket.handshake.headers?.authorization?.replace(/^Bearer\s+/i, '');

      if (!rawToken) {
        return next(new Error('Authentication required for real-time clinical alerts'));
      }

      const decoded = jwt.verify(rawToken, process.env.JWT_SECRET || 'fallback_secret_key_for_dev');
      const user = await User.findByPk(decoded.id, { attributes: ['id', 'name', 'email', 'role'] });
      if (!user) {
        return next(new Error('Invalid user session'));
      }

      socket.user = {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
      };
      next();
    } catch (err) {
      next(new Error('Unauthorized Socket.IO token'));
    }
  });

  ioInstance.on('connection', (socket) => {
    const { id, role } = socket.user;
    // Private user-scoped room (only this authenticated user receives their alerts)
    socket.join(`user:${id}`);
    if (role === 'admin') {
      socket.join('role:admin');
    }

    socket.emit('realtime:connected', {
      userId: id,
      role,
      connectedAt: new Date().toISOString(),
    });
  });

  return ioInstance;
};

export const getIo = () => ioInstance;

export const isUserOnline = (userId) => {
  if (!ioInstance || !userId) return false;
  const room = ioInstance.sockets.adapter.rooms.get(`user:${userId}`);
  return Boolean(room && room.size > 0);
};

/**
 * Emit a clinical event strictly to a single authenticated user's private room.
 * Returns { delivered, socketCount } so delivery tracking accurately reflects online vs disconnected clients.
 */
export const emitToUser = (userId, event, payload) => {
  if (!ioInstance || !userId) {
    return { delivered: false, socketCount: 0, reason: 'Socket.IO server unavailable or no recipient' };
  }
  const roomName = `user:${userId}`;
  const room = ioInstance.sockets.adapter.rooms.get(roomName);
  const socketCount = room ? room.size : 0;

  if (socketCount === 0) {
    return { delivered: false, socketCount: 0, reason: 'Recipient client currently disconnected' };
  }

  ioInstance.to(roomName).emit(event, payload);
  return { delivered: true, socketCount };
};

/**
 * Emit an escalation event to authenticated Admin users (backup escalation pathway).
 */
export const emitToAdmins = (event, payload) => {
  if (!ioInstance) return { delivered: false, socketCount: 0 };
  const room = ioInstance.sockets.adapter.rooms.get('role:admin');
  const socketCount = room ? room.size : 0;
  if (socketCount > 0) {
    ioInstance.to('role:admin').emit(event, payload);
  }
  return { delivered: socketCount > 0, socketCount };
};
