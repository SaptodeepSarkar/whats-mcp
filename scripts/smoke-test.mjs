// smoke-test.mjs — spawn the whats-mcp server over stdio, assert the MCP
// handshake + core tools work, exit nonzero on any failure.
// Run: npm run smoke
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { spawn } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { WhatsAppClient } from '../src/whatsapp.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '..')
const smokeAuth = path.join(root, '.smoke-auth')

let failures = 0
const check = (name, cond, extra = '') => {
  if (cond) console.log(`PASS  ${name}`)
  else { failures++; console.error(`FAIL  ${name} ${extra}`) }
}

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(root, 'src', 'index.js')],
  env: { ...process.env, WHATSAPP_AUTH_DIR: smokeAuth, WHATSAPP_LOG_LEVEL: 'silent' },
  stderr: 'pipe',
})

const client = new Client({ name: 'smoke-test', version: '0.0.1' })
await client.connect(transport)

// 1. tool discovery
const { tools } = await client.listTools()
const names = tools.map((t) => t.name)
const required = [
  'whatsapp_get_status', 'whatsapp_get_qr', 'whatsapp_get_pairing_code',
  'whatsapp_search_contacts', 'whatsapp_send_message', 'whatsapp_send_media',
  'whatsapp_read_chat', 'whatsapp_read_unread', 'whatsapp_mark_read',
  'whatsapp_list_chats', 'whatsapp_mark_all_read',
  'whatsapp_recent_calls', 'whatsapp_reject_call', 'whatsapp_call', 'whatsapp_logout',
]
for (const r of required) check(`tool ${r}`, names.includes(r), `(have: ${names.join(', ')})`)

// 2. get_status — must return ok:true JSON regardless of link state
const st = await client.callTool({ name: 'whatsapp_get_status', arguments: {} })
const stText = st.content?.[0]?.text ?? ''
check('get_status returns JSON', (() => { try { return JSON.parse(stText).ok === true } catch { return false } })(), stText.slice(0, 120))
check('get_status has structuredContent', st.structuredContent?.ok === true)

// 3. get_qr — unlinked fresh session must produce a QR string, or a clear message
const qr = await client.callTool({ name: 'whatsapp_get_qr', arguments: {} })
const qrText = qr.content?.[0]?.text ?? ''
const qrData = (() => { try { return JSON.parse(qrText) } catch { return null } })()
check('get_qr returns JSON', !!qrData, qrText.slice(0, 120))
if (typeof qrData?.qr === 'string') {
  check('qr looks like a WA payload', /^[0-9A-Za-z@=+/_-]{20,}$/.test(qrData.qr))
  check('qr has ascii render', typeof qrData.ascii === 'string' && qrData.ascii.length > 50)
  console.log('--- QR payload (first 40 chars):', qrData.qr.slice(0, 40), '...')
} else {
  check('get_qr explains state when no QR', typeof qrData?.message === 'string', qrText.slice(0, 120))
}

// 4. send tool without link must fail with a clear error (not crash)
const send = await client.callTool({ name: 'whatsapp_send_message', arguments: { contact: '911234567890', text: 'hi' } })
check('send fails cleanly when unlinked', send.isError === true || /logged out|connection not open|not registered/i.test(JSON.stringify(send)), JSON.stringify(send).slice(0, 160))

await client.close()
// 5. clean shutdown must preserve the session: lock file released, and the
//    child must NOT have called sock.logout() (which would unlink the device)
await new Promise((r) => setTimeout(r, 1500))
check('lock released after clean stop', !fs.existsSync(path.join(smokeAuth, '.lock')))

// 6. regression: contactSummary must tolerate an empty contacts index
//    (whatsapp_read_chat crashed on `c.id` when the jid wasn't indexed)
const wc = new WhatsAppClient({ authDir: smokeAuth, logLevel: 'silent' })
check('contactSummary(undefined) returns null', wc.contactSummary(undefined) === null)
check('contactSummary(null) returns null', wc.contactSummary(null) === null)

