# Installing whats-mcp — Windows · macOS · Linux

whats-mcp is a Node.js app (no browser, no Python). The install is the same
core recipe on every OS — Node 22 → clone → `npm install` → link once with a QR
scan → run as a background service. This guide covers the platform-specific
parts (Node install + running 24/7) and the parts that are identical everywhere.

---

## 1. Prerequisites: Node.js 22+

Check: `node -v` → needs `v22.x` (built and tested on 22.23.1).

**Windows**
```powershell
winget install OpenJS.NodeJS.LTS
# or: download the LTS (22.x) installer from https://nodejs.org and run it
```

**macOS**
```bash
brew install node@22
# ensure it's on PATH:
echo 'export PATH="/opt/homebrew/opt/node@22/bin:$PATH"' >> ~/.zshrc
```

**Linux (Debian/Ubuntu/Pop!_OS)**
```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
# or via nvm:
# curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
# nvm install 22
```

Verify: `node -v` and `npm -v` both work.

## 2. Get the code

```bash
git clone https://github.com/SaptodeepSarkar/whats-mcp.git
cd whats-mcp
```

(No git? Download the ZIP from the GitHub page → Code → Download ZIP, extract,
and open a terminal in that folder.)

## 3. Install dependencies and verify

```bash
npm install
npm test        # 31 smoke checks — must all pass
```

The smoke suite spawns a throwaway server, checks the MCP handshake and every
tool contract, and cleans up after itself.

## 4. Link your WhatsApp (once — identical on all platforms)

Start the server:

```bash
npm run serve        # daemon mode: StreamableHTTP on http://127.0.0.1:8787/mcp
# or for a foreground session:  npm start
```

While unlinked, the server keeps a fresh QR ready. Open it as a PNG:

```bash
npm run show-qr      # writes auth_info/link-qr.png and prints the ASCII QR
```

Scan it with your phone: **WhatsApp → Settings → Linked devices → Link a device**.

No QR scanner handy? Use a pairing code instead:

```bash
node scripts/mcp-call.mjs whatsapp_get_pairing_code '{"phone":"919876543210"}'
```

On the phone choose **Link with phone number instead** and type the 8-digit code.

That's the whole link. The session is saved in `auth_info/` and survives every
restart, reboot, and laptop open/close — **you will never scan again** unless
you call the logout tool, delete `auth_info/`, or remove the device from the
phone.

## 5. Run it 24/7

### Linux — systemd user service (recommended)

Create `~/.config/systemd/user/whats-mcp.service` (adjust the two
`/path/to/whats-mcp` lines and the node path if `which node` differs):

```ini
[Unit]
Description=whats-mcp — WhatsApp MCP daemon (Baileys linked device)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/path/to/whats-mcp
ExecStart=/path/to/node /path/to/whats-mcp/src/index.js
Environment=WHATSAPP_AUTH_DIR=/path/to/whats-mcp/auth_info
Environment=WHATSAPP_MCP_PORT=8787
Environment=WHATSAPP_LOG_LEVEL=info
Restart=on-failure
RestartSec=5
KillSignal=SIGTERM
TimeoutStopSec=15

[Install]
WantedBy=default.target
```

Then:

```bash
systemctl --user daemon-reload
systemctl --user enable --now whats-mcp
loginctl enable-linger "$USER"     # start at boot, even before you log in
```

Check it:

```bash
systemctl --user status whats-mcp
curl http://127.0.0.1:8787/health        # {"ok":true,"linked":true,...}
journalctl --user -u whats-mcp -f        # live logs
```

### macOS — launchd LaunchAgent

Create `~/Library/LaunchAgents/com.whats-mcp.plist` (adjust the paths):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.whats-mcp</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/node</string>
    <string>/path/to/whats-mcp/src/index.js</string>
  </array>
  <key>WorkingDirectory</key><string>/path/to/whats-mcp</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>WHATSAPP_AUTH_DIR</key><string>/path/to/whats-mcp/auth_info</string>
    <key>WHATSAPP_MCP_PORT</key><string>8787</string>
    <key>WHATSAPP_LOG_LEVEL</key><string>info</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/tmp/whats-mcp.log</string>
  <key>StandardErrorPath</key><string>/tmp/whats-mcp.log</string>
