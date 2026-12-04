export const world = {
  width: 840,
  height: 480,
  playerRadius: 16,
  beacon: { x: 420, y: 240, range: 88 },
  combat: { maxHealth: 3, reach: 58, cooldown: 500, respawnDelay: 2000, protection: 1200 },
};

export const roomCode = /^[a-z0-9-]{3,24}$/;

export function nearBeacon(player) {
  const { x, y, range } = world.beacon;
  return Math.hypot(player.x - x, player.y - y) <= range;
}
