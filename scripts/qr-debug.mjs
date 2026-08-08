import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '..')
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(root, 'src', 'index.js')],
  env: { ...process.env, WHATSAPP_AUTH_DIR: path.join(root, '.smoke-auth'), WHATSAPP_LOG_LEVEL: 'silent' },
})
const client = new Client({ name: 'dbg', version: '0.0.1' })
await client.connect(transport)
const r = await client.callTool({ name: 'whatsapp_get_qr', arguments: {} })
console.log('keys:', Object.keys(r.structuredContent ?? {}))
console.log('typeof qr:', typeof r.structuredContent?.qr, 'len:', String(r.structuredContent?.qr ?? '').length)
console.log('typeof ascii:', typeof r.structuredContent?.ascii, 'len:', String(r.structuredContent?.ascii ?? '').length)
console.log('qr first 60:', JSON.stringify(String(r.structuredContent?.qr ?? '').slice(0, 60)))
console.log('text content first 200:', (r.content?.[0]?.text ?? '').slice(0, 200))
await client.close()
