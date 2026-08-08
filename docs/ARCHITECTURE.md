# whats-mcp — Architecture

Design decisions, protocol notes, and upgrade paths. Read this before
modifying the server.

## Stack

| Layer | Choice | Why |
|---|---|---|
| WhatsApp protocol | `@whiskeysockets/baileys` **6.7.24 (pinned)** | Pure WebSocket implementation of the WhatsApp Web multi-device protocol. No browser. **Pinned deliberately**: npm `latest` currently points at `7.0.0-rc14` (a release candidate with breaking changes — see Upgrade paths). |
| MCP | `@modelcontextprotocol/sdk` ^1.30, stdio transport | Official SDK, works fully in plain ESM JS. |
| Validation | `zod` ^3.25 | Input schemas for every tool. |
| QR rendering | `qrcode-terminal` | ASCII QR returned *inside tool results* — never printed to stdout. |
| Logging | `pino` → **stderr only** | stdout is exclusively JSON-RPC (MCP stdio); any stray stdout corrupts the protocol. |

## Runtime flow

```
src/index.js
  ├─ reads env (WHATSAPP_AUTH_DIR, WHATSAPP_LOG_LEVEL, WHATSAPP_MARK_ONLINE)
  ├─ new WhatsAppClient()          ── src/whatsapp.js
  │    └─ start() → connect()      ── makeWASocket + events
  │         ├─ connection.update   ── qr / open / close(+reconnect w/ backoff)
  │         ├─ creds.update        ── saveCreds → auth_info/ (persistence)
  │         ├─ messaging-history.set, contacts.*, chats.update
  │         └─ messages.upsert     ── 'notify' → in-memory buffer + unread counts
  ├─ buildServer(client)           ── src/server.js (13 MCP tools)
  └─ StdioServerTransport          ── JSON-RPC over stdin/stdout
```

## Key design decisions

### 1. No external store
Baileys 6.7.24 no longer ships `makeInMemoryStore` (moved out of the
package). Instead of adding `@whiskeysockets/baileys-store`, the client keeps
its own lightweight indexes built from protocol events:

- `contacts: Map<jid, Contact>` ← `messaging-history.set` + `contacts.upsert/update`
- `chats: Map<jid, {unreadCount, lastMessage}>` ← history sync + `chats.update`
- `buffer: Message[]` (cap 1000) ← `messages.upsert` (type `notify` only)
- `lastKeys: Map<jid, WAMessageKey>` ← needed for `readMessages`

Zero extra deps, trivially debuggable, and the buffer doubles as the
"received since server start" window for `read_chat`.

### 2. Stdio hygiene (the #1 MCP pitfall)
MCP stdio servers speak JSON-RPC on **stdout**. Anything else on stdout
corrupts every client. Enforced here by:
- pino logger pinned to fd 2 (`pino.destination(2)`)
- QR rendered via `qrcode-terminal`'s callback form into a string, returned as
  tool data (raw + ASCII) — never printed
- no `console.log` anywhere in `src/`

### 3. Auth persistence
`useMultiFileAuthState(authDir)` + `creds.update → saveCreds` on every event.
This is the single most important line for "link once, stay linked": message
key rotations fire `creds.update` constantly, and skipping `saveCreds` is the
classic "works once, then logged out" bug.

`makeCacheableSignalKeyStore` wraps **only the keys half** of the state in
6.7.24 — passing it the whole state object crashes with
`Cannot read properties of undefined (reading 'me')`. Correct shape:

```js
auth: {
  creds: state.creds,
  keys: makeCacheableSignalKeyStore(state.keys, logger),
}
```

### 4. Reconnect semantics
Baileys does **not** auto-reconnect. `connection.update` with
`connection: 'close'` → exponential backoff (1s → 30s cap) → `connect()` again
(which re-runs `useMultiFileAuthState`, so valid creds resume silently).
The **only** terminal condition is `DisconnectReason.loggedOut` (HTTP 401) —
a user logout on the phone, `logout()` from another device, or a ban. On
logout we stop reconnecting and wait for a fresh QR scan. We deliberately do
**not** delete the auth folder on logout (so the user can choose to re-link or
clear it manually).

