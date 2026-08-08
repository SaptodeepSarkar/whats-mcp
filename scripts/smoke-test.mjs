// smoke-test.mjs — spawn the whats-mcp server over stdio, assert the MCP
// handshake + core tools work, exit nonzero on any failure.
// Run: npm run smoke
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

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
console.log(failures === 0 ? '\nSMOKE TEST PASSED' : `\nSMOKE TEST FAILED (${failures} failures)`)
process.exit(failures === 0 ? 0 : 1)
