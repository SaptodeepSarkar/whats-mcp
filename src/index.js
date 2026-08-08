// whats-mcp — entry point: boot the WhatsApp client, expose it over MCP stdio.
//
// IMPORTANT (stdio hygiene): the MCP protocol runs over stdout — NOTHING may
// be written to stdout except JSON-RPC. All logging goes to stderr (the
// client logger is already pinned to stderr; qrcode is only rendered inside
// tool results, never printed).
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { WhatsAppClient } from './whatsapp.js'
import { buildServer } from './server.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')

const authDir = process.env.WHATSAPP_AUTH_DIR
  ? path.resolve(process.env.WHATSAPP_AUTH_DIR)
  : path.join(rootDir, 'auth_info')

const client = new WhatsAppClient({
  authDir,
  logLevel: process.env.WHATSAPP_LOG_LEVEL ?? 'warn',
  markOnline: (process.env.WHATSAPP_MARK_ONLINE ?? 'true') !== 'false',
})

const server = buildServer(client)
const transport = new StdioServerTransport()

async function main() {
  await client.start() // starts connecting + QR flow immediately
  await server.connect(transport)
}

main().catch((err) => {
  process.stderr.write(`fatal: ${err?.stack ?? err}\n`)
  process.exit(1)
})

process.on('SIGINT', async () => { await client.stop(); process.exit(0) })
process.on('SIGTERM', async () => { await client.stop(); process.exit(0) })
