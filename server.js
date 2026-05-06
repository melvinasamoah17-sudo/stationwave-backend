'use strict';
/**
 * server.js — STATIONWAVE backend
 *
 * Stack:
 *   Express   — REST API
 *   Socket.io — real-time signalling (join/leave/chat + WebRTC peer ID exchange)
 *   PeerJS    — WebRTC peer server mounted at /peerjs
 *   sql.js    — SQLite database
 *
 * HOW AUDIO WORKS:
 *   1. Host opens mic → creates a PeerJS peer with a unique ID
 *   2. Host emits  webrtc:host_broadcasting  { peerId } via Socket.io
 *   3. Server stores peerId in hostPeers map, relays it to all listeners
 *   4. Each listener calls peer.call(hostPeerId, null) to receive the stream
 *   5. Host's PeerJS instance answers every incoming call with the mic stream
 *   6. Listener gets audio track → plays it in an <audio> element
 */

const http  = require('http');
const path  = require('path');
const { v4: uuidv4 } = require('uuid');

const express    = require('express');
const cors       = require('cors');
const { Server } = require('socket.io');
const { ExpressPeerServer } = require('peer');

const db = require('./db');

/* ═══════════════════════════════════════════════
   BOOTSTRAP
═══════════════════════════════════════════════ */

const PORT   = process.env.PORT || 3001;
const app    = express();
const server = http.createServer(app);

/* ── Socket.io ── */
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
});

/* ── PeerJS server — WebRTC signalling at /peerjs ── */
const peerServer = ExpressPeerServer(server, { path: '/', debug: false });
app.use('/peerjs', peerServer);
peerServer.on('connection', p => console.log(`🔵 Peer connected:    ${p.getId()}`));
peerServer.on('disconnect', p => console.log(`🔴 Peer disconnected: ${p.getId()}`));

/* ── General middleware ── */
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

/* ── In-memory state ──
   sessions  : socketId → { roomId, userName, isHost, peerId }
   hostPeers : roomId   → peerId   (the active host's PeerJS ID)
─────────────────────────────────────────────── */
const sessions  = new Map();
const hostPeers = new Map();

/* ═══════════════════════════════════════════════
   REST API
═══════════════════════════════════════════════ */