// 6b. regression: logout must clear credential files so the next boot offers a
//     fresh QR (stale creds otherwise trap the daemon in "logged out" limbo)
const scratchAuth = path.join(root, '.smoke-auth-clear')
fs.mkdirSync(scratchAuth, { recursive: true })
fs.writeFileSync(path.join(scratchAuth, 'creds.json'), '{}')
fs.writeFileSync(path.join(scratchAuth, 'session-1.json'), '{}')
fs.writeFileSync(path.join(scratchAuth, 'pre-key-1.json'), '{}')
fs.writeFileSync(path.join(scratchAuth, 'contacts.json'), '[]')
fs.writeFileSync(path.join(scratchAuth, 'chats.json'), '{"chats":[],"lastKeys":[]}')
fs.writeFileSync(path.join(scratchAuth, 'unread.json'), '[]')
fs.writeFileSync(path.join(scratchAuth, 'link-qr.txt'), 'x')
const wc2 = new WhatsAppClient({ authDir: scratchAuth, logLevel: 'silent' })
wc2.clearAuthFiles()
check('clearAuthFiles removes creds/session/pre-key', !fs.existsSync(path.join(scratchAuth, 'creds.json')) && !fs.existsSync(path.join(scratchAuth, 'session-1.json')) && !fs.existsSync(path.join(scratchAuth, 'pre-key-1.json')))
check('clearAuthFiles keeps index + qr artifacts', fs.existsSync(path.join(scratchAuth, 'contacts.json')) && fs.existsSync(path.join(scratchAuth, 'chats.json')) && fs.existsSync(path.join(scratchAuth, 'unread.json')) && fs.existsSync(path.join(scratchAuth, 'link-qr.txt')))
fs.rmSync(scratchAuth, { recursive: true, force: true })

// 6c. chats persistence round-trip: loadChats restores the index + lastKeys
//     (chat list and read-receipt keys must survive daemon restarts)
const chatsAuth = path.join(root, '.smoke-auth-chats')
fs.mkdirSync(chatsAuth, { recursive: true })
fs.writeFileSync(path.join(chatsAuth, 'chats.json'), JSON.stringify({
  chats: [['919999999999@s.whatsapp.net', { unreadCount: 3, lastMessage: { text: 'hi', timestamp: '2026-08-08T00:00:00.000Z', fromMe: false } }]],
  lastKeys: [['919999999999@s.whatsapp.net', { remoteJid: '919999999999@s.whatsapp.net', id: 'ABCD', fromMe: false }]],
}))
const wc3 = new WhatsAppClient({ authDir: chatsAuth, logLevel: 'silent' })
check('loadChats restores chat index', wc3.chats.size === 1 && wc3.chats.get('919999999999@s.whatsapp.net')?.unreadCount === 3)
check('loadChats restores lastKeys', wc3.lastKeys.get('919999999999@s.whatsapp.net')?.id === 'ABCD')
fs.rmSync(chatsAuth, { recursive: true, force: true })

// 7. daemon mode: StreamableHTTP server (systemd deployment path)
const daemonAuth = path.join(root, '.smoke-auth-daemon')
const daemonPort = 18787 + Math.floor(Math.random() * 1000)
const daemon = spawn(process.execPath, [path.join(root, 'src', 'index.js')], {
  env: { ...process.env, WHATSAPP_AUTH_DIR: daemonAuth, WHATSAPP_MCP_PORT: String(daemonPort), WHATSAPP_LOG_LEVEL: 'silent' },
  stdio: ['ignore', 'ignore', 'pipe'],
})
let healthy = false
for (let i = 0; i < 40 && !healthy; i++) {
  try { healthy = (await fetch(`http://127.0.0.1:${daemonPort}/health`)).ok } catch { /* not up yet */ }
  if (!healthy) await new Promise((r) => setTimeout(r, 250))
}
check('daemon /health responds', healthy)
if (healthy) {
  const dclient = new Client({ name: 'smoke-daemon', version: '1.0.0' })
  const dtransport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${daemonPort}/mcp`))
  await dclient.connect(dtransport)
  const dst = await dclient.callTool({ name: 'whatsapp_get_status', arguments: {} })
  check('daemon get_status works over HTTP', dst.isError !== true && JSON.stringify(dst).includes('"ok":true'))
  await dclient.close()
  // second client, back-to-back: a stale session must not block a fresh one
  const dclient2 = new Client({ name: 'smoke2', version: '1.0.0' })
  const dtransport2 = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${daemonPort}/mcp`))
  await dclient2.connect(dtransport2)
  const dst2 = await dclient2.callTool({ name: 'whatsapp_get_status', arguments: {} })
  check('daemon accepts a second client after first disconnect', dst2.isError !== true && JSON.stringify(dst2).includes('"ok":true'))
  await dclient2.close()
}
daemon.kill('SIGTERM')
await new Promise((r) => setTimeout(r, 1200))
check('daemon lock released after SIGTERM', !fs.existsSync(path.join(daemonAuth, '.lock')))

console.log(failures === 0 ? '\nSMOKE TEST PASSED' : `\nSMOKE TEST FAILED (${failures} failures)`)
process.exit(failures === 0 ? 0 : 1)
