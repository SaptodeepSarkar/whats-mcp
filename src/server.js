// whats-mcp — MCP server: exposes the WhatsApp client as MCP tools.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'

// Wrap a handler so results are returned as both human-readable text and
// structured JSON, and errors surface as proper MCP tool errors.
const wrap = (fn) => async (args) => {
  try {
    const data = await fn(args)
    return {
      content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      structuredContent: data,
    }
  } catch (err) {
    throw new Error(err?.message ?? String(err))
  }
}

const contactSchema = z.string().min(1).describe('Contact: saved name, phone number with country code (e.g. 919876543210), or full JID (e.g. 919876543210@s.whatsapp.net)')

export function buildServer(client) {
  const server = new McpServer({ name: 'whats-mcp', version: '1.0.0' })

  server.registerTool('whatsapp_get_status', {
    title: 'WhatsApp connection status',
    description: 'Connection state, whether the device is linked, QR availability, contact/chat counts, unread count, and last disconnect reason.',
    inputSchema: z.object({}),
  }, wrap(() => client.status()))

  server.registerTool('whatsapp_get_qr', {
    title: 'Get WhatsApp linking QR code',
    description: 'Returns the QR code to scan in WhatsApp → Linked Devices → Link a Device. Also returns an ASCII rendering for terminals and a pairing-code alternative hint. The QR rotates every ~20-60s — scan promptly.',
    inputSchema: z.object({}),
  }, wrap(async () => {
    const st = client.status()
    const rawQr = client.qr
    const base = { ...st, qrInfo: st.qr, qr: rawQr ?? null }
    if (st.linked && st.connected) {
      return { ...base, message: 'already linked and connected — no QR needed' }
    }
    if (!rawQr) {
      return {
        ...base,
        message: 'no QR available yet — the server is starting or already linked. Call again in a few seconds.',
        hint: 'alternative: use whatsapp_get_pairing_code with your phone number to link without scanning',
      }
    }
    return {
      ...base,
      message: 'scan with WhatsApp → Linked Devices → Link a Device (expires quickly, scan now)',
      ascii: await client.renderQr(rawQr),
      expiresInSeconds: base.qrInfo.expiresInSeconds,
      hint: 'alternative: use whatsapp_get_pairing_code with your phone number to link without scanning',
    }
  }))

  server.registerTool('whatsapp_get_pairing_code', {
    title: 'Link WhatsApp via pairing code (no QR)',
    description: 'Requests an 8-digit pairing code from WhatsApp for the given phone number. Enter it on the phone under Linked Devices → Link with phone number instead. Falls back gracefully if the account does not support pairing codes.',
    inputSchema: z.object({
      phone: z.string().min(7).describe('Your WhatsApp phone number with country code, digits only (e.g. 919876543210)'),
    }),
  }, wrap(async ({ phone }) => {
    await client.ensureOpen()
    const code = await client.sock.requestPairingCode(phone.replace(/\D/g, ''))
    return {
      message: `pairing code: ${code} — on your phone: WhatsApp → Settings → Linked devices → Link a device → Link with phone number instead, then enter this code`,
      code,
      note: 'code is valid for a short window only',
    }
  }))

  server.registerTool('whatsapp_search_contacts', {
    title: 'Search WhatsApp contacts',
    description: 'Search saved contacts by name or phone number. Returns jid, name, notify name and number so you can send messages.',
    inputSchema: z.object({
      query: z.string().optional().describe('Name substring or phone digits. Empty = list first N contacts.'),
      limit: z.number().int().min(1).max(100).optional().describe('Max results (default 10)'),
    }),
  }, wrap(({ query = '', limit = 10 }) => ({
    ok: true,
    query,
    count: client.searchContacts(query, limit).length,
    contacts: client.searchContacts(query, limit),
  })))

  server.registerTool('whatsapp_send_message', {
    title: 'Send WhatsApp message',
    description: 'Send a text message to a contact (by saved name, phone number with country code, or JID). Connection must be linked and open.',
    inputSchema: z.object({
      contact: contactSchema,
      text: z.string().min(1).max(65000),
      quoted_message_id: z.string().optional().describe('Message id to quote/reply to (from read tools)'),
    }),
  }, wrap(({ contact, text, quoted_message_id: quotedId = null }) => client.sendText(contact, text, { quotedId })))

  server.registerTool('whatsapp_send_media', {
    title: 'Send WhatsApp media (image/audio/document)',
    description: 'Send an image, audio, or document from a local path or http(s) URL to a contact.',
    inputSchema: z.object({
      contact: contactSchema,
      media_type: z.enum(['image', 'audio', 'document']),
      source: z.string().min(1).describe('Local file path or http(s) URL of the media file'),
      caption: z.string().optional(),
      file_name: z.string().optional().describe('For documents; default = basename of source'),
      as_voice_note: z.boolean().optional().describe('For audio: send as a voice note (ptt)'),
    }),
  }, wrap(({ contact, media_type: mediaType, source, caption = null, file_name: fileName = null, as_voice_note: ptt = false }) =>
    client.sendMedia(contact, mediaType, source, { caption, fileName, ptt })))

  server.registerTool('whatsapp_read_chat', {
    title: 'Read recent messages in a chat',
    description: 'Recent messages (since server start) from a chat, resolved by contact name, number, or JID. Includes unread count for the chat.',
    inputSchema: z.object({
      contact: contactSchema,
      limit: z.number().int().min(1).max(100).optional().describe('Max messages (default 20)'),
    }),
  }, wrap(({ contact, limit = 20 }) => client.readChat(contact, limit)))

  server.registerTool('whatsapp_read_unread', {
    title: 'Read unread chats and messages',
    description: 'List chats with unread messages (unreadCount from WhatsApp) plus the most recent incoming messages seen for each.',
    inputSchema: z.object({
      per_chat: z.number().int().min(1).max(20).optional().describe('Messages to include per chat (default 5)'),
      max_chats: z.number().int().min(1).max(50).optional().describe('Max chats (default 20)'),
    }),
  }, wrap(({ per_chat: perChat = 5, max_chats: maxChats = 20 }) => {
    const chats = client.unreadChats(perChat, maxChats)
    return { ok: true, unreadChatCount: chats.length, chats }
  }))

  server.registerTool('whatsapp_mark_read', {
    title: 'Mark a chat as read',
    description: 'Mark all tracked messages in a chat as read (sends read receipts, respects the account read-receipt privacy setting).',
    inputSchema: z.object({
      contact: contactSchema,
    }),
  }, wrap(({ contact }) => client.markRead(contact)))

  server.registerTool('whatsapp_list_chats', {
    title: 'List chats',
    description: 'List chats known to the daemon (history sync + live events): jid, contact name, unread count, last message.',
    inputSchema: z.object({
      limit: z.number().int().min(1).max(200).optional().describe('Max chats (default 50)'),
    }),
  }, wrap(({ limit = 50 }) => {
    const chats = client.listChats(limit)
    return { ok: true, chatCount: chats.length, chats }
  }))

  server.registerTool('whatsapp_mark_all_read', {
    title: 'Mark all chats as read',
    description: 'Send read receipts for the latest message of every tracked chat and clear all unread state. Read state is server-side and propagates to every linked device, clearing phone badges.',
    inputSchema: z.object({}),
  }, wrap(async () => client.markAllRead()))

  server.registerTool('whatsapp_recent_calls', {
    title: 'Recent incoming call events',
    description: 'Incoming call events seen since server start: offer/ringing/accept/reject/timeout/terminate, with video flag.',
    inputSchema: z.object({
      limit: z.number().int().min(1).max(50).optional().describe('Max events (default 10)'),
    }),
  }, wrap(({ limit = 10 }) => {
    const calls = client.recentCalls(limit)
    return { ok: true, count: calls.length, calls }
  }))

  server.registerTool('whatsapp_reject_call', {
    title: 'Reject an incoming call',
    description: 'Reject an incoming WhatsApp call by its id (see whatsapp_recent_calls). Only works for calls still in offer/ringing state.',
    inputSchema: z.object({
      call_id: z.string().min(1),
    }),
  }, wrap(({ call_id: callId }) => client.rejectCall(callId)))

  server.registerTool('whatsapp_call', {
    title: 'Voice/video call — protocol limitation explainer',
    description: 'IMPORTANT: the WhatsApp linked-device (Web) protocol used here CANNOT place real voice/video calls — that is a hard WhatsApp protocol limitation (call media flows over a separate, unsupported signaling path). This tool explains the situation and lists incoming call events so you can see who called. Use whatsapp_reject_call to decline an incoming call. Send a call link if the contact has WhatsApp call-links enabled (v7 of the underlying library adds createCallLink; tracked in docs).',
    inputSchema: z.object({
      mode: z.enum(['voice', 'video']).optional().describe('Requested call type — kept for API compatibility; calls cannot actually be placed'),
    }),
  }, wrap(({ mode = 'voice' } = {}) => ({
    ok: false,
    possible: false,
    requested: mode,
    reason: 'Real voice/video calls are NOT possible through the WhatsApp linked-device protocol (verified against Baileys 6.7.24 API surface: no send-side call content exists; AnyMessageContent has no call field and messageStubType call bubbles are inbound-only server constructs).',
    whatYouCanDo: [
      'monitor incoming calls via whatsapp_recent_calls',
      'reject an incoming call via whatsapp_reject_call',
      'send a normal message telling the person to call you',
    ],
    recentCalls: client.recentCalls(5),
    upgradePath: 'A future v7 of the underlying library adds createCallLink (send a tappable call link) — see docs/ARCHITECTURE.md.',
  })))

  server.registerTool('whatsapp_logout', {
    title: 'Log out this linked device',
    description: 'Removes the device from your WhatsApp account (like tapping "Log out" on the phone) and clears the local credential files so a fresh QR is offered on the next restart.',
    inputSchema: z.object({}),
  }, wrap(async () => {
    if (client.sock) {
      try { await client.sock.logout() } catch { /* already logged out */ }
    }
    client.linked = false
    client.qr = null
    client.clearAuthFiles()
    return { ok: true, message: 'logged out — the device is removed from WhatsApp and local credentials cleared. Restart the server and scan a new QR to re-link.' }
  }))

  return server
}
