const http = require('node:http')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { app, BrowserWindow, session } = require('electron')

const controlPort = Number(process.env.TOMATO_WRITER_SMOKE_CONTROL_PORT)
const cdpPort = Number(process.env.TOMATO_WRITER_SMOKE_CDP_PORT)
let controller = null
let lastFixtureSubmitUrl = ''
let fixtureSubmitListener = null

if (!Number.isInteger(controlPort) || controlPort < 1 || controlPort > 65535) {
  throw new Error('TOMATO_WRITER_SMOKE_CONTROL_PORT must be a valid TCP port')
}
if (!Number.isInteger(cdpPort) || cdpPort < 1 || cdpPort > 65535) {
  throw new Error('TOMATO_WRITER_SMOKE_CDP_PORT must be a valid TCP port')
}

app.commandLine.appendSwitch('remote-debugging-port', String(cdpPort))
app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1')

function sendJson(response, status, value) {
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  response.end(body)
}

const server = http.createServer((request, response) => {
  if (request.method === 'GET' && request.url === '/health') {
    const writerWindow = controller?.getWindow()
    sendJson(response, 200, {
      ok: Boolean(controller),
      windowReady: Boolean(writerWindow),
      url: writerWindow?.webContents?.getURL?.() || '',
      title: writerWindow?.webContents?.getTitle?.() || '',
      focused: Boolean(writerWindow?.isFocused?.()),
      visible: Boolean(writerWindow?.isVisible?.()),
      lastFixtureSubmitUrl,
    })
    return
  }
  if (request.method !== 'POST' || !['/action', '/install-fixture'].includes(request.url)) {
    sendJson(response, 404, { ok: false, error: 'not found' })
    return
  }
  if (!controller) {
    sendJson(response, 503, { ok: false, error: 'controller is not ready' })
    return
  }

  let body = ''
  request.setEncoding('utf8')
  request.on('data', chunk => {
    body += chunk
    if (Buffer.byteLength(body) > 8192) request.destroy(new Error('request body too large'))
  })
  request.on('end', async () => {
    try {
      const input = JSON.parse(body)
      if (request.url === '/install-fixture') {
        const html = String(input.html || '')
        if (!html || Buffer.byteLength(html) > 7000) throw new Error('fixture HTML must be between 1 and 7000 bytes')
        const writerWindow = controller.getWindow()
        if (!writerWindow || writerWindow.isDestroyed()) throw new Error('writer window is not available')
        await writerWindow.webContents.executeJavaScript(
          `window.stop();document.open();document.write(${JSON.stringify(html)});document.close();true`,
          true,
        )
        if (fixtureSubmitListener) writerWindow.webContents.removeListener('will-navigate', fixtureSubmitListener)
        lastFixtureSubmitUrl = ''
        fixtureSubmitListener = (event, url) => {
          const destination = String(url || '')
          if (!destination.includes('native-input-smoke=1')) return
          lastFixtureSubmitUrl = destination
          event.preventDefault()
        }
        writerWindow.webContents.on('will-navigate', fixtureSubmitListener)
        const ready = await writerWindow.webContents.executeJavaScript(`(() => {
          const form = document.querySelector('#form')
          const input = document.querySelector('#book-title')
          const status = document.querySelector('#submit-status')
          if (!form || !input || !status) return false
          input.addEventListener('keydown', event => { document.body.dataset.lastKey = event.key })
          form.addEventListener('submit', event => {
            event.preventDefault()
            status.textContent = 'submitted'
          })
          return true
        })()`, true)
        if (!ready) throw new Error('fixture form elements were not installed')
        sendJson(response, 200, {
          ok: true,
          url: writerWindow.webContents.getURL?.() || '',
          title: writerWindow.webContents.getTitle?.() || '',
        })
        return
      }
      const result = await controller.action(input)
      sendJson(response, 200, result)
    } catch (error) {
      sendJson(response, 400, { ok: false, error: String(error?.message || error) })
    }
  })
})

server.listen(controlPort, '127.0.0.1')

app.whenReady().then(async () => {
  const controllerPath = path.resolve(__dirname, '..', '..', '..', 'core', 'main-tomato-writer.js')
  const { createTomatoWriterWindowController, TOMATO_WRITER_PARTITION } = await import(pathToFileURL(controllerPath).href)
  const browserSession = session.fromPartition(TOMATO_WRITER_PARTITION)
  browserSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    callback(details.resourceType === 'script' ? { cancel: true } : {})
  })
  controller = createTomatoWriterWindowController({ BrowserWindow })
  await controller.open()
  process.stdout.write('TOMATO_NATIVE_INPUT_HARNESS_READY\n')
}).catch(error => {
  process.stderr.write(String(error?.stack || error) + '\n')
  app.quit()
})

app.on('window-all-closed', () => app.quit())
app.on('before-quit', () => server.close())
