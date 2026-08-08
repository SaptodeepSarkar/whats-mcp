// whats-mcp — entry point: boot the WhatsApp client, expose it over MCP stdio.
//
// IMPORTANT (stdio hygiene): the MCP protocol runs over stdout — NOTHING may
// be written to stdout except JSON-RPC. All logging goes to stderr (the
// client logger is already pinned to stderr; qrcode is only rendered inside
// tool results, never printed).
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import path from 'node:path'
import { openSync, closeSync, unlinkSync, readFileSync, writeSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { WhatsAppClient } from './whatsapp.js'
import { buildServer } from './server.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')

const authDir = process.env.WHATSAPP_AUTH_DIR
  ? path.resolve(process.env.WHATSAPP_AUTH_DIR)
  : path.join(rootDir, 'auth_info')

// ---------------------------------------------------------------------------
// single-instance lock: one server per auth dir. Two processes sharing the
// same creds.json would corrupt the session (the Hermes-spawned instance and
// a manually-started one, for example). A stale lock (dead PID) is taken over.
// ---------------------------------------------------------------------------
const lockPath = path.join(authDir, '.lock')

function acquireLock() {
  mkdirSync(authDir, { recursive: true }) // auth dir may not exist until first connect
  try {
    const fd = openSync(lockPath, 'wx')
    writeSync(fd, String(process.pid))
    closeSync(fd)
    return true
  } catch (err) {
    if (err.code !== 'EEXIST') throw err
    try {
      const pid = Number(readFileSync(lockPath, 'utf8').trim())
      process.kill(pid, 0) // throws if the process is gone
      process.stderr.write(`another whats-mcp instance (pid ${pid}) already owns ${authDir} — exiting\n`)
      return false
    } catch {
      // lock owner is dead — take over
      try { unlinkSync(lockPath) } catch { /* ignore */ }
      const fd = openSync(lockPath, 'wx')
      writeSync(fd, String(process.pid))
      closeSync(fd)
      return true
    }
  }
}

function releaseLock() {
  try {
    if (readFileSync(lockPath, 'utf8').trim() === String(process.pid)) unlinkSync(lockPath)
  } catch { /* ignore */ }
}

if (!acquireLock()) process.exit(1)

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

process.on('SIGINT', async () => { await client.stop(); releaseLock(); process.exit(0) })
process.on('SIGTERM', async () => { await client.stop(); releaseLock(); process.exit(0) })
