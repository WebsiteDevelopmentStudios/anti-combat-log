# Anti Combat Log (Minecraft Bedrock)

A stable-Script-API Behavior Pack for Bedrock Dedicated Servers and worlds. It provides a 30-second PvP combat tag, chat-only combat notifications, anti-teleport enforcement, combat Elytra removal, and a persistent combat-logging death penalty.

## Included files

- `behavior_pack/manifest.json` — Behavior Pack and stable `@minecraft/server` 1.15.0 dependency.
- `behavior_pack/scripts/main.js` — all gameplay logic.
- `behavior_pack/pack_icon.png` — diamond sword pack icon (included in the downloadable add-on).

## Install

1. Download the latest release ZIP and extract it.
2. Open the extracted ZIP's `anti-combat-log.mcaddon` file with Minecraft, or rename the `.mcaddon` to `.zip` and extract it into your Minecraft `development_behavior_packs` folder.
3. In your world settings, enable **Anti Combat Log** under Behavior Packs.
4. Join the world and test PvP between two players.

No Beta APIs or experimental toggles are required. The world must be running a Bedrock version that supports stable `@minecraft/server` 1.15.0.

## Behavior notes

- The first PvP hit starts a 30-second combat tag and sends one chat message. Further PvP hits reset the timer without repeating the message.
- When 30 seconds pass after the last PvP hit, the player receives a chat message saying they are safe to log out.
- **No action-bar text, countdown, or “In Combat: False” status is displayed.**
- Only player-vs-player damage refreshes the 30-second timer. Mob/environmental damage does not refresh it.
- A combat teleport is blocked if the dimension changes or the player moves more than 6 blocks between script ticks. This intentionally uses the requested single-tick threshold.
- Elytra are returned to inventory, or dropped if the inventory has no free slot.
- Combat-logger IDs are stored in a world dynamic property so the penalty survives server restarts. Active combat expiry times are persisted across server restarts.
