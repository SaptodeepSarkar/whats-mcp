// whats-mcp — entry point: boot the WhatsApp client, expose it over MCP.
//
// Two modes:
//   stdio  (default)            — MCP JSON-RPC over stdin/stdout. Used by the
//                                 smoke test and manual `npm start`.
//   daemon (WHATSAPP_MCP_PORT)  — StreamableHTTP server bound to 127.0.0.1
//                                 (path /mcp, plus GET /health). Used by the
//                                 systemd user service so the WhatsApp
//                                 connection lives 24/7 and Hermes connects
//                                 over `url:` instead of spawning a child.
//
// IMPORTANT (stdio hygiene): in stdio mode NOTHING may be written to stdout
// except JSON-RPC. All logging goes to stderr (the client logger is already
// pinned to stderr; qrcode is only rendered inside tool results, never
// printed). Daemon mode logs to stderr too (captured by journald).
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import http from 'node:http'
import { randomUUID } from 'node:crypto'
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

async function shutdown() {
  await client.stop()
  releaseLock()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

// ---------------------------------------------------------------------------
// stdio mode
// ---------------------------------------------------------------------------
async function runStdio() {
  const transport = new StdioServerTransport()
  await client.start()
  await server.connect(transport)
}

// ---------------------------------------------------------------------------
// daemon mode — StreamableHTTP on 127.0.0.1:<WHATSAPP_MCP_PORT>/mcp
// ---------------------------------------------------------------------------
async function runDaemon(port) {
  let transport = null // one session at a time (Hermes connects exactly one)
  let mcpServer = null
  const httpServer = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`)
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, linked: client.linked, connection: client.connection }))
      return
    }
    if (url.pathname !== '/mcp') {
      res.writeHead(404).end('not found')
      return
    }
    const sessionId = req.headers['mcp-session-id']
    try {
      if (req.method === 'POST' && !sessionId) {
        // new session: drop any stale one so a fresh client can always connect
        // (the SDK rejects initialize on an already-initialized transport)
        if (transport) {
          try { await transport.close() } catch { /* ignore */ }
          transport = null
        }
        mcpServer = buildServer(client) // fresh server instance per session
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: () => process.stderr.write('MCP session opened over HTTP\n'),
        })
        await mcpServer.connect(transport)
      }
      if (!transport) {
        res.writeHead(404).end('no active MCP session')
        return
      }
      await transport.handleRequest(req, res)
      if (req.method === 'DELETE') transport = null
    } catch (err) {
      process.stderr.write(`daemon request error: ${err?.stack ?? err}\n`)
      if (!res.headersSent) res.writeHead(500).end('internal error')
    }
  })
  await client.start() // connects + syncs before serving
  await new Promise((resolve, reject) => {
    httpServer.once('error', reject)
    httpServer.listen(port, '127.0.0.1', resolve)
  })
  process.stderr.write(`whats-mcp daemon listening on http://127.0.0.1:${port}/mcp (linked=${client.linked})\n`)
}

const daemonPort = process.env.WHATSAPP_MCP_PORT
const main = daemonPort ? runDaemon(Number(daemonPort)) : runStdio()

main.catch((err) => {
  process.stderr.write(`fatal: ${err?.stack ?? err}\n`)
  process.exit(1)
})
