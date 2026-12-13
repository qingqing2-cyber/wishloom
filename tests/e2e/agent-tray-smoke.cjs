// Windows real-Electron smoke test for close-to-tray and second-instance restore routing.
// Uses an isolated temp profile and a dynamically reserved CDP port.
const { spawn, spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const net = require('node:net')
const WebSocket = require('ws')

const ROOT = path.resolve(__dirname, '..', '..')
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function reservePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      server.close((error) => error ? reject(error) : resolve(port))
    })
  })
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let text = ''
      res.on('data', (part) => { text += part })
      res.on('end', () => {
        try { resolve(JSON.parse(text)) } catch (error) { reject(error) }
      })
    }).on('error', reject)
  })
}

async function waitForPage(port, timeoutMs = 60000) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    try {
      const targets = await getJson(`http://127.0.0.1:${port}/json/list`)
      const page = targets.find((target) => target.type === 'page' && /home\.html|index\.html/.test(target.url))
      if (page) return page
    } catch { /* Electron not listening yet */ }
    await delay(300)
  }
  return null
}

function connectCdp(url) {
  const socket = new WebSocket(url)
  let sequence = 0
  const pending = new Map()
  socket.on('message', (raw) => {
    const message = JSON.parse(String(raw))
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id)
    message.error ? entry.reject(new Error(message.error.message)) : entry.resolve(message.result)
  })
  const ready = new Promise((resolve, reject) => {
    socket.once('open', resolve)
    socket.once('error', reject)
  })
  return {
    ready,
    send(method, params = {}) {
      const id = ++sequence
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject })
        socket.send(JSON.stringify({ id, method, params }))
        setTimeout(() => {
          if (pending.delete(id)) reject(new Error(`CDP timeout: ${method}`))
        }, 10000).unref?.()
      })
    },
    close() { try { socket.close() } catch { /* already closed */ } },
  }
}

async function main() {
  if (process.platform !== 'win32') throw new Error('This smoke test exercises the Windows tray path.')
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'manju-agent-tray-'))
  const home = path.join(temp, 'profile')
  const chromium = path.join(temp, 'chromium')
  fs.mkdirSync(home, { recursive: true })
  const port = await reservePort()
  const exe = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe')
  const args = ['.', `--user-data-dir=${chromium}`]
  const env = { ...process.env, MANJU_STUDIO_HOME: home, MANJU_CDP_PORT: String(port) }
  delete env.ELECTRON_RUN_AS_NODE

  const first = spawn(exe, args, { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: false })
  let log = ''
  first.stdout.on('data', (chunk) => { log += String(chunk) })
  first.stderr.on('data', (chunk) => { log += String(chunk) })
  let cdp = null
  let second = null

  try {
    const page = await waitForPage(port)
    if (!page) throw new Error(`Application window did not start. ${log.slice(-1600)}`)
    cdp = connectCdp(page.webSocketDebuggerUrl)
    await cdp.ready
    await cdp.send('Page.enable')
    await cdp.send('Page.bringToFront')
    await delay(500)
    const keyPress = spawnSync('powershell.exe', [
      '-NoProfile', '-Command',
      'Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait("%{F4}")',
    ], { stdio: 'ignore', windowsHide: true })
    if (keyPress.error) throw keyPress.error

    // This is an actual Windows close keystroke, not a CDP page teardown.
    await delay(6000)
    if (first.exitCode !== null || first.signalCode !== null) {
      throw new Error(`Main process exited after Alt+F4 (exit=${first.exitCode}, signal=${first.signalCode}). ${log.slice(-1000)}`)
    }
    console.log('PASS  Alt+F4 left the real Electron process resident in the system tray')

    // A second launch with the same Chromium profile must be routed to the first instance and restore the main page.
    second = spawn(exe, args, { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: false })
    second.stdout.on('data', (chunk) => { log += String(chunk) })
    second.stderr.on('data', (chunk) => { log += String(chunk) })
    const secondStartedAt = Date.now()
    while (Date.now() - secondStartedAt < 10000 && second.exitCode === null && second.signalCode === null) await delay(100)
    if (second.exitCode === null && second.signalCode === null) throw new Error('Second instance did not exit after handing off to the primary instance.')
    if (first.exitCode !== null || first.signalCode !== null) throw new Error('Primary instance exited during second-instance activation.')
    const restored = await waitForPage(port, 8000)
    if (!restored) throw new Error(`Primary instance did not expose a page after second-instance activation. ${log.slice(-1000)}`)
    console.log('PASS  second-instance activation restored/re-created the main window target')
  } finally {
    cdp?.close()
    if (second && second.exitCode === null && second.signalCode === null) second.kill()
    if (first.exitCode === null && first.signalCode === null) first.kill()
    await delay(700)
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error('FAIL ', error?.stack || error)
  process.exitCode = 1
})