</dict>
</plist>
```

```bash
launchctl load ~/Library/LaunchAgents/com.whats-mcp.plist
# verify:
curl http://127.0.0.1:8787/health
```

(If `/usr/local/bin/node` is wrong, use the output of `which node`.)

### Windows — Task Scheduler (or NSSM)

**Option A — Task Scheduler (no extra tools):**

1. Win+R → `taskschd.msc` → **Create Task**.
2. Name `whats-mcp`, check **Run with highest privileges** (not required; keep
   unchecked unless you need it).
3. **Triggers** → New → begin the task **At startup** (or "At log on" if you
   prefer it tied to your login).
4. **Actions** → New → *Start a program*:
   - Program: `C:\Program Files\nodejs\node.exe`
   - Arguments: `C:\path\to\whats-mcp\src\index.js`
   - Start in: `C:\path\to\whats-mcp`
5. **Settings** → check *Restart if task fails*, interval 1 minute.
6. Run the task once to confirm: right-click → **Run**, then:

```powershell
Invoke-RestMethod http://127.0.0.1:8787/health
```

Note: the first run may trigger the Windows Firewall prompt — the server binds
`127.0.0.1` only, so **Deny/allow private networks** either way; it never needs
to be reachable from the network.

**Option B — NSSM (proper service):**

```powershell
# install NSSM from https://nssm.cc (nssm.exe on PATH)
nssm install whats-mcp "C:\Program Files\nodejs\node.exe" "C:\path\to\whats-mcp\src\index.js"
nssm set whats-mcp AppDirectory "C:\path\to\whats-mcp"
nssm set whats-mcp AppEnvironmentExtra WHATSAPP_AUTH_DIR=C:\path\to\whats-mcp\auth_info WHATSAPP_MCP_PORT=8787 WHATSAPP_LOG_LEVEL=info
nssm set whats-mcp Start SERVICE_AUTO_START
nssm start whats-mcp
```

## 6. Connect your MCP client

**Hermes Agent** (recommended — talks to the daemon over HTTP):

```bash
hermes config set mcp_servers.whatsapp.url http://127.0.0.1:8787/mcp
# restart Hermes, then:
hermes mcp test whatsapp
```

**Claude Desktop / Cursor / any stdio MCP client:**

```json
{
  "mcpServers": {
    "whatsapp": {
      "command": "node",
      "args": ["/absolute/path/to/whats-mcp/src/index.js"],
      "env": { "WHATSAPP_AUTH_DIR": "/absolute/path/to/whats-mcp/auth_info" }
    }
  }
}
```

> One instance per auth dir: run **either** the 24/7 daemon **or** a
> client-spawned process, never both — the single-instance lock enforces this
> and the second one exits.

## 7. Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `WHATSAPP_AUTH_DIR` | `./auth_info` | Where the linked-device credentials live (keep private!) |
| `WHATSAPP_LOG_LEVEL` | `warn` | `silent` \| `error` \| `warn` \| `info` \| `debug` — always to **stderr** |
| `WHATSAPP_MARK_ONLINE` | `true` | `false` = don't mark online |
| `WHATSAPP_MCP_PORT` | *(unset)* | Set to run as a daemon: StreamableHTTP on `127.0.0.1:<port>/mcp` |
| `WHATSAPP_CONNECT_TIMEOUT` | `30` | Seconds send/read tools wait for the connection to be open |

## 8. Updating

```bash
git pull
npm install
# restart the service:
systemctl --user restart whats-mcp                    # Linux
launchctl kickstart -k gui/$(id -u)/com.whats-mcp     # macOS
# Windows: Task Scheduler → right-click task → End, then Run
```

`auth_info/` is git-ignored — updates never touch your session, so no re-link
after an update.

## 9. Troubleshooting

- **`Error: EADDRINUSE :::8787` / "already running"** — another instance holds
  the port or the auth-dir lock. Find and stop it first:
  `systemctl --user status whats-mcp`, or on Windows kill the stray `node`
  process (Task Manager), then start again.
- **QR rotated before I scanned it** — QR codes rotate every ~20–60 s. Use
  `npm run show-qr` to regenerate the PNG and scan promptly.
- **Contacts/chat search is empty right after linking** — WhatsApp pushes the
  full history sync only to a *freshly linked* device, and it arrives in
  batches over ~1–2 minutes. Wait, then re-check. Indexes are persisted
  (`contacts.json`, `chats.json`, `unread.json`), so later restarts keep them.
- **Phone badge not clearing after mark_read** — read receipts are sent to
  WhatsApp's servers and propagate to all devices, but: group receipts need a
  message key with the sender's participant id, and some business chats
  (Lenskart-style) are addressed by the new LID id while the phone badge tracks
  the legacy number — open that chat once on the phone and it clears.
- **WhatsApp shows the linked device as "last seen …"** — normal when the
  daemon was offline; it reconnects automatically (auto-reconnect with
  exponential backoff; only a logout stops it).
- **Account ban risk** — this is an unofficial client. Use your own account at
  human volumes; don't build spam/bulk automation. See the README disclaimer.

## 10. Backup & privacy

`auth_info/` **is** your WhatsApp session — if you lose it, you must re-link
(one QR scan). Back it up if you care, and never commit it or share it: anyone
with those files can read/send as your account. It is git-ignored by default.
