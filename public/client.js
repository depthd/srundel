import { nearBeacon, roomCode, world } from './world.js';

const byId = (id) => document.getElementById(id);
const canvas = byId('arena');
const ctx = canvas.getContext('2d');
const joinForm = byId('join');
const joinButton = joinForm.querySelector('button');
const nameInput = byId('name');
const roomInput = byId('room');
const joinError = byId('join-error');
const roomPanel = byId('room-panel');
const leaveButton = byId('leave');
const pulseButton = byId('pulse');
const strikeButton = byId('strike');
const feedback = byId('feedback');
const playerList = byId('players');

const locationRoom = new URL(location.href).searchParams.get('room')?.toLowerCase();
const randomCode = Array.from(crypto.getRandomValues(new Uint8Array(4)),
  (byte) => byte.toString(16).padStart(2, '0')).join('');
roomInput.value = roomCode.test(locationRoom ?? '') ? locationRoom : randomCode;

const keyDirections = {
  KeyW: 'up', ArrowUp: 'up', KeyA: 'left', ArrowLeft: 'left',
  KeyS: 'down', ArrowDown: 'down', KeyD: 'right', ArrowRight: 'right',
};
const controls = new Map();
const drawnPlayers = new Map();
let socket;
let session;
let playerId;
let reconnectTimer;
let feedbackTimer;
let pulseAt = -Infinity;
let beacon = { count: 0, by: null };
let rosterSignature = '';

function setStatus(text, online = false) {
  const status = byId('status');
  status.textContent = text;
  status.dataset.online = online;
}

function roomUrl(code) {
  const url = new URL(location.href);
  url.searchParams.set('room', code);
  return url.href;
}

function showFeedback(text) {
  feedback.textContent = text;
  feedback.hidden = false;
  clearTimeout(feedbackTimer);
  feedbackTimer = setTimeout(() => { feedback.hidden = true; }, 1800);
}

function showState(state) {
  const ids = new Set(state.players.map((player) => player.id));
  for (const id of drawnPlayers.keys()) {
    if (!ids.has(id)) drawnPlayers.delete(id);
  }
  for (const player of state.players) {
    const drawn = drawnPlayers.get(player.id);
    if (!drawn) {
      drawnPlayers.set(player.id, { target: player, x: player.x, y: player.y });
      continue;
    }
    if (drawn.target.hp === 0 && player.hp > 0) {
      drawn.x = player.x;
      drawn.y = player.y;
    }
    drawn.target = player;
  }
  const self = drawnPlayers.get(playerId)?.target;
  pulseButton.disabled = !self?.hp;
  strikeButton.disabled = !self?.hp || self.protected;

  const roster = state.players.map(({ id, name, color, hp, knockouts }) => [id, name, color, hp, knockouts]);
  const signature = JSON.stringify(roster);
  if (signature !== rosterSignature) {
    rosterSignature = signature;
    byId('player-count').textContent = roster.length;
    playerList.replaceChildren(...roster.map(([id, name, color, hp, knockouts]) => {
      const item = document.createElement('li');
      const dot = document.createElement('span');
      const label = document.createElement('span');
      const stats = document.createElement('span');
      dot.className = 'avatar-dot';
      dot.style.backgroundColor = color;
      label.className = 'player-name';
      label.textContent = id === playerId ? `${name} (ты)` : name;
      stats.className = 'player-stats';
      stats.textContent = `${hp} ♥`;
      if (knockouts) {
        const score = document.createElement('small');
        score.textContent = `КО ${knockouts}`;
        stats.append(score);
      }
      stats.setAttribute('aria-label', `Здоровье: ${hp} из ${world.combat.maxHealth}. Нокауты: ${knockouts}.`);
      item.append(dot, label, stats);
      return item;
    }));
  }
  if (state.beacon.count > beacon.count) pulseAt = performance.now();
  beacon = state.beacon;
  byId('signal-count').textContent = beacon.count;
  if (beacon.count) {
    byId('last-signal').textContent = `Последний сигнал — ${beacon.by}`;
  } else {
    byId('last-signal').textContent = 'Подойди к маяку и отправь сигнал.';
  }
}

function showStrike({ attackerId, targetId, knockout }) {
  const attacker = drawnPlayers.get(attackerId);
  const target = drawnPlayers.get(targetId);
  const now = performance.now();
  if (attacker) attacker.strikeAt = now;
  if (target) target.hitAt = now;

  if (targetId === playerId && knockout) {
    clearControls();
    showFeedback('Нокаут. Возрождение через 2 секунды.');
  } else if (attackerId === playerId) {
    if (knockout) showFeedback('Нокаут! Соперник скоро вернётся в игру.');
    else if (!target) showFeedback('Подойди ближе к сопернику.');
    else feedback.hidden = true;
  }
}

