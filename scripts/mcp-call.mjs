#!/usr/bin/env node
// mcp-call.mjs — invoke a tool on the whats-mcp daemon over StreamableHTTP.
// Run: node scripts/mcp-call.mjs <tool> ['{"json":"args"}']
// Env: WHATSAPP_MCP_URL (default http://127.0.0.1:8787/mcp)
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const [, , tool, argsJson] = process.argv
if (!tool) {
  console.error('usage: node scripts/mcp-call.mjs <tool> [json-args]')
  process.exit(1)
}
let args = {}
if (argsJson) {
  try { args = JSON.parse(argsJson) } catch { console.error('args must be valid JSON'); process.exit(1) }
}
const url = process.env.WHATSAPP_MCP_URL ?? 'http://127.0.0.1:8787/mcp'
const client = new Client({ name: 'mcp-call', version: '1.0.0' })
await client.connect(new StreamableHTTPClientTransport(new URL(url)))
const res = await client.callTool({ name: tool, arguments: args })
await client.close()
const text = typeof res.content?.[0]?.text === 'string' ? res.content[0].text : JSON.stringify(res, null, 2)
console.log(text)
if (res.isError) process.exit(1)