/* GET /api/rooms */
app.get('/api/rooms', (_req, res) => {
  try   { res.json({ ok: true, rooms: db.getLiveRooms() }); }
  catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

/* GET /api/rooms/:id — includes hostPeerId so joiners can call immediately */
app.get('/api/rooms/:id', (req, res) => {
  try {
    const room = db.getRoomById(req.params.id);
    if (!room) return res.status(404).json({ ok: false, error: 'Room not found' });
    res.json({ ok: true, room: { ...room, hostPeerId: hostPeers.get(room.id) ?? null } });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

/* POST /api/rooms */
app.post('/api/rooms', (req, res) => {
  try {
    const { title, description, genre, host_name } = req.body;
    if (!title)     return res.status(400).json({ ok: false, error: 'title is required' });
    if (!host_name) return res.status(400).json({ ok: false, error: 'host_name is required' });
    const id   = generateRoomId(title);
    const room = db.createRoom({ id, title, description, genre, host_name });
    console.log(`🎙  Room created: [${id}] "${title}" by ${host_name}`);
    res.status(201).json({ ok: true, room });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

/* DELETE /api/rooms/:id */
app.delete('/api/rooms/:id', (req, res) => {
  try {
    const room = db.getRoomById(req.params.id);
    if (!room) return res.status(404).json({ ok: false, error: 'Room not found' });
    db.endRoom(req.params.id);
    hostPeers.delete(req.params.id);
    io.to(req.params.id).emit('room:ended', { roomId: req.params.id });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

/* GET /api/rooms/:id/messages */
app.get('/api/rooms/:id/messages', (req, res) => {
  try {
    const room = db.getRoomById(req.params.id);
    if (!room) return res.status(404).json({ ok: false, error: 'Room not found' });
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    res.json({ ok: true, messages: db.getRecentMessages(req.params.id, limit) });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

/* GET /api/stats */
app.get('/api/stats',  (_req, res) => {
  try   { res.json({ ok: true, stats: db.getStats() }); }
  catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

/* GET /api/health */
app.get('/api/health', (_req, res) => res.json({ ok: true, ts: Date.now() }));

/* ═══════════════════════════════════════════════
   SOCKET.IO — REAL-TIME + WEBRTC SIGNALLING
═══════════════════════════════════════════════ */

io.on('connection', socket => {
  console.log(`🔌 Socket connected: ${socket.id}`);

  /* ─────────────────────────────────────────
     room:join
     payload: { roomId, userName, isHost, peerId }
  ───────────────────────────────────────── */
  socket.on('room:join', ({ roomId, userName, isHost, peerId }) => {
    if (!roomId || !userName) return;

    const room = db.getRoomById(roomId);
    if (!room) { socket.emit('error', { message: 'Room not found' }); return; }

    leaveCurrentRoom(socket);
    socket.join(roomId);
    sessions.set(socket.id, { roomId, userName, isHost: !!isHost, peerId });

    // If host is registering, store their peer ID
    if (isHost && peerId) {
      hostPeers.set(roomId, peerId);
      console.log(`🎙  Host peer registered  room=${roomId}  peerId=${peerId}`);
    }

    db.updateListenerCount(roomId, 1);

    const sysMsg = db.saveMessage({
      room_id: roomId, author: 'SYSTEM',
      content: `${userName} joined the room`, is_system: true,
    });

    // Broadcast to everyone in room
    io.to(roomId).emit('room:user_joined', {
      socketId: socket.id, userName, isHost: !!isHost, peerId,
      listenerCount: getRoomListenerCount(roomId),
      systemMessage: formatMessage(sysMsg),
    });

    // Send history + current host peer ID to the new joiner
    const history = db.getRecentMessages(roomId, 50);
    socket.emit('room:history', {
      room:     { ...room, hostPeerId: hostPeers.get(roomId) ?? null },
      messages: history.map(formatMessage),
    });

    console.log(`👤 ${userName} joined [${roomId}] peerId=${peerId}  (${getRoomListenerCount(roomId)} listeners)`);
  });

  /* ─────────────────────────────────────────
     webrtc:host_broadcasting
     Host just opened mic and is ready to stream.
     Server relays their peerId to every listener so they can call.
  ───────────────────────────────────────── */
  socket.on('webrtc:host_broadcasting', ({ peerId }) => {
    const session = sessions.get(socket.id);
    if (!session?.isHost) return;

    const { roomId, userName } = session;
    hostPeers.set(roomId, peerId);

    // Update session record too
    session.peerId = peerId;

    const msg = db.saveMessage({
      room_id: roomId, author: 'SYSTEM',
      content: `🎙 ${userName} started broadcasting live audio`, is_system: true,
    });

    // Tell all listeners the host peerId so they can peer.call() it
    socket.to(roomId).emit('webrtc:host_started', {
      peerId,
      systemMessage: formatMessage(msg),
    });

    console.log(`📡 Host broadcasting  room=${roomId}  peerId=${peerId}`);
  });

  /* ─────────────────────────────────────────
     webrtc:host_stopped
     Host muted / closed mic stream.
  ───────────────────────────────────────── */
  socket.on('webrtc:host_stopped', () => {
    const session = sessions.get(socket.id);
    if (!session?.isHost) return;

    const { roomId, userName } = session;
    hostPeers.delete(roomId);

    const msg = db.saveMessage({
      room_id: roomId, author: 'SYSTEM',
      content: `🔇 ${userName} stopped broadcasting`, is_system: true,
    });

    socket.to(roomId).emit('webrtc:host_stopped', { systemMessage: formatMessage(msg) });
    console.log(`🔇 Host stopped  room=${roomId}`);
  });

  /* ─────────────────────────────────────────
     room:leave
  ───────────────────────────────────────── */
  socket.on('room:leave', () => leaveCurrentRoom(socket));

  /* ─────────────────────────────────────────
     chat:message
  ───────────────────────────────────────── */
  socket.on('chat:message', ({ content }) => {
    const session = sessions.get(socket.id);
    if (!session || !content?.trim()) return;
    const { roomId, userName, isHost } = session;
    const msg = db.saveMessage({
      room_id: roomId, author: userName,
      content: content.trim().slice(0, 300), is_system: false,
    });
    io.to(roomId).emit('chat:message', { ...formatMessage(msg), isHost });
  });

  /* ─────────────────────────────────────────
     chat:reaction
  ───────────────────────────────────────── */
  socket.on('chat:reaction', ({ emoji }) => {
    const session = sessions.get(socket.id);
    if (!session) return;
    const { roomId, userName, isHost } = session;
    const msg = db.saveMessage({
      room_id: roomId, author: userName, content: emoji, is_system: false,
    });
    io.to(roomId).emit('chat:reaction', { ...formatMessage(msg), isHost, emoji });
  });

  /* ─────────────────────────────────────────
     mic:status  (UI-only toggle notification)
  ───────────────────────────────────────── */
  socket.on('mic:status', ({ active }) => {
    const session = sessions.get(socket.id);
    if (!session?.isHost) return;
    const { roomId, userName } = session;
    const content = active ? `${userName} unmuted` : `${userName} muted`;
    const msg = db.saveMessage({ room_id: roomId, author: 'SYSTEM', content, is_system: true });
    io.to(roomId).emit('mic:status', { socketId: socket.id, active, systemMessage: formatMessage(msg) });
  });

  /* ─────────────────────────────────────────
     room:end
  ───────────────────────────────────────── */
  socket.on('room:end', () => {
    const session = sessions.get(socket.id);
    if (!session?.isHost) return;
    const { roomId } = session;
    db.endRoom(roomId);
    hostPeers.delete(roomId);
    io.to(roomId).emit('room:ended', { roomId });
    console.log(`🔴 Room ended by host: [${roomId}]`);
  });

  /* ─────────────────────────────────────────
     disconnect
  ───────────────────────────────────────── */
  socket.on('disconnect', () => {
    leaveCurrentRoom(socket);
    console.log(`❌ Socket disconnected: ${socket.id}`);
  });
});

/* ═══════════════════════════════════════════════
   HELPERS
═══════════════════════════════════════════════ */

function leaveCurrentRoom(socket) {
  const session = sessions.get(socket.id);
  if (!session) return;

  const { roomId, userName, isHost } = session;
  sessions.delete(socket.id);
  socket.leave(roomId);
  db.updateListenerCount(roomId, -1);

  // If the host leaves, clear peer entry and notify listeners
  if (isHost) {
    hostPeers.delete(roomId);
    socket.to(roomId).emit('webrtc:host_stopped', { systemMessage: null });
  }

  const sysMsg = db.saveMessage({
    room_id: roomId, author: 'SYSTEM',
    content: `${userName} left the room`, is_system: true,
  });

  io.to(roomId).emit('room:user_left', {
    socketId: socket.id, userName,
    listenerCount: getRoomListenerCount(roomId),
    systemMessage: formatMessage(sysMsg),
  });
}

function getRoomListenerCount(roomId) {
  const r = io.sockets.adapter.rooms.get(roomId);
  return r ? r.size : 0;
}

function formatMessage(row) {
  if (!row) return null;
  return {
    id: row.id, roomId: row.room_id, author: row.author,
    content: row.content,
    isSystem: row.is_system === 1 || row.is_system === true,
    sentAt: row.sent_at,
  };
}

function generateRoomId(title) {
  const slug = title.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 10);
  const rand = uuidv4().replace(/-/g, '').slice(0, 6);
  return slug + rand;
}

/* ═══════════════════════════════════════════════
   START
═══════════════════════════════════════════════ */

db.init().then(() => {
  server.listen(PORT, () => {
    console.log('');
    console.log('╔════════════════════════════════════════╗');
    console.log('║        STATIONWAVE  BACKEND            ║');
    console.log(`║        http://localhost:${PORT}            ║`);
    console.log('╠════════════════════════════════════════╣');
    console.log('║  REST   →  /api/rooms                  ║');
    console.log('║  REST   →  /api/rooms/:id              ║');
    console.log('║  WS     →  socket.io  (chat + signals) ║');
    console.log('║  PEER   →  /peerjs    (WebRTC audio)   ║');
    console.log('╚════════════════════════════════════════╝');
    console.log('');
  });
}).catch(err => { console.error('❌ Failed to start:', err); process.exit(1); }); 