function resetRoom() {
  playerId = undefined;
  clearControls();
  showState({ players: [], beacon: { count: 0, by: null } });
  pulseAt = -Infinity;
  feedback.hidden = true;
}

function stopSession() {
  clearTimeout(reconnectTimer);
  session = undefined;
  const previous = socket;
  socket = undefined;
  previous?.close();
  resetRoom();
  joinForm.hidden = false;
  joinButton.disabled = false;
  roomPanel.hidden = true;
  leaveButton.hidden = true;
  byId('invite-feedback').hidden = true;
  byId('manual-invite').hidden = true;
  document.body.dataset.playing = 'false';
  setStatus('Вне комнаты');
}

function connect() {
  const url = new URL('./play', location.href);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const connection = new WebSocket(url);
  socket = connection;
  setStatus(session.joined ? 'Переподключение…' : 'Подключение…');

  connection.addEventListener('open', () => {
    if (socket !== connection) return;
    connection.send(JSON.stringify({ type: 'join', name: session.name, room: session.room }));
  });
  connection.addEventListener('message', (event) => {
    if (socket !== connection) return;
    const message = JSON.parse(event.data);
    if (message.type === 'error') {
      stopSession();
      joinError.textContent = message.message;
      joinError.hidden = false;
      return;
    }
    if (message.type === 'joined') {
      playerId = message.id;
      session.joined = true;
      joinForm.hidden = true;
      roomPanel.hidden = false;
      leaveButton.hidden = false;
      document.body.dataset.playing = 'true';
      byId('room-label').textContent = session.room;
      history.replaceState(null, '', roomUrl(session.room));
      setStatus('На связи', true);
    }
    if (message.type === 'state') showState(message);
    if (message.type === 'strike') showStrike(message);
  });
  connection.addEventListener('close', () => {
    if (socket !== connection) return;
    if (!session.joined) {
      stopSession();
      joinError.textContent = 'Сервер недоступен. Попробуй войти снова.';
      joinError.hidden = false;
      return;
    }
    resetRoom();
    setStatus('Переподключение…');
    reconnectTimer = setTimeout(connect, 1500);
  });
}

joinForm.addEventListener('submit', (event) => {
  event.preventDefault();
  if (session) return;
  joinError.hidden = true;
  const name = nameInput.value.trim();
  const room = roomInput.value.trim().toLowerCase();
  if (!name || !roomCode.test(room)) {
    joinError.textContent = 'Введи имя и код из 3–24 латинских букв, цифр или дефисов.';
    joinError.hidden = false;
    return;
  }
  session = { name, room, joined: false };
  joinButton.disabled = true;
  connect();
});

leaveButton.addEventListener('click', () => {
  stopSession();
  nameInput.focus();
});

byId('invite').addEventListener('click', async () => {
  const url = roomUrl(session.room);
  const result = byId('invite-feedback');
  try {
    await navigator.clipboard.writeText(url);
    result.textContent = 'Ссылка скопирована.';
    result.hidden = false;
  } catch {
    const input = byId('invite-url');
    input.value = url;
    byId('manual-invite').hidden = false;
    input.focus();
    input.select();
  }
});

function send(message) {
  if (playerId && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function sendMovement() {
  const directions = new Set(controls.values());
  send({
    type: 'move',
    dx: Number(directions.has('right')) - Number(directions.has('left')),
    dy: Number(directions.has('down')) - Number(directions.has('up')),
  });
}

function clearControls() {
  controls.clear();
  document.querySelectorAll('.pad button').forEach((button) => button.setAttribute('aria-pressed', 'false'));
  sendMovement();
}

function pulse() {
  const self = drawnPlayers.get(playerId);
  if (!self?.target.hp) return;
  if (!nearBeacon(self.target)) {
    showFeedback('Подойди ближе к маяку.');
    return;
  }
  feedback.hidden = true;
  send({ type: 'pulse' });
}

function attack() {
  const self = drawnPlayers.get(playerId)?.target;
  if (self?.hp && !self.protected) send({ type: 'strike' });
}

window.addEventListener('keydown', (event) => {
  if (!playerId || event.ctrlKey || event.altKey || event.metaKey ||
      event.target instanceof HTMLInputElement) return;
  const direction = keyDirections[event.code];
  if (!direction && event.code !== 'KeyE' && event.code !== 'KeyF') return;
  event.preventDefault();
  if (event.repeat) return;
  if (direction) {
    controls.set(event.code, direction);
    sendMovement();
  } else if (event.code === 'KeyF') attack();
  else pulse();
});

window.addEventListener('keyup', (event) => {
  if (controls.delete(event.code)) sendMovement();
});
window.addEventListener('blur', clearControls);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) clearControls();
});
setInterval(() => {
  if (controls.size) sendMovement();
}, 100);

