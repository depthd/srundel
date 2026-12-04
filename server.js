import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { nearBeacon, roomCode, world } from './public/world.js';

const assets = new Map(await Promise.all([
  ['/', 'index.html', 'text/html'],
  ['/style.css', 'style.css', 'text/css'],
  ['/client.js', 'client.js', 'text/javascript'],
  ['/world.js', 'world.js', 'text/javascript'],
].map(async ([route, name, type]) => [
  route, { body: await readFile(new URL(`./public/${name}`, import.meta.url)), type },
])));

const server = createServer((request, response) => {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, { Allow: 'GET, HEAD' }).end();
    return;
  }

  const asset = assets.get(request.url.split('?')[0]);
  if (!asset) {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, {
    'Content-Type': `${asset.type}; charset=utf-8`,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  }).end(request.method === 'HEAD' ? undefined : asset.body);
});

const sockets = new WebSocketServer({ server, path: '/play', maxPayload: 512 });
const rooms = new Map();
const colors = ['#89e7c2', '#ff9878', '#9cafff', '#f7d073', '#f3a5dc', '#a8d276', '#76cde7', '#cfb5ff'];
const tickMs = 50;
const speed = 230;

function send(socket, message) {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function broadcast(room) {
  const players = Array.from(room.players.values(), ({ id, name, x, y, color }) => ({
    id, name, x, y, color,
  }));
  const snapshot = JSON.stringify({ type: 'state', players, beacon: room.beacon });
  for (const socket of room.players.keys()) {
    if (socket.readyState === WebSocket.OPEN && socket.bufferedAmount < 16_384) {
      socket.send(snapshot);
    }
  }
}

function rejectJoin(socket, message) {
  send(socket, { type: 'error', message });
  socket.close(1008, 'Join rejected');
}

sockets.on('connection', (socket) => {
  let code;
  let room;
  let player;
  let messages = 0;
  let countSince = Date.now();
  socket.alive = true;
  socket.on('error', () => socket.terminate());
  socket.on('pong', () => { socket.alive = true; });
  const joinTimeout = setTimeout(() => socket.close(1008, 'Join timeout'), 5000);

  socket.on('message', (raw, isBinary) => {
    const now = Date.now();
    if (now - countSince >= 1000) {
      countSince = now;
      messages = 0;
    }
    if (++messages > 60) {
      socket.close(1008, 'Too many messages');
      return;
    }
    if (isBinary) return;

    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;

    if (!player) {
      if (message.type !== 'join') return;
      const name = typeof message.name === 'string' ? message.name.trim() : '';
      if (typeof message.room !== 'string' || !roomCode.test(message.room) ||
          !name || [...name].length > 20 || /[\p{Cc}]/u.test(name)) {
        rejectJoin(socket, 'Проверьте имя и код комнаты.');
        return;
      }

      code = message.room;
      room = rooms.get(code);
      if (!room && rooms.size >= 64) {
        rejectJoin(socket, 'Сервер заполнен. Попробуйте чуть позже.');
        return;
      }
      if (!room) {
        room = { players: new Map(), beacon: { count: 0, by: null }, lastPulse: 0 };
        rooms.set(code, room);
      }
      if (room.players.size >= colors.length) {
        rejectJoin(socket, 'Комната заполнена. Введите другой код.');
        return;
      }

      const usedColors = new Set(Array.from(room.players.values(), (member) => member.color));
      const slot = colors.findIndex((color) => !usedColors.has(color));
      const angle = Math.PI + slot * Math.PI / 4;
      player = {
        id: randomUUID(), name, color: colors[slot],
        x: world.beacon.x + 157 * Math.cos(angle),
        y: world.beacon.y + 157 * Math.sin(angle),
        dx: 0, dy: 0, lastInput: 0,
      };
      room.players.set(socket, player);
      clearTimeout(joinTimeout);
      send(socket, { type: 'joined', id: player.id });
      broadcast(room);
      return;
    }

    if (message.type === 'move' && [-1, 0, 1].includes(message.dx) &&
        [-1, 0, 1].includes(message.dy)) {
      player.dx = message.dx;
      player.dy = message.dy;
      player.lastInput = now;
    }
    if (message.type === 'pulse' && now - room.lastPulse >= 450 && nearBeacon(player)) {
      room.lastPulse = now;
      room.beacon = { count: room.beacon.count + 1, by: player.name };
      broadcast(room);
    }
  });

  socket.on('close', () => {
    clearTimeout(joinTimeout);
    if (!player) return;
    room.players.delete(socket);
    if (room.players.size === 0) rooms.delete(code);
    else broadcast(room);
  });
});

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const tick = setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    let moved = false;
    for (const player of room.players.values()) {
      const length = Math.hypot(player.dx, player.dy);
      if (length === 0 || now - player.lastInput > 500) continue;

      const step = speed * tickMs / 1000 / length;
      const radius = world.playerRadius;
      const x = clamp(player.x + player.dx * step, radius, world.width - radius);
      const y = clamp(player.y + player.dy * step, radius, world.height - radius);
      moved ||= x !== player.x || y !== player.y;
      player.x = x;
      player.y = y;
    }
    if (moved) broadcast(room);
  }
}, tickMs);

const heartbeat = setInterval(() => {
  for (const socket of sockets.clients) {
    if (!socket.alive) {
      socket.terminate();
      continue;
    }
    socket.alive = false;
    socket.ping();
  }
}, 15_000);

sockets.on('close', () => {
  clearInterval(tick);
  clearInterval(heartbeat);
});

const host = process.env.HOST || '0.0.0.0';
server.listen(Number(process.env.PORT || 3000), host, () => {
  console.log(`Маяк: http://localhost:${server.address().port}`);
});
