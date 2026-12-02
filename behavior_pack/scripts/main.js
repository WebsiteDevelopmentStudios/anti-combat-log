import { EquipmentSlot, system, world } from "@minecraft/server";

const COMBAT_TICKS = 30 * 20;
const TELEPORT_DISTANCE_SQUARED = 6 * 6;
const COMBAT_LOG_PROPERTY = "acl:combat_loggers";

// Expiration tick per player ID. A PvP hit refreshes both participants to 600 ticks.
const combatExpiresAt = new Map();

// Last valid position is deliberately not advanced to a blocked teleport destination.
const lastSafePosition = new Map();

function isPlayer(entity) {
  try {
    return entity?.typeId === "minecraft:player";
  } catch {
    return false;
  }
}

function remainingTicks(playerId) {
  const expiresAt = combatExpiresAt.get(playerId);
  if (expiresAt === undefined) return 0;
  return Math.max(0, expiresAt - system.currentTick);
}

function tagInCombat(player) {
  if (!isPlayer(player)) return;
  combatExpiresAt.set(player.id, system.currentTick + COMBAT_TICKS);
}

function readCombatLoggers() {
  const raw = world.getDynamicProperty(COMBAT_LOG_PROPERTY);
  if (typeof raw !== "string" || raw.length === 0) return [];
  try {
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

  // Resolve projectile owners too, so player-fired arrows/tridents count as PvP.
  try {
    const projectile = damagingEntity?.getComponent("minecraft:projectile");
    const owner = projectile?.owner;
    if (isPlayer(owner)) return owner;
  } catch {
    // Some damage sources are not entities with projectile components.
  }
  return undefined;
}

world.afterEvents.entityHurt.subscribe((event) => {
  const victim = event.hurtEntity;
  if (!isPlayer(victim)) return;

  const attacker = getPvPAttacker(event.damageSource?.damagingEntity);
  if (!attacker) {
    // Environmental and mob damage never refreshes a combat timer.
    return;
  }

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

  let teleported = false;
  try {
    const current = player.location;
    const dimensionChanged = player.dimension.id !== safePosition.dimension.id;
    const movedTooFar = distanceSquared(current, safePosition.location) > TELEPORT_DISTANCE_SQUARED;
    teleported = dimensionChanged || movedTooFar;
  } catch {
    return false;
  }

  if (!teleported) return false;

  try {
    player.teleport(safePosition.location, {
      dimension: safePosition.dimension,
      checkForBlocks: false,
    });
    player.clearVelocity();
    player.sendMessage("§cYou cannot teleport while in combat!");
  } catch {
    // Ignore entities that became invalid while the tick was being processed.
  }
  return true;
}

function enforceNoElytra(player) {
  if (remainingTicks(player.id) <= 0) return;

  try {
    const equippable = player.getComponent("minecraft:equippable");
    const chestItem = equippable?.getEquipment(EquipmentSlot.Chest);
    if (!chestItem || chestItem.typeId !== "minecraft:elytra") return;

    // Clone before unequipping so all item data is preserved.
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
    // Inventory/equipment can become unavailable during death or disconnect.
  }
}

function updateCombatDisplay(player) {
  const ticks = remainingTicks(player.id);
  if (ticks <= 0) {
    if (combatExpiresAt.has(player.id)) {
      combatExpiresAt.delete(player.id);
      try {
        player.sendMessage("§aYou are no longer in combat.");
      } catch {
        // Player may have disconnected between the tick and this notification.
      }
    }
    try {
      player.onScreenDisplay.setActionBar("§aIn Combat: False");
    } catch {
      // Ignore invalid players.
    }
    return;
  }

  const seconds = (ticks / 20).toFixed(1);
  try {
    player.onScreenDisplay.setActionBar(`§cIn Combat: ${seconds}s`);
  } catch {
    // Ignore invalid players.
  }
}

// Run every tick so the timer, teleport guard, and equipment restriction stay live.
system.runInterval(() => {
  for (const player of world.getAllPlayers()) {
    try {
      updateCombatDisplay(player);

      const safePosition = lastSafePosition.get(player.id);
      const wasBlocked = enforceAntiTeleport(player, safePosition);
      if (!safePosition) {
        rememberSafePosition(player);
      } else if (!wasBlocked) {
        // Update after normal movement. A blocked destination is never recorded.
        rememberSafePosition(player);
      }

      enforceNoElytra(player);
    } catch {
      // One invalid player must not stop processing the remaining players.
    }
  }
}, 1);

world.afterEvents.playerSpawn.subscribe((event) => {
  const player = event.player;
  if (!isPlayer(player)) return;

  // A normal death/respawn must not carry a combat tag or stale pre-death position.
  if (!event.initialSpawn) {
    combatExpiresAt.delete(player.id);
    rememberSafePosition(player);
    return;
  }

  const loggers = readCombatLoggers();
  if (loggers.includes(player.id)) {
    clearCombatLogger(player.id);
    combatExpiresAt.delete(player.id);
    try {
      player.sendMessage("§cYou died because you logged out in combat!");
      player.kill();
    } catch {
      // The flag is cleared even if the player entity becomes invalid.
    }
    return;
  }

  combatExpiresAt.delete(player.id);
  rememberSafePosition(player);
});

world.afterEvents.entityDie.subscribe((event) => {
  const deadEntity = event.deadEntity;
  if (!isPlayer(deadEntity)) return;
  combatExpiresAt.delete(deadEntity.id);
  lastSafePosition.delete(deadEntity.id);
});

// The after-event exposes playerId/playerName and runs after the player has left.
world.afterEvents.playerLeave.subscribe((event) => {
  const playerId = event.playerId;
  if (remainingTicks(playerId) > 0) {
    markCombatLogger(playerId);
    world.sendMessage(`§c${event.playerName} logged out during combat!`);
  }
  combatExpiresAt.delete(playerId);
  lastSafePosition.delete(playerId);
});