for (const button of document.querySelectorAll('.pad button')) {
  button.setAttribute('aria-pressed', 'false');
  button.addEventListener('pointerdown', (event) => {
    if (!playerId || event.button !== 0) return;
    button.setPointerCapture(event.pointerId);
    button.setAttribute('aria-pressed', 'true');
    controls.set(event.pointerId, button.dataset.direction);
    sendMovement();
  });
  button.addEventListener('lostpointercapture', (event) => {
    button.setAttribute('aria-pressed', 'false');
    if (controls.delete(event.pointerId)) sendMovement();
  });
}
pulseButton.addEventListener('click', pulse);
strikeButton.addEventListener('click', attack);
pulseButton.disabled = true;
strikeButton.disabled = true;

function circle(x, y, radius, fill, stroke) {
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.stroke();
  }
}

function drawArena(labelSize) {
  const { width, height, beacon: point } = world;
  ctx.fillStyle = '#12201f';
  ctx.fillRect(0, 0, width, height);
  ctx.lineWidth = 1;
  ctx.strokeStyle = '#203331';
  ctx.beginPath();
  for (let x = .5; x < width; x += 28) {
    ctx.moveTo(x, 0); ctx.lineTo(x, height);
  }
  for (let y = .5; y < height; y += 28) {
    ctx.moveTo(0, y); ctx.lineTo(width, y);
  }
  ctx.stroke();
  ctx.strokeStyle = '#47645d';
  ctx.strokeRect(16.5, 16.5, width - 33, height - 33);
  ctx.setLineDash([6, 6]);
  const local = drawnPlayers.get(playerId);
  const ready = local && nearBeacon(local.target);
  circle(point.x, point.y, point.range, '#17403b55', ready ? '#89e7c2' : '#4e7169');
  ctx.setLineDash([]);
  circle(point.x, point.y, 36, '#172d29', '#4e7169');
  circle(point.x, point.y, 14, beacon.count ? '#89e7c2' : '#50746a', '#c4f6e4');
  ctx.textAlign = 'center';
  ctx.font = `600 ${labelSize}px system-ui`;
  ctx.fillStyle = '#b5c9c4';
  ctx.fillText('Маяк', point.x, point.y + 61);
}

let lastFrame = 0;
let labelSize = 17;
new ResizeObserver(([entry]) => {
  labelSize = Math.max(17, 12 * world.width / entry.contentRect.width);
}).observe(canvas);

function frame(time) {
  const elapsed = Math.min(50, time - lastFrame);
  lastFrame = time;
  drawArena(labelSize);
  const progress = (time - pulseAt) / 700;
  if (progress < 1) {
    const { x, y } = world.beacon;
    ctx.lineWidth = 3;
    ctx.globalAlpha = 1 - progress;
    circle(x, y, 16 + 125 * progress, null, '#89e7c2');
    ctx.globalAlpha = 1;
  }

  const blend = 1 - Math.exp(-elapsed / 34);
  for (const [id, player] of drawnPlayers) {
    player.x += (player.target.x - player.x) * blend;
    player.y += (player.target.y - player.y) * blend;
    const { x, y, target } = player;
    const swing = (time - (player.strikeAt ?? -Infinity)) / 250;
    const hit = time - (player.hitAt ?? -Infinity) < 160;
    ctx.lineWidth = 2;
    if (swing < 1) {
      ctx.globalAlpha = 1 - swing;
      circle(x, y, world.playerRadius + (world.combat.reach - world.playerRadius) * swing, null, '#ffad95');
      ctx.globalAlpha = 1;
    }
    if (target.protected) circle(x, y, world.playerRadius + 9, null, '#76cde7');
    ctx.globalAlpha = target.hp ? 1 : .35;
    if (id === playerId) circle(x, y, world.playerRadius + 5, null, '#eafbf3');
    circle(x, y, world.playerRadius, hit ? '#fff1ec' : target.color, '#12201f');
    ctx.globalAlpha = 1;
    const barY = y > world.height - 30 ? y - 25 : y + 23;
    for (let i = 0; i < world.combat.maxHealth; i++) {
      ctx.fillStyle = i < target.hp ? '#ffad95' : '#4b3935';
      ctx.fillRect(x - 16 + i * 11, barY, 10, 4);
    }
  }
  ctx.font = `700 ${labelSize}px system-ui`;
  for (const { x, y, target } of drawnPlayers.values()) {
    const maxWidth = 220;
    const labelWidth = Math.min(maxWidth, ctx.measureText(target.name).width);
    const labelX = Math.max(labelWidth / 2 + 5, Math.min(world.width - labelWidth / 2 - 5, x));
    let labelY = y - 25;
    if (y < labelSize + 26) labelY = y + 29 + labelSize;
    if (y > world.height - 30) labelY = y - 31;
    ctx.lineWidth = 4;
    ctx.strokeStyle = '#101818';
    ctx.strokeText(target.name, labelX, labelY, maxWidth);
    ctx.fillStyle = '#f2f8f6';
    ctx.fillText(target.name, labelX, labelY, maxWidth);
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
