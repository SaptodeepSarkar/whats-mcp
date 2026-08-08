# AGENTS.md — whats-mcp contributor conventions

Durable reference for AI agents and humans working on this repo.

## Hard rules

1. **Never write to stdout from `src/`.** stdout is MCP JSON-RPC. Logs → stderr
   only (pino is already pinned to fd 2). QR render via callback form, return
   as data.
2. **Never commit `auth_info/`, `.env`, `node_modules/`** — .gitignore covers
   them; double-check `git status` before pushing.
3. **Pin Baileys.** `package.json` has `@whiskeysockets/baileys: 6.7.24`
   (exact). Do not float to `latest` (currently a v7 RC). See
   `docs/ARCHITECTURE.md → Upgrade paths` for the v7 checklist.
4. **`makeCacheableSignalKeyStore` wraps keys only** — pass
   `{ creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) }`.
   Passing the whole state crashes with `reading 'me'`.
5. **Reconnect except on `loggedOut`.** Only `DisconnectReason.loggedOut`
   stops the client; everything else backoffs and reconnects.
6. **`stop()` must NEVER call `sock.logout()`** — that unlinks the device from
   the account and forces a re-scan. Clean stops only `sock.end()`; the
   session in `auth_info/` must survive restarts (regression-tested in smoke).
7. **`contact` arguments resolve JID → digits(onWhatsApp) → name** via
   `client.resolveJid` — never write ad-hoc resolution in tools.
8. **Baileys 6.7.24 has NO `fetchContacts()`/`fetchChats()`** (verified in the
   installed lib). The contacts/chats index is seeded ONLY from socket events
   (`messaging-history.set`, `contacts.upsert/update`, `chats.update`) and
   persisted to `auth_dir/contacts.json` + `auth_dir/chats.json` (chat index +
   last-message keys, needed for read receipts). The phone pushes a full
   history sync only to a freshly-linked device — reconnects may get nothing,
   so the indexes must always be rebuilt from disk on start. History-sync
   `messages` (flat, reverse-chron) are ingested for their newest key per chat
   so `mark_all_read` can act even on chats whose sync omitted `lastMessage`.
9. **Unread messages are persisted** to `auth_dir/unread.json` (debounced
   writes) so the daemon can restart (systemd, boot) without losing what it
   tracked. `markRead` clears the JID's entries and re-saves; `markAllRead`
   sends one batched `readMessages` for every tracked key and zeroes all
   unread state.
10. **Daemon mode** (`WHATSAPP_MCP_PORT`): StreamableHTTP on 127.0.0.1, one
    session at a time. A POST without `Mcp-Session-Id` always tears down any
    stale transport and starts a fresh server+transport (the SDK rejects
    initialize on an already-initialized transport with 400). DELETE ends the
    session. Hermes connects via `url:` — it must NOT spawn a second instance
    (the single-instance lock would kill it).

## Versioning / commits

- Commit messages follow `vX.Y.Z:summary` (e.g. `v0.2.0:core client`).
- Bump `package.json` version to match. Tools report the server version.
- Run `npm run smoke` before every commit; it must exit 0.

## Where things live

- `src/whatsapp.js` — protocol client (QR, auth, reconnect, indexes, JID
  resolution, send/read/call primitives)
- `src/server.js` — MCP tool definitions (zod schemas, `wrap()` convention:
  `{ content: [text JSON], structuredContent: data }`)
- `src/index.js` — env wiring, single-instance lock, stdio mode (default) +
  daemon mode (`WHATSAPP_MCP_PORT`, StreamableHTTP for systemd/Hermes)
- `scripts/smoke-test.mjs` — end-to-end stdio + daemon test (add assertions
  here when adding tools)

## Adding a tool checklist

1. Add the primitive to `WhatsAppClient` (or reuse `resolveJid`/`ensureOpen`).
2. Register in `src/server.js` with a zod `inputSchema`, a description that
   states failure modes, and `wrap(handler)`.
3. Add a smoke assertion in `scripts/smoke-test.mjs` (tool exists; happy-path
   shape; error path).
4. Update README tool reference + this file if conventions changed.
5. `npm run smoke` → green → commit `vX.Y.Z:...` → push.
