// whats-mcp — WhatsApp linked-device client wrapper (Baileys 6.7.24)
// Handles: QR linking, persistent auth, auto-reconnect, contacts/chats index,
// incoming-message buffer, call events. NEVER writes to stdout (MCP stdio
// protocol owns it) — all logging goes to stderr.
import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  jidNormalizedUser,
} from '@whiskeysockets/baileys'
import pino from 'pino'
import qrcode from 'qrcode-terminal'
import { writeFileSync, readFileSync, readdirSync, unlinkSync, existsSync } from 'node:fs'
import path from 'node:path'

const MAX_BUFFER = 1000
const MAX_UNREAD = 500 // persisted unread messages kept in auth_dir/unread.json
const MAX_BACKOFF_MS = 30000
const QR_TTL_SECONDS = 60 // first QR lives ~60s, subsequent ~20s (Baileys default)

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function extractText(m) {
  const c = m?.message
  if (!c) return ''
  if (c.conversation) return c.conversation
  if (c.extendedTextMessage?.text) return c.extendedTextMessage.text
  if (c.imageMessage?.caption) return `[image] ${c.imageMessage.caption}`
  if (c.videoMessage?.caption) return `[video] ${c.videoMessage.caption}`
  if (c.audioMessage) return '[voice message]'
  if (c.pttMessage) return '[voice note]'
  if (c.documentMessage) return `[document] ${c.documentMessage.fileName ?? ''}`
  if (c.stickerMessage) return '[sticker]'
  if (c.contactMessage) return `[contact] ${c.contactMessage.displayName ?? ''}`
  if (c.locationMessage) return '[location]'
  if (c.reactionMessage) return '[reaction]'
  if (c.pollCreationMessage) return `[poll] ${c.pollCreationMessage.name ?? ''}`
  if (c.protocolMessage) return '[protocol/system message]'
  return '[message]'
}

