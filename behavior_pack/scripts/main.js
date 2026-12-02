import { EquipmentSlot, system, world } from "@minecraft/server";

const COMBAT_DURATION_MS = 30_000;
const TELEPORT_DISTANCE_SQUARED = 6 * 6;
const COMBAT_LOG_PROPERTY = "acl:combat_loggers";
const COMBAT_STATE_PROPERTY = "acl:combat_state";

// Persist absolute expiry times so active tags survive server restarts.
const combatExpiresAt = new Map();
const lastSafePosition = new Map();

function isPlayer(entity) {
  try {
    return entity?.typeId === "minecraft:player";
  } catch {
    return false;
  }
}

function loadCombatState() {
  try {
    const raw = world.getDynamicProperty(COMBAT_STATE_PROPERTY);
    if (typeof raw !== "string" || raw.length === 0) return;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;

    const now = Date.now();
    for (const [playerId, expiry] of Object.entries(parsed)) {
      if (typeof expiry === "number" && expiry > now) {
        combatExpiresAt.set(playerId, expiry);
      }
    }
  } catch {
    // A missing or malformed property means no persisted combat tags.
  }
}

function saveCombatState() {
  const now = Date.now();
  const state = {};
  for (const [playerId, expiry] of combatExpiresAt) {
    if (expiry > now) state[playerId] = expiry;
  }
  world.setDynamicProperty(COMBAT_STATE_PROPERTY, JSON.stringify(state));
}

function remainingTicks(playerId) {
  const expiresAt = combatExpiresAt.get(playerId);
  if (expiresAt === undefined) return 0;
  return Math.max(0, Math.ceil((expiresAt - Date.now()) / 50));
}

function clearCombat(playerId) {
  combatExpiresAt.delete(playerId);
  saveCombatState();
}

function tagInCombat(player) {
  if (!isPlayer(player)) return;
  combatExpiresAt.set(player.id, Date.now() + COMBAT_DURATION_MS);
  saveCombatState();
}

