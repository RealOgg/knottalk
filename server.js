const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { v4: uuidv4 } = require('uuid');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

// ── State ──
const waitingQueue = [];
const activeRooms = new Map();
const userRoom = new Map();
const userInterests = new Map();
const userLanguage = new Map();
const reportedUsers = new Map();

// ── Find best match ──
function findMatch(socket, interests, language) {
  let idx = -1;

  // Priority 1: same language + shared interests
  if (language && interests?.length) {
    idx = waitingQueue.findIndex(w =>
      w.id !== socket.id &&
      userLanguage.get(w.id) === language &&
      (interests||[]).some(i => (userInterests.get(w.id)||[]).includes(i))
    );
  }

  // Priority 2: shared interests only
  if (idx === -1 && interests?.length) {
    idx = waitingQueue.findIndex(w =>
      w.id !== socket.id &&
      (interests||[]).some(i => (userInterests.get(w.id)||[]).includes(i))
    );
  }

  // Priority 3: same language only
  if (idx === -1 && language) {
    idx = waitingQueue.findIndex(w =>
      w.id !== socket.id &&
      userLanguage.get(w.id) === language
    );
  }

  // Priority 4: anyone waiting
  if (idx === -1) {
    idx = waitingQueue.findIndex(w => w.id !== socket.id);
  }

  return idx;
}

// ── Leave room ──
function leaveRoom(socket) {
  const roomId = userRoom.get(socket.id);
  if (!roomId) return;
  const room = activeRooms.get(roomId);
  if (room) {
    room.users.forEach(uid => {
      if (uid !== socket.id) {
        const other = io.sockets.sockets.get(uid);
        if (other) {
          other.emit('partner_left');
          userRoom.delete(uid);
          // Put them back in waiting queue
          waitingQueue.push(other);
          other.emit('waiting', { queueSize: waitingQueue.length });
        }
      }
    });
    activeRooms.delete(roomId);
  }
  userRoom.delete(socket.id);
}

// ── Remove from queue ──
function removeFromQueue(socketId) {
  const i = waitingQueue.findIndex(w => w.id === socketId);
  if (i !== -1) waitingQueue.splice(i, 1);
}

// ── Match real users only (no bot) ──
function matchUsers(socket, interests, language) {
  const idx = findMatch(socket, interests, language);

  if (idx !== -1) {
    // Found a real match!
    const partner = waitingQueue.splice(idx, 1)[0];
    const roomId = uuidv4();

    activeRooms.set(roomId, { users: [socket.id, partner.id] });
    userRoom.set(socket.id, roomId);
    userRoom.set(partner.id, roomId);

    socket.emit('matched', { roomId });
    partner.emit('matched', { roomId });

    console.log(`🔗 Matched: ${socket.id} ↔ ${partner.id}`);
  } else {
    // No match yet — add to waiting queue
    if (!waitingQueue.find(w => w.id === socket.id)) {
      waitingQueue.push(socket);
    }
    socket.emit('waiting', { queueSize: waitingQueue.length });
    console.log(`⏳ Waiting: ${socket.id} | Queue: ${waitingQueue.length}`);
  }
}

// ── Socket.io connections ──
io.on('connection', (socket) => {
  console.log(`✅ Connected: ${socket.id} | Online: ${io.engine.clientsCount}`);
  io.emit('online_count', io.engine.clientsCount);

  // User wants to find a stranger
  socket.on('find_stranger', ({ interests, language }) => {
    removeFromQueue(socket.id);
    leaveRoom(socket);
    userInterests.set(socket.id, interests || []);
    userLanguage.set(socket.id, language || '');
    matchUsers(socket, interests, language);
  });

  // User sends a message
  socket.on('message', ({ text, type }) => {
    const roomId = userRoom.get(socket.id);
    if (!roomId) return;
    const room = activeRooms.get(roomId);
    if (!room) return;

    // Sanitize message
    const clean = String(text).slice(0, 500)
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');

    // Forward to the other person in the room
    room.users.forEach(uid => {
      if (uid !== socket.id) {
        const target = io.sockets.sockets.get(uid);
        if (target) target.emit('message', { text: clean, from: 'stranger', type: type || 'text' });
      }
    });
  });

  // Typing indicator
  socket.on('typing', (isTyping) => {
    const roomId = userRoom.get(socket.id);
    if (!roomId) return;
    const room = activeRooms.get(roomId);
    if (!room) return;
    room.users.forEach(uid => {
      if (uid !== socket.id) {
        const target = io.sockets.sockets.get(uid);
        if (target) target.emit('typing', isTyping);
      }
    });
  });

  // User clicks Next
  socket.on('next', () => {
    leaveRoom(socket);
    removeFromQueue(socket.id);
    const interests = userInterests.get(socket.id) || [];
    const language = userLanguage.get(socket.id) || '';
    matchUsers(socket, interests, language);
  });

  // User reports someone
  socket.on('report', () => {
    const roomId = userRoom.get(socket.id);
    if (!roomId) return;
    const room = activeRooms.get(roomId);
    if (!room) return;

    const partnerId = room.users.find(u => u !== socket.id);
    if (partnerId) {
      const count = (reportedUsers.get(partnerId) || 0) + 1;
      reportedUsers.set(partnerId, count);
      console.log(`🚩 Reported: ${partnerId} (${count}x)`);

      // Auto-ban after 3 reports
      if (count >= 3) {
        const ps = io.sockets.sockets.get(partnerId);
        if (ps) {
          ps.emit('banned');
          ps.disconnect();
          console.log(`🔨 Auto-banned: ${partnerId}`);
        }
      }
    }

    socket.emit('reported_ack');
    leaveRoom(socket);
    matchUsers(socket, userInterests.get(socket.id) || [], userLanguage.get(socket.id) || '');
  });

  // User disconnects
  socket.on('disconnect', () => {
    leaveRoom(socket);
    removeFromQueue(socket.id);
    userInterests.delete(socket.id);
    userLanguage.delete(socket.id);
    io.emit('online_count', io.engine.clientsCount);
    console.log(`❌ Disconnected: ${socket.id} | Online: ${io.engine.clientsCount}`);
  });
});

// ── Stats API ──
app.get('/api/stats', (req, res) => {
  res.json({
    online: io.engine.clientsCount,
    activeRooms: activeRooms.size,
    waiting: waitingQueue.length
  });
});

// ── Start server ──
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`🚀 KnotTalk running → http://localhost:${PORT}`);
  console.log(`👥 Real users only — no bots!`);
});