### 5. JID resolution
Every `contact` argument resolves in order:
1. Already a JID (`@s.whatsapp.net`, `@g.us`, `@broadcast`, `@lid`) → normalize
2. Digits (7–15) → `sock.onWhatsApp(number)` → authoritative existence check
3. Name → substring match over the contacts index (rejects ambiguous matches)

This lives in the client (`resolveJid`) so all send/read tools share it.
Note for v7 (below): WhatsApp's LID migration means phone JIDs can become
unstable; wappmcp-style projects ship explicit LID lookup tools for that.

### 6. Calls — what the protocol actually allows
Verified against the 6.7.24 type surface (`AnyMessageContent`, `WAMessage`,
`WebMessageInfo.StubType`):

- **Place calls: impossible.** No send-side call content exists; missed-call
  bubbles (`CALL_MISSED_VOICE/VIDEO` stubs) are inbound-only server constructs.
- **Receive call events: possible.** `sock.ev.on('call')` → `WACallEvent[]`
  with `offer/ringing/accept/reject/timeout/terminate` + `isVideo`.
- **Reject a call: possible.** `sock.rejectCall(id, from)`.

`whatsapp_call` is therefore an honest explainer tool rather than a fake
"video call" that would fail at runtime. The docs and tool description state
the limitation explicitly — a tool that pretends to call and then errors is
worse than one that explains.

### 7. Unread tracking
WhatsApp doesn't send a per-message `unread` flag. Two signals are combined:
- `chats.update` / history sync → `unreadCount` per chat (authoritative)
- `messages.upsert` (type `notify`, not fromMe) → increment our own counter
  and append to the buffer

`read_unread` reports chats with `unreadCount > 0` plus the buffered messages
for each; `mark_read` zeroes the counter and sends real read receipts via
`sock.readMessages([...keys])` (respects read-receipt privacy automatically).

## Environment

| Var | Default | Notes |
|---|---|---|
| `WHATSAPP_AUTH_DIR` | `./auth_info` | Session credentials — never commit |
| `WHATSAPP_LOG_LEVEL` | `warn` | stderr only |
| `WHATSAPP_MARK_ONLINE` | `true` | `false` keeps phone push notifications alive |
| `WHATSAPP_CONNECT_TIMEOUT` | `30` | s, for `ensureOpen()` |

## Upgrade paths

### Baileys v7 (`7.0.0-rc14`, currently npm `latest`)
Breaking changes to plan for if we ever move:
- ESM-only (we're already ESM — fine)
- LID JIDs by default: `Contact.id`/`.phoneNumber`/`.lid` replace
  `jid`/`lid`; message keys gain `remoteJidAlt`/`participantAlt`
- `.create()` factory replaces the old export style; `printQRInTerminal`
  removed (we already listen for `qr` ourselves — no impact)
- Stops sending delivery ACKs (anti-ban measure)
- **Adds `createCallLink('video'|'audio')`** → the "send a call link" feature
  for `whatsapp_call`. When we upgrade, wire the returned token into
  `sendMessage` so the agent can genuinely hand out call links.

### Media download
`read_chat` extracts text/captions/file names only. Natural next step:
`download_media` tool that fetches the media blob via
`downloadMediaMessage` and returns a local path.

### Full-history search
`search_messages` across history would need a message store (better-sqlite3
or `node:sqlite` — requires Node ≥22.5 with the experimental flag).

## Testing

`npm run smoke` spawns the real server as a child process over stdio, uses
the official SDK client to list tools and call `get_status` / `get_qr`, and
asserts failure modes (unlinked send → clean error). Exit code 0 = pass.

## Security notes

- `auth_info/` contains full account credentials (signal keys, tokens) —
  it is git-ignored; keep the folder private.
- MCP clients (Hermes) filter env vars passed to stdio servers — secrets must
  be explicitly added via the server's `env` config.
- Ban risk: unofficial client. Human volumes only.
- `markOnlineOnConnect: true` suppresses phone notifications while linked —
  flip `WHATSAPP_MARK_ONLINE=false` if you need the phone to keep notifying.