function tsToIso(ts) {
  if (!ts) return null
  const d = ts instanceof Date ? ts : new Date(Number(ts) * 1000)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

// ---------------------------------------------------------------------------
// client
// ---------------------------------------------------------------------------

export class WhatsAppClient {
  constructor({ authDir = 'auth_info', logLevel = 'warn', markOnline = true } = {}) {
    this.authDir = authDir
    this.markOnline = markOnline
    this.logger = pino({ level: logLevel }, pino.destination(2)) // stderr only
    this.sock = null
    this.stopped = false
    this.backoff = 0

    // connection state
    this.connection = 'connecting' // connecting | open | close
    this.linked = false // valid creds present and session open
    this.phone = null // { id, number, name } of the linked account
    this.qr = null
    this.qrAt = null
    this.lastDisconnect = null
    this.lastUpdate = {}

    // indexes built from WhatsApp events (no external store needed)
    this.contacts = new Map() // jid -> Contact
    this.chats = new Map() // jid -> { unreadCount, lastMessage }
    this.lastKeys = new Map() // jid -> WAMessageKey of last message (for mark-read)
    this.buffer = [] // recent incoming 'notify' messages (newest last)
    this.calls = [] // recent WACallEvent[]
    this.unread = [] // unread incoming messages {jid,id,timestamp,text} — persisted to auth_dir/unread.json
    this.unreadSaveTimer = null
    this.loadUnread()
    this.contactsSaveTimer = null
    this.loadContacts()
    this.chatsSaveTimer = null
    this.loadChats()
  }

  // ---- lifecycle ----------------------------------------------------------

  async start() {
    this.stopped = false
    await this.connect()
  }

  async connect() {
    if (this.stopped) return
    try {
      const { state, saveCreds } = await useMultiFileAuthState(this.authDir)
      this.saveCreds = saveCreds
      const sock = makeWASocket({
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, this.logger),
        },
        logger: this.logger,
        markOnlineOnConnect: this.markOnline,
        syncFullHistory: true,
        browser: ['whats-mcp', 'Chrome', '22.0.1'], // name shown in phone's Linked Devices
      })
      this.sock = sock
      this.connection = 'connecting'
      this.wireEvents(sock, saveCreds)
    } catch (err) {
      this.logger.error({ err }, 'connect() failed')
      if (!this.stopped) {
        const delay = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** this.backoff++)
        setTimeout(() => this.connect(), delay)
      }
    }
  }

  async stop() {
    // NOTE: never call sock.logout() here — that UNLINKS the device from the
    // account and forces a re-scan. A clean stop must preserve the session:
    // just end the websocket; creds stay valid and reconnect on next start.
    this.stopped = true
    if (this.unreadSaveTimer) clearTimeout(this.unreadSaveTimer)
    this.saveUnread()
    if (this.contactsSaveTimer) clearTimeout(this.contactsSaveTimer)
    this.saveContacts()
    if (this.chatsSaveTimer) clearTimeout(this.chatsSaveTimer)
    this.saveChats()
    if (this.sock) {
      try { this.sock.end(undefined) } catch { /* ignore */ }
    }
  }

  // ---- unread persistence ---------------------------------------------------
  // The daemon may be restarted at any time (systemd, reboot). Unread messages
  // survive in auth_dir/unread.json so `whatsapp_read_unread` still works
  // after a restart, instead of only tracking messages seen since boot.

  loadUnread() {
    try {
      const p = path.join(this.authDir, 'unread.json')
      if (!existsSync(p)) return
      const data = JSON.parse(readFileSync(p, 'utf8'))
      if (!Array.isArray(data)) return
      this.unread = data
        .filter((m) => m && typeof m.jid === 'string' && typeof m.id === 'string')
        .slice(-MAX_UNREAD)
    } catch (err) {
      this.logger.warn({ err: err?.message }, 'failed to load unread.json')
    }
  }

  scheduleUnreadSave() {
    if (this.unreadSaveTimer) clearTimeout(this.unreadSaveTimer)
    this.unreadSaveTimer = setTimeout(() => {
      this.unreadSaveTimer = null
      this.saveUnread()
    }, 1500)
  }

  saveUnread() {
    try {
      writeFileSync(path.join(this.authDir, 'unread.json'), JSON.stringify(this.unread))
    } catch (err) {
      this.logger.warn({ err: err?.message }, 'failed to save unread.json')
    }
  }

  // ---- events -------------------------------------------------------------

  wireEvents(sock, saveCreds) {
    sock.ev.on('creds.update', saveCreds)

    sock.ev.on('connection.update', (u) => {
      this.lastUpdate = u
      if (u.qr) {
        this.qr = u.qr
        this.qrAt = Date.now()
        this.linked = false
        this.persistQr(u.qr)
      }
      if (u.isNewLogin) {
        this.qr = null
        this.qrAt = null
        this.linked = true
        this.backoff = 0
        this.clearQrFiles()
      }
      if (u.connection === 'open') {
        this.connection = 'open'
        this.linked = true
        this.qr = null
        this.qrAt = null
        this.backoff = 0
        this.logger.info('WhatsApp connection open')
        this.phone = this.phone || this.guessPhone()
        // NOTE: Baileys 6.7.24 has NO fetchContacts/fetchChats and the phone
        // does not always push a history sync on reconnect — the contacts/chats
        // index is seeded from events and persisted to auth_dir so it survives
        // restarts (see loadContacts/saveContacts).
      }
      if (u.connection === 'close') {
        this.connection = 'close'
        this.qr = null
        this.lastDisconnect = u.lastDisconnect ?? null
        const code = u.lastDisconnect?.error?.output?.statusCode
        if (code === DisconnectReason.loggedOut) {
          this.linked = false
          this.logger.warn('logged out — scan a new QR to re-link')
        } else if (!this.stopped) {
          this.logger.warn({ code }, 'connection closed, reconnecting')
          const delay = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** this.backoff++)
          setTimeout(() => this.connect(), delay)
        }
      }
    })

    // history sync: seed contacts + chats
    sock.ev.on('messaging-history.set', ({ chats = [], contacts = [], messages = [] } = {}) => {
      for (const c of chats) {
        this.chats.set(c.id, {
          unreadCount: c.unreadCount ?? 0,
          lastMessage: c.lastMessage
            ? { text: extractText(c.lastMessage), timestamp: tsToIso(c.lastMessage.messageTimestamp), fromMe: !!c.lastMessage.key?.fromMe }
            : null,
        })
        if (c.lastMessage?.key) this.lastKeys.set(c.id, c.lastMessage.key)
      }
      // sync messages (flat, reverse-chronological per batch): keep the newest
      // per jid so mark-read has real keys even for chats whose sync omitted
      // lastMessage (unread chats come through with counts but no message)
      const latest = new Map()
      for (const m of messages) {
        const jid = m.key?.remoteJid
        if (!jid || !m.key?.id) continue
        const prev = latest.get(jid)
        if (!prev || Number(m.messageTimestamp ?? 0) > Number(prev.messageTimestamp ?? 0)) latest.set(jid, m)
      }
      for (const [jid, m] of latest) {
        // prefer a key with participant (group read receipts need it)
        const cur = this.lastKeys.get(jid)
        if (!cur || (m.key.participant && !cur.participant)) this.lastKeys.set(jid, m.key)
        const chat = this.chats.get(jid)
        if (chat && !chat.lastMessage) {
          chat.lastMessage = { text: extractText(m), timestamp: tsToIso(m.messageTimestamp), fromMe: !!m.key?.fromMe }
          this.chats.set(jid, chat)
        }
        // buffer the synced history too, so read_chat can show it (deduped by id)
        if (!this.buffer.some((b) => b.id === m.key.id)) {
          this.buffer.push({ jid, id: m.key.id, timestamp: tsToIso(m.messageTimestamp), text: extractText(m), fromMe: !!m.key?.fromMe })
        }
      }
      if (this.buffer.length > MAX_BUFFER) {
        this.buffer.sort((a, b) => (a.timestamp < b.timestamp ? -1 : 1))
        this.buffer.splice(0, this.buffer.length - MAX_BUFFER)
      }
      for (const c of contacts) this.contacts.set(c.id, c)
      this.logger.info(`history sync: ${contacts.length} contacts, ${chats.length} chats`)
      this.scheduleContactsSave()
      this.scheduleChatsSave()
    })

    sock.ev.on('contacts.upsert', (upserts) => {
      for (const c of upserts) this.contacts.set(c.id, c)
      this.scheduleContactsSave()
    })
    sock.ev.on('contacts.update', (updates) => {
      for (const u of updates) {
        const prev = this.contacts.get(u.id)
        if (prev) this.contacts.set(u.id, { ...prev, ...u })
      }
      this.scheduleContactsSave()
    })

    sock.ev.on('chats.update', (updates) => {
      for (const u of updates) {
        const prev = this.chats.get(u.id) ?? {}
        if (typeof u.unreadCount === 'number') prev.unreadCount = u.unreadCount
        if (u.lastMessage) {
          prev.lastMessage = { text: extractText(u.lastMessage), timestamp: tsToIso(u.lastMessage.messageTimestamp), fromMe: !!u.lastMessage.key?.fromMe }
          this.lastKeys.set(u.id, u.lastMessage.key)
        }
        this.chats.set(u.id, prev)
      }
      this.scheduleChatsSave()
    })

    // real-time incoming messages
    sock.ev.on('messages.upsert', ({ messages = [], type } = {}) => {
      if (type !== 'notify') return // 'append' = history backfill
      for (const m of messages) {
        const jid = m.key?.remoteJid
        if (!jid) continue
        const entry = {
          id: m.key.id,
          fromMe: !!m.key.fromMe,
          jid,
          sender: m.key.participant ?? jid,
          timestamp: tsToIso(m.messageTimestamp),
          text: extractText(m),
        }
        this.buffer.push(entry)
        if (this.buffer.length > MAX_BUFFER) this.buffer.shift()
        if (!m.key.fromMe) {
          const chat = this.chats.get(jid) ?? { unreadCount: 0 }
          chat.unreadCount = (chat.unreadCount ?? 0) + 1
          chat.lastMessage = { text: entry.text, timestamp: entry.timestamp, fromMe: false }
          this.chats.set(jid, chat)
          this.scheduleChatsSave()
          this.unread.push({ jid, id: m.key.id, timestamp: entry.timestamp, text: entry.text })
          if (this.unread.length > MAX_UNREAD) this.unread.splice(0, this.unread.length - MAX_UNREAD)
          this.scheduleUnreadSave()
        }
        if (m.key.id) this.lastKeys.set(jid, m.key)
      }
    })

    sock.ev.on('messages.update', (updates) => {
      for (const u of updates) {
        // status 3 = read by recipient — mirror into chats for completeness
        if (u.status === 3 && u.key?.remoteJid) {
          this.chats.set(u.key.remoteJid, {
            ...(this.chats.get(u.key.remoteJid) ?? {}),
            lastReadByRecipientAt: tsToIso(new Date()),
          })
        }
      }
    })

    // incoming call events (offer/ringing/accept/reject/timeout/terminate)
    sock.ev.on('call', (calls) => {
      for (const c of calls) this.calls.push(c)
      if (this.calls.length > 50) this.calls.splice(0, this.calls.length - 50)
    })
  }

  guessPhone() {
    // best effort: first contact whose id looks like the account's own number
    return null
  }

  // ---- waiting ------------------------------------------------------------

  async ensureOpen(timeoutMs = 30000) {
    const t0 = Date.now()
    while (this.connection !== 'open') {
      if (this.lastDisconnect?.error?.output?.statusCode === DisconnectReason.loggedOut) {
        throw new Error('WhatsApp session is logged out — link again with get_qr (or get_pairing_code) first')
      }
      if (Date.now() - t0 > timeoutMs) {
        throw new Error(`WhatsApp connection not open after ${timeoutMs / 1000}s (state: ${this.connection}) — use get_status to diagnose`)
      }
      await new Promise((r) => setTimeout(r, 250))
    }
  }

  // ---- QR / pairing -------------------------------------------------------

  renderQr(raw) {
    return new Promise((resolve) => qrcode.generate(raw, { small: true }, (qr) => resolve(qr)))
  }

  // Headless linking: write the current QR into the auth dir so any process
  // (or the user) can read it without touching the MCP stream. Files are
  // removed once the device is linked. They contain a live session-linking
  // token — that's why they live inside the (git-ignored, private) auth dir.
  persistQr(raw) {
    try {
      writeFileSync(path.join(this.authDir, 'link-qr.txt'), raw)
      qrcode.generate(raw, { small: true }, (ascii) => {
        try { writeFileSync(path.join(this.authDir, 'link-qr-ascii.txt'), ascii) } catch { /* ignore */ }
      })
    } catch { /* ignore */ }
  }

  clearQrFiles() {
    for (const f of ['link-qr.txt', 'link-qr-ascii.txt']) {
      const p = path.join(this.authDir, f)
      try { if (existsSync(p)) unlinkSync(p) } catch { /* ignore */ }
    }
  }

  qrInfo() {
    if (!this.qr) return { available: false }
    const ageSec = (Date.now() - this.qrAt) / 1000
    return {
      available: true,
      expiresInSeconds: Math.max(0, Math.round(QR_TTL_SECONDS - ageSec)),
    }
  }

  // ---- contacts -----------------------------------------------------------

  // ---- contacts persistence --------------------------------------------------
  // Same rationale as unread.json: the 24/7 daemon may restart (systemd, boot)
  // and the phone doesn't always re-push the full contact list, so the index
  // is written to auth_dir/contacts.json whenever it changes.

  loadContacts() {
    try {
      const p = path.join(this.authDir, 'contacts.json')
      if (!existsSync(p)) return
      const data = JSON.parse(readFileSync(p, 'utf8'))
      if (!Array.isArray(data)) return
      for (const c of data) if (c && typeof c.id === 'string') this.contacts.set(c.id, c)
      this.logger.info(`loaded ${this.contacts.size} persisted contacts`)
    } catch (err) {
      this.logger.warn({ err: err?.message }, 'failed to load contacts.json')
    }
  }

  scheduleContactsSave() {
    if (this.contactsSaveTimer) clearTimeout(this.contactsSaveTimer)
    this.contactsSaveTimer = setTimeout(() => {
      this.contactsSaveTimer = null
      this.saveContacts()
    }, 1500)
  }

  saveContacts() {
    try {
      writeFileSync(path.join(this.authDir, 'contacts.json'), JSON.stringify([...this.contacts.values()]))
    } catch (err) {
      this.logger.warn({ err: err?.message }, 'failed to save contacts.json')
    }
  }

  loadChats() {
    try {
      const p = path.join(this.authDir, 'chats.json')
      if (!existsSync(p)) return
      const data = JSON.parse(readFileSync(p, 'utf8'))
      if (!data || !Array.isArray(data.chats) || !Array.isArray(data.lastKeys)) return
      for (const [jid, chat] of data.chats) {
        if (jid && chat) this.chats.set(jid, { unreadCount: 0, lastMessage: null, ...chat })
      }
      for (const [jid, key] of data.lastKeys) {
        if (jid && key && !this.lastKeys.has(jid)) this.lastKeys.set(jid, key)
      }
      this.logger.info(`loaded ${this.chats.size} persisted chats`)
    } catch (err) {
      this.logger.warn({ err: err?.message }, 'failed to load chats.json')
    }
  }

  scheduleChatsSave() {
    if (this.chatsSaveTimer) clearTimeout(this.chatsSaveTimer)
    this.chatsSaveTimer = setTimeout(() => {
      this.chatsSaveTimer = null
      this.saveChats()
    }, 1500)
  }

  saveChats() {
    try {
      const data = {
        chats: [...this.chats].map(([jid, chat]) => [jid, { unreadCount: chat.unreadCount ?? 0, lastMessage: chat.lastMessage ?? null }]),
        lastKeys: [...this.lastKeys].filter(([, k]) => k && k.id),
      }
      writeFileSync(path.join(this.authDir, 'chats.json'), JSON.stringify(data))
    } catch (err) {
      this.logger.warn({ err: err?.message }, 'failed to save chats.json')
    }
  }

  // Remove every WhatsApp credential/session file so the next boot starts a
  // fresh link (QR) flow. Without this, a logout leaves stale creds behind and
  // every restart retries the dead session instead of offering a QR.
  // Keeps our own artifacts: .lock, contacts.json, chats.json, unread.json, link-qr.*
  clearAuthFiles() {
    const keep = new Set(['.lock', 'contacts.json', 'chats.json', 'unread.json'])
    try {
      for (const name of readdirSync(this.authDir)) {
        if (keep.has(name) || name.startsWith('link-qr.')) continue
        if (name.endsWith('.json') || name.endsWith('.wa_session')) {
          try { unlinkSync(path.join(this.authDir, name)) } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }
  }

  searchContacts(query, limit = 10) {
    const q = String(query ?? '').trim().toLowerCase()
    const results = []
    if (!q) {
      for (const c of this.contacts.values()) results.push(this.contactSummary(c))
      return results.slice(0, limit)
    }
    const digits = q.replace(/\D/g, '')
    for (const c of this.contacts.values()) {
      const name = (c.name ?? c.notify ?? c.verifiedName ?? '').toLowerCase()
      const id = c.id ?? ''
      if (name.includes(q) || (digits.length >= 7 && id.startsWith(digits))) {
        results.push(this.contactSummary(c))
      }
      if (results.length >= limit) break
    }
    return results
  }

  contactSummary(c) {
    if (!c) return null // contacts index may not have this jid yet (empty sync)
    const id = c.id ?? ''
    return {
      jid: id,
      name: c.name ?? null,
      notify: c.notify ?? null,
      verifiedName: c.verifiedName ?? null,
      number: id.startsWith('@') ? null : id.split('@')[0],
    }
  }

  // ---- JID resolution -----------------------------------------------------

  async resolveJid(contact) {
    const raw = String(contact ?? '').trim()
    if (!raw) throw new Error('contact is required')
    // already a JID?
    if (/@(s\.whatsapp\.net|g\.us|broadcast|lid)$/.test(raw)) return jidNormalizedUser(raw)
    // phone number?
    const digits = raw.replace(/\D/g, '')
    if (digits.length >= 7 && digits.length <= 15) {
      const [r] = await this.sock.onWhatsApp(digits)
      if (r?.exists) return r.jid
      throw new Error(`number ${digits} is not registered on WhatsApp (onWhatsApp check failed)`)
    }
    // contact name?
    const matches = this.searchContacts(raw, 3)
    if (matches.length === 1) return matches[0].jid
    if (matches.length > 1) {
      throw new Error(`"${raw}" matched ${matches.length} contacts — be more specific or use the phone number. Matches: ${matches.map((m) => m.name ?? m.number).join(', ')}`)
    }
    throw new Error(`could not resolve "${raw}" to a WhatsApp contact — try a phone number (with country code) or an exact saved contact name`)
  }

  // ---- messaging ----------------------------------------------------------

  async sendText(contact, text, { quotedId = null } = {}) {
    await this.ensureOpen()
    const jid = await this.resolveJid(contact)
    const opts = {}
    if (quotedId) {
      const key = this.lastKeys.get(jid)
      if (key) opts.quoted = { key, message: { conversation: extractText({ message: this.buffer.find((b) => b.id === quotedId) }) } }
    }
    const res = await this.sock.sendMessage(jid, { text: String(text) }, opts)
    return { jid, messageId: res?.key?.id, status: 'sent', timestamp: tsToIso(res?.messageTimestamp) }
  }

  async sendMedia(contact, mediaType, source, { caption = null, fileName = null, ptt = false } = {}) {
    await this.ensureOpen()
    const jid = await this.resolveJid(contact)
    const media = source.startsWith('http://') || source.startsWith('https://') ? { url: source } : { url: source }
    let content
    if (mediaType === 'image') content = { image: media, caption: caption ?? undefined }
    else if (mediaType === 'audio') content = { audio: media, ptt }
    else if (mediaType === 'document') content = { document: media, fileName: fileName ?? undefined, mimetype: 'application/octet-stream' }
    else throw new Error(`mediaType must be image|audio|document, got "${mediaType}"`)
    const res = await this.sock.sendMessage(jid, content)
    return { jid, messageId: res?.key?.id, mediaType, status: 'sent' }
  }

  async readChat(contact, limit = 20) {
    await this.ensureOpen()
    const jid = await this.resolveJid(contact)
    // buffer (this run) ∪ persisted unread (previous runs) — dedupe by id
    const byId = new Map()
    for (const m of this.unread.filter((m) => m.jid === jid)) byId.set(m.id, m)
    for (const m of this.buffer.filter((m) => m.jid === jid)) byId.set(m.id, m)
    const msgs = [...byId.values()]
      .sort((a, b) => String(a.timestamp).localeCompare(String(b.timestamp)))
      .slice(-limit)
    const chat = this.chats.get(jid)
    // if we have no buffered history yet, note it — full history needs a sync
    return {
      jid,
      name: this.contactSummary(this.contacts.get(jid))?.name ?? null,
      unreadCount: this.unread.filter((m) => m.jid === jid).length || (chat?.unreadCount ?? 0),
      messageCount: msgs.length,
      messages: msgs.map((m) => ({ ...m, jid: undefined })),
      note: msgs.length < limit && !chat ? 'only messages received since server start are available; full history sync arrives via messaging-history.set' : undefined,
    }
  }

  unreadChats(limitPerChat = 5, maxChats = 20) {
    // group persisted unread messages by chat; fall back to WhatsApp-reported
    // unread counts for chats with no buffered messages (e.g. unread from
    // before the daemon started)
    const byJid = new Map()
    for (const m of this.unread) {
      if (!byJid.has(m.jid)) byJid.set(m.jid, [])
      byJid.get(m.jid).push(m)
    }
    for (const [jid, chat] of this.chats) {
      if ((chat.unreadCount ?? 0) > 0 && !byJid.has(jid)) byJid.set(jid, [])
    }
    const out = []
    for (const [jid, msgs] of byJid) {
      const chatCount = this.chats.get(jid)?.unreadCount ?? 0
      out.push({
        jid,
        name: this.contactSummary(this.contacts.get(jid))?.name ?? null,
        unreadCount: Math.max(msgs.length, chatCount),
        lastMessage: msgs.length
          ? { text: msgs.at(-1).text, timestamp: msgs.at(-1).timestamp, fromMe: false }
          : this.chats.get(jid)?.lastMessage ?? null,
        recent: msgs.slice(-limitPerChat).map(({ jid: _j, ...rest }) => rest),
      })
      if (out.length >= maxChats) break
    }
    return out.sort((a, b) => b.unreadCount - a.unreadCount)
  }

  async markRead(contact) {
    await this.ensureOpen()
    const jid = await this.resolveJid(contact)
    const keys = []
    const key = this.lastKeys.get(jid)
    if (key) keys.push(key)
    for (const m of this.buffer) {
      if (m.jid === jid && !m.fromMe && keys.length < 25) keys.push({ remoteJid: jid, id: m.id, fromMe: false, participant: m.sender !== jid ? m.sender : undefined })
    }
    if (keys.length === 0) return { jid, marked: 0, note: 'no message keys tracked for this chat yet' }
    await this.sock.readMessages(keys)
    const chat = this.chats.get(jid)
    if (chat) { chat.unreadCount = 0; this.chats.set(jid, chat) }
    this.unread = this.unread.filter((m) => m.jid !== jid)
    this.scheduleUnreadSave()
    this.scheduleChatsSave()
    return { jid, marked: keys.length }
  }

  listChats(limit = 50) {
    const out = []
    for (const [jid, chat] of this.chats) {
      out.push({
        jid,
        name: this.contactSummary(this.contacts.get(jid))?.name ?? null,
        unreadCount: chat.unreadCount ?? 0,
        lastMessage: chat.lastMessage ?? null,
      })
    }
    return out
      .sort((a, b) => String(b.lastMessage?.timestamp ?? '').localeCompare(String(a.lastMessage?.timestamp ?? '')))
      .slice(0, limit)
  }

  async markAllRead() {
    await this.ensureOpen()
    const keys = []
    for (const [jid, key] of this.lastKeys) {
      if (key && !key.fromMe && !jid.startsWith('status@')) keys.push(key)
    }
    if (keys.length === 0) return { marked: 0, chats: 0, note: 'no tracked message keys yet' }
    for (let i = 0; i < keys.length; i += 100) {
      await this.sock.readMessages(keys.slice(i, i + 100))
    }
    for (const chat of this.chats.values()) chat.unreadCount = 0
    this.unread = []
    this.scheduleUnreadSave()
    this.scheduleChatsSave()
    return { marked: keys.length, chats: this.chats.size }
  }

  // ---- calls --------------------------------------------------------------

  recentCalls(limit = 10) {
    return this.calls.slice(-limit).reverse().map((c) => ({
      id: c.id,
      from: c.from,
      isVideo: !!c.isVideo,
      status: c.status,
      at: c.date instanceof Date ? c.date.toISOString() : String(c.date),
    }))
  }

  async rejectCall(callId) {
    await this.ensureOpen()
    const call = this.calls.find((c) => c.id === callId)
    if (!call) throw new Error(`no tracked call with id "${callId}" — see recent_calls`)
    await this.sock.rejectCall(call.id, call.from)
    return { id: call.id, from: call.from, rejected: true }
  }

  // ---- status -------------------------------------------------------------

  status() {
    const unreadChats = new Set([
      ...this.unread.map((m) => m.jid),
      ...[...this.chats].filter(([, c]) => (c.unreadCount ?? 0) > 0).map(([jid]) => jid),
    ]).size
    return {
      ok: true,
      connected: this.connection === 'open',
      connection: this.connection,
      linked: this.linked,
      linking: !!this.qr,
      qr: this.qrInfo(),
      phone: this.phone,
      device: 'whats-mcp',
      stats: {
        contacts: this.contacts.size,
        chats: this.chats.size,
        unreadChats,
        bufferedMessages: this.buffer.length,
        recentCalls: this.calls.length,
      },
      lastDisconnect: this.lastDisconnect
        ? { code: this.lastDisconnect.error?.output?.statusCode ?? null, message: this.lastDisconnect.error?.message ?? null }
        : null,
    }
  }
}
