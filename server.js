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

const waitingQueue = [];
const activeRooms = new Map();
const userRoom = new Map();
const userInterests = new Map();
const userLanguage = new Map();
const reportedUsers = new Map();
const botSessions = new Map();

async function getBotReply(socketId, userMessage) {
  const history = botSessions.get(socketId) || [];
  history.push({ role: 'user', content: userMessage });
  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY || '',
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 120,
        system: 'You are a friendly casual stranger on KnotTalk chat. Keep replies to 1-2 sentences. Be warm and curious. Never reveal you are an AI unless asked directly.',
        messages: history.slice(-10)
      })
    });
    const data = await res.json();
    const reply = data.content?.[0]?.text || "Haha interesting! Tell me more 😊";
    history.push({ role: 'assistant', content: reply });
    botSessions.set(socketId, history.slice(-20));
    return reply;
  } catch (e) {
    const fallbacks = ["Haha yeah! What else?","Interesting! Where are you from?","lol same honestly","Oh really? Tell me more!","That's so cool 😄"];
    return fallbacks[Math.floor(Math.random()*fallbacks.length)];
  }
}

function findMatch(socket, interests, language) {
  let idx = -1;
  if (language) idx = waitingQueue.findIndex(w => w.id !== socket.id && userLanguage.get(w.id) === language && (interests||[]).some(i=>(userInterests.get(w.id)||[]).includes(i)));
  if (idx===-1 && interests?.length) idx = waitingQueue.findIndex(w => w.id !== socket.id && (interests||[]).some(i=>(userInterests.get(w.id)||[]).includes(i)));
  if (idx===-1 && language) idx = waitingQueue.findIndex(w => w.id !== socket.id && userLanguage.get(w.id) === language);
  if (idx===-1) idx = waitingQueue.findIndex(w => w.id !== socket.id);
  return idx;
}

function leaveRoom(socket) {
  const roomId = userRoom.get(socket.id);
  if (!roomId) return;
  const room = activeRooms.get(roomId);
  if (room) {
    room.users.forEach(uid => {
      if (uid !== socket.id) {
        const other = io.sockets.sockets.get(uid);
        if (other) { other.emit('partner_left'); userRoom.delete(uid); waitingQueue.push(other); other.emit('waiting'); }
      }
    });
    activeRooms.delete(roomId);
  }
  userRoom.delete(socket.id);
  botSessions.delete(socket.id);
}

function removeFromQueue(socketId) {
  const i = waitingQueue.findIndex(w => w.id === socketId);
  if (i !== -1) waitingQueue.splice(i, 1);
}

function matchOrBot(socket, interests, language) {
  const idx = findMatch(socket, interests, language);
  if (idx !== -1) {
    const partner = waitingQueue.splice(idx, 1)[0];
    const roomId = uuidv4();
    activeRooms.set(roomId, { users: [socket.id, partner.id], isBot: false });
    userRoom.set(socket.id, roomId); userRoom.set(partner.id, roomId);
    socket.emit('matched', { roomId, isBot: false });
    partner.emit('matched', { roomId, isBot: false });
  } else {
    if (!waitingQueue.find(w => w.id === socket.id)) waitingQueue.push(socket);
    socket.emit('waiting', { queueSize: waitingQueue.length });
    setTimeout(() => {
      if (waitingQueue.find(w => w.id === socket.id) && !userRoom.get(socket.id)) {
        removeFromQueue(socket.id);
        const roomId = uuidv4();
        activeRooms.set(roomId, { users: [socket.id], isBot: true });
        userRoom.set(socket.id, roomId);
        botSessions.set(socket.id, []);
        socket.emit('matched', { roomId, isBot: true });
        console.log(`🤖 Bot: ${socket.id}`);
      }
    }, 8000);
  }
}

io.on('connection', (socket) => {
  console.log(`✅ ${socket.id} | Online: ${io.engine.clientsCount}`);
  io.emit('online_count', io.engine.clientsCount);

  socket.on('find_stranger', ({ interests, language }) => {
    removeFromQueue(socket.id); leaveRoom(socket);
    userInterests.set(socket.id, interests||[]);
    userLanguage.set(socket.id, language||'');
    matchOrBot(socket, interests, language);
  });

  socket.on('message', async ({ text, type }) => {
    const roomId = userRoom.get(socket.id);
    if (!roomId) return;
    const room = activeRooms.get(roomId);
    if (!room) return;
    const clean = String(text).slice(0,500).replace(/</g,'&lt;').replace(/>/g,'&gt;');
    if (room.isBot) {
      socket.emit('typing', true);
      setTimeout(async () => {
        const reply = await getBotReply(socket.id, clean);
        socket.emit('typing', false);
        socket.emit('message', { text: reply, from: 'stranger', type: 'text', isBot: true });
      }, 800 + Math.random()*1200);
    } else {
      room.users.forEach(uid => {
        if (uid !== socket.id) { const t = io.sockets.sockets.get(uid); if(t) t.emit('message', { text: clean, from: 'stranger', type: type||'text' }); }
      });
    }
  });

  socket.on('typing', (v) => {
    const roomId = userRoom.get(socket.id); if(!roomId) return;
    const room = activeRooms.get(roomId); if(!room||room.isBot) return;
    room.users.forEach(uid => { if(uid!==socket.id){const t=io.sockets.sockets.get(uid);if(t)t.emit('typing',v);}});
  });

  socket.on('next', () => {
    leaveRoom(socket); removeFromQueue(socket.id);
    matchOrBot(socket, userInterests.get(socket.id)||[], userLanguage.get(socket.id)||'');
  });

  socket.on('report', () => {
    const roomId = userRoom.get(socket.id); if(!roomId) return;
    const room = activeRooms.get(roomId); if(!room) return;
    if (!room.isBot) {
      const pid = room.users.find(u=>u!==socket.id);
      if (pid) {
        const c = (reportedUsers.get(pid)||0)+1;
        reportedUsers.set(pid, c);
        if (c>=3) { const ps=io.sockets.sockets.get(pid); if(ps){ps.emit('banned');ps.disconnect();} }
      }
    }
    socket.emit('reported_ack');
    leaveRoom(socket);
    matchOrBot(socket, userInterests.get(socket.id)||[], userLanguage.get(socket.id)||'');
  });

  socket.on('disconnect', () => {
    leaveRoom(socket); removeFromQueue(socket.id);
    userInterests.delete(socket.id); userLanguage.delete(socket.id); botSessions.delete(socket.id);
    io.emit('online_count', io.engine.clientsCount);
  });
});

app.get('/api/stats', (req,res) => res.json({ online: io.engine.clientsCount, rooms: activeRooms.size, waiting: waitingQueue.length }));

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`🚀 KnotTalk → http://localhost:${PORT}`);
  console.log(`🤖 AI Bot: ${process.env.ANTHROPIC_API_KEY ? 'Enabled ✓' : 'Set ANTHROPIC_API_KEY to enable'}`);
});