function readCombatLoggers() {
  try {
    const raw = world.getDynamicProperty(COMBAT_LOG_PROPERTY);
    if (typeof raw !== "string" || raw.length === 0) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((id) => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function writeCombatLoggers(ids) {
  world.setDynamicProperty(COMBAT_LOG_PROPERTY, JSON.stringify([...new Set(ids)]));
}

function markCombatLogger(playerId) {
  const ids = readCombatLoggers();
  if (!ids.includes(playerId)) ids.push(playerId);
  writeCombatLoggers(ids);
}

function clearCombatLogger(playerId) {
  const ids = readCombatLoggers();
  const next = ids.filter((id) => id !== playerId);
  if (next.length !== ids.length) writeCombatLoggers(next);
}

function getPvPAttacker(damagingEntity) {
  if (isPlayer(damagingEntity)) return damagingEntity;

  // Projectile damage is PvP when the projectile owner is a player.
  try {
    const projectile = damagingEntity?.getComponent("minecraft:projectile");
    const owner = projectile?.owner;
    if (isPlayer(owner)) return owner;
  } catch {
    // Not every damage source is a projectile.
  }
  return undefined;
}

world.afterEvents.entityHurt.subscribe((event) => {
  const victim = event.hurtEntity;
  if (!isPlayer(victim)) return;

  const attacker = getPvPAttacker(event.damageSource?.damagingEntity);
  if (!attacker) return;

  tagInCombat(attacker);
  tagInCombat(victim);
});

function rememberSafePosition(player) {
  const location = player.location;
  lastSafePosition.set(player.id, {
    location: { x: location.x, y: location.y, z: location.z },
    dimension: player.dimension,
  });
}

function distanceSquared(a, b) {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  const dz = a.z - b.z;
  return dx * dx + dy * dy + dz * dz;
}

function enforceAntiTeleport(player, safePosition) {
  if (!safePosition || remainingTicks(player.id) <= 0) return false;

  try {
    const current = player.location;
    const dimensionChanged = player.dimension.id !== safePosition.dimension.id;
    const movedTooFar = distanceSquared(current, safePosition.location) > TELEPORT_DISTANCE_SQUARED;
    if (!dimensionChanged && !movedTooFar) return false;

    try {
      player.teleport(safePosition.location, {
        dimension: safePosition.dimension,
        checkForBlocks: false,
      });
      player.clearVelocity();
      player.sendMessage("§cYou cannot teleport while in combat!");
    } catch {
      // Keep the old safe position even if the teleport-back operation fails.
    }
    return true;
  } catch {
    // Ignore entities that became invalid while processing this tick.
    return false;
  }
}

function enforceNoElytra(player) {
  if (remainingTicks(player.id) <= 0) return;

  try {
    const equippable = player.getComponent("minecraft:equippable");
    const chestItem = equippable?.getEquipment(EquipmentSlot.Chest);
    if (!chestItem || chestItem.typeId !== "minecraft:elytra") return;

    const elytra = chestItem.clone();
    equippable.setEquipment(EquipmentSlot.Chest, undefined);

    const inventory = player.getComponent("minecraft:inventory")?.container;
    if (inventory && inventory.emptySlotsCount > 0) {
      const remainder = inventory.addItem(elytra);
      if (remainder) player.dimension.spawnItem(remainder, player.location);
    } else {
      player.dimension.spawnItem(elytra, player.location);
    }

    player.sendMessage("§cElytra cannot be worn in combat!");
  } catch {
    // Inventory/equipment may be unavailable during death or disconnect.
  }
}

function updateCombatDisplay(player) {
  const ticks = remainingTicks(player.id);
  if (ticks <= 0) {
    if (combatExpiresAt.has(player.id)) {
      clearCombat(player.id);
      try {
        player.sendMessage("§aYou are no longer in combat.");
      } catch {
        // Player may have disconnected.
      }
    }
    try {
      player.onScreenDisplay.setActionBar("§aIn Combat: False");
    } catch {
      // Ignore invalid players.
    }
    return;
  }

  try {
    player.onScreenDisplay.setActionBar(`§cIn Combat: ${(ticks / 20).toFixed(1)}s`);
  } catch {
    // Ignore invalid players.
  }
}

system.runInterval(() => {
  for (const player of world.getAllPlayers()) {
    try {
      updateCombatDisplay(player);

      const safePosition = lastSafePosition.get(player.id);
      const wasBlocked = enforceAntiTeleport(player, safePosition);
      if (!safePosition || !wasBlocked) {
        // Never replace the safe position with a blocked teleport destination.
        rememberSafePosition(player);
      }

      enforceNoElytra(player);
    } catch {
      // One invalid player must not interrupt processing for others.
    }
  }
}, 1);

world.afterEvents.playerSpawn.subscribe((event) => {
  const player = event.player;
  if (!isPlayer(player)) return;

  if (!event.initialSpawn) {
    // A death/respawn clears combat, preventing anti-TP on respawn.
    clearCombat(player.id);
    rememberSafePosition(player);
    return;
  }

  if (readCombatLoggers().includes(player.id)) {
    clearCombatLogger(player.id);
    clearCombat(player.id);
    try {
      player.sendMessage("§cYou died because you logged out in combat!");
      player.kill();
    } catch {
      // The combat-log marker is cleared even if the player becomes invalid.
    }
    return;
  }

  // Restore a still-active timer after a clean reconnect or server restart.
  if (remainingTicks(player.id) <= 0 && combatExpiresAt.has(player.id)) {
    clearCombat(player.id);
  }
  rememberSafePosition(player);
});

world.afterEvents.entityDie.subscribe((event) => {
  const deadEntity = event.deadEntity;
  if (!isPlayer(deadEntity)) return;
  clearCombat(deadEntity.id);
  lastSafePosition.delete(deadEntity.id);
});

world.afterEvents.playerLeave.subscribe((event) => {
  const playerId = event.playerId;
  if (remainingTicks(playerId) > 0) {
    markCombatLogger(playerId);
    world.sendMessage(`§c${event.playerName} logged out during combat!`);
  }
  clearCombat(playerId);
  lastSafePosition.delete(playerId);
});

loadCombatState();
