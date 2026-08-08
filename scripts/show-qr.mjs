// show-qr.mjs — render the current linking QR (auth_info/link-qr.txt) to a
// scannable PNG image and print its path. Run: npm run show-qr
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import QRCode from 'qrcode'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '..')
const authDir = process.env.WHATSAPP_AUTH_DIR
  ? path.resolve(process.env.WHATSAPP_AUTH_DIR)
  : path.join(root, 'auth_info')

const rawPath = path.join(authDir, 'link-qr.txt')
const outPath = path.join(authDir, 'link-qr.png')

if (!fs.existsSync(rawPath)) {
  process.stderr.write('no link-qr.txt — the server has not generated a QR yet (or is already linked).\n')
  process.exit(1)
}

const raw = fs.readFileSync(rawPath, 'utf8').trim()
await QRCode.toFile(outPath, raw, { width: 900, margin: 2, errorCorrectionLevel: 'M' })
console.log(`QR rendered (${raw.length} chars) -> ${outPath}`)
console.log('Open it with: xdg-open ' + outPath)
