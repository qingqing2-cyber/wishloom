const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const http = require('node:http')
const net = require('node:net')
const { spawn, execFileSync } = require('node:child_process')
const WebSocket = require('ws')

const root = path.resolve(__dirname, '..', '..')
const exe = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe')
const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tomato-writer-smoke-'))
const appData = path.join(profileRoot, 'appdata')
const localAppData = path.join(profileRoot, 'localappdata')
const studioHome = path.join(profileRoot, 'studio')
const cookieName = 'tomato_smoke_persist'
const cookieValue = 'persist-' + Date.now()
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      server.close(error => error ? reject(error) : resolve(port))
    })
  })
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, response => {
      let body = ''
      response.on('data', chunk => { body += chunk })
      response.on('end', () => {
        try { resolve(JSON.parse(body)) } catch (error) { reject(error) }
      })
    }).on('error', reject)
  })
}

function postJson(url, value) {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const body = JSON.stringify(value)
    const request = http.request({
      hostname: target.hostname,
      port: target.port,
      path: target.pathname,
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, response => {
      let text = ''
      response.on('data', chunk => { text += chunk })
      response.on('end', () => {
        try {
          const data = JSON.parse(text)
          if (response.statusCode < 200 || response.statusCode >= 300) reject(new Error(data.error || 'HTTP ' + response.statusCode))
          else resolve(data)
        } catch (error) { reject(error) }
      })
    })
    request.once('error', reject)
    request.end(body)
  })
}

function connectCdp(url) {
  const socket = new WebSocket(url)
  let nextId = 0
  const pending = new Map()
  socket.on('message', raw => {
    let message
    try { message = JSON.parse(String(raw)) } catch { return }
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id)
    clearTimeout(entry.timer)
    if (message.error) entry.reject(new Error(message.error.message))
    else entry.resolve(message.result)
  })
  const ready = new Promise((resolve, reject) => {
    socket.once('open', resolve)
    socket.once('error', reject)
  })
  return {
    ready,
    send(method, params = {}) {
      const id = ++nextId
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error('CDP timeout: ' + method))
        }, 15000)
        pending.set(id, { resolve, reject, timer })
        socket.send(JSON.stringify({ id, method, params }))
      })
    },
    async evaluate(expression) {
      const result = await this.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      })
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.text)
      return result.result.value
    },
    close() { try { socket.close() } catch {} },
  }
}

async function waitTarget(port, predicate, timeout = 60000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    try {
      const targets = await getJson(`http://127.0.0.1:${port}/json/list`)
      const target = targets.find(item => item.type === 'page' && predicate(item))
      if (target) return target
    } catch {}
    await sleep(300)
  }
  throw new Error('Timed out waiting for renderer target')
}

async function waitExit(child, timeout = 30000) {
  if (child.exitCode !== null) return true
  return Promise.race([
    new Promise(resolve => child.once('exit', () => resolve(true))),
    sleep(timeout).then(() => false),
  ])
}

async function launch(port) {
  const env = {
    ...process.env,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    MANJU_STUDIO_HOME: studioHome,
    MANJU_CDP_PORT: String(port),
  }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(exe, ['.', `--user-data-dir=${path.join(profileRoot, 'chromium')}`], {
    cwd: root,
    env,
    stdio: 'ignore',
    windowsHide: true,
  })
  const home = await waitTarget(port, target => /renderer[\\/]home\.html/i.test(decodeURIComponent(target.url)))
  return { child, home }
}

async function openWriter(port) {
  const homeTarget = await waitTarget(port, target => /renderer[\\/]home\.html/i.test(decodeURIComponent(target.url)))
  const home = connectCdp(homeTarget.webSocketDebuggerUrl)
  await home.ready
  await home.send('Runtime.enable')
  let modes = []
  for (let i = 0; i < 80; i++) {
    modes = await home.evaluate("[...document.querySelectorAll('#mode-grid .mode-card')].map(card => card.dataset.mode)").catch(() => [])
    if (modes.includes('novel')) break
    await sleep(300)
  }
  if (!modes.includes('novel')) throw new Error('Novel mode card missing: ' + JSON.stringify(modes))
  await home.evaluate("[...document.querySelectorAll('#mode-grid .mode-card')].find(card => card.dataset.mode === 'novel').click(); true")
  const novelTarget = await waitTarget(port, target => /novel-mode\.html/i.test(decodeURIComponent(target.url)))
  const novel = connectCdp(novelTarget.webSocketDebuggerUrl)
  await novel.ready
  await novel.send('Runtime.enable')
  let entry = null
  for (let i = 0; i < 60; i++) {
    entry = await novel.evaluate("(() => { const b=document.getElementById('btn-tomato-writer'); const navEl=document.getElementById('nm-nav'); if(!b || !navEl) return null; const r=b.getBoundingClientRect(); const nav=navEl.getBoundingClientRect(); const foot=b.closest('.nav-foot'); const eps=1; return {id:b.id, text:b.textContent.trim(), wired:typeof b.onclick==='function', x:Math.round(r.x), y:Math.round(r.y), width:Math.round(r.width), height:Math.round(r.height), navLeft:Math.round(nav.left), navTop:Math.round(nav.top), navRight:Math.round(nav.right), navBottom:Math.round(nav.bottom), withinNav:r.left>=nav.left-eps && r.top>=nav.top-eps && r.right<=nav.right+eps && r.bottom<=nav.bottom+eps, inFooter:!!foot, lowerLeft:r.left>=nav.left-eps && r.left<nav.left+nav.width/2 && r.top>=nav.top+nav.height/2, footerBottom:foot ? Math.round(foot.getBoundingClientRect().bottom) : null} })()")
    if (entry && entry.wired) break
    await sleep(300)
  }
  if (!entry || !entry.wired) throw new Error('Novel mode entry not wired: ' + JSON.stringify(entry))
  if (!entry.withinNav || !entry.inFooter || !entry.lowerLeft) {
    throw new Error('Novel mode entry is not in the lower-left navigation footer: ' + JSON.stringify(entry))
  }
  await novel.evaluate("document.getElementById('btn-tomato-writer').click(); true")
  novel.close()
  home.close()
  const writerTarget = await waitTarget(port, target => /fanqienovel\.com/i.test(target.url))
  return { writerTarget, entry }
}

async function verifyPageToolLoop(writer, { pageSnapshot, pageAction }) {
  const { frameTree } = await writer.send('Page.getFrameTree')
  const html = `<!doctype html><html><head><title>番茄页面操作测试</title></head><body><main><form id="publish-form"><input id="book-title" name="title" value=""><button id="submit-book" type="submit">提交作品</button></form><output id="submit-status"></output><textarea id="chapter-body"></textarea><div id="rich-editor" contenteditable="true" style="min-height:20px"></div><select id="book-category"><option value="">请选择</option><option value="fantasy">奇幻</option></select><output id="category-status"></output><div><button>重复文案</button><button>重复文案</button></div></main><script>window.__tomatoSmokeClicks=[];document.querySelectorAll('main > div button').forEach((button,index)=>button.addEventListener('click',()=>window.__tomatoSmokeClicks.push(index)));document.getElementById('publish-form').addEventListener('submit',event=>{event.preventDefault();document.getElementById('submit-status').textContent='submitted'});document.getElementById('book-category').addEventListener('change',event=>{document.getElementById('category-status').textContent=event.target.value})</script></body></html>`
  await writer.send('Page.enable')
  await writer.send('Page.setDocumentContent', { frameId: frameTree.frame.id, html })

  const page = await writer.evaluate('(' + pageSnapshot.toString() + ')({})')
  if (!page.ok || page.title !== '番茄页面操作测试') throw new Error('pageSnapshot did not read the DOM fixture')
  const title = page.elements.find((item) => item.id === 'book-title')
  if (!title?.selectorVerified || !title.selector) throw new Error('Snapshot did not return a verified selector for the title input')
  const matchCount = await writer.evaluate('document.querySelectorAll(' + JSON.stringify(title.selector) + ').length')
  if (matchCount !== 1) throw new Error('Generated title selector is not unique: ' + title.selector)

  const fill = await writer.evaluate('(' + pageAction.toString() + ')(' + JSON.stringify({ type: 'fill', selector: title.selector, value: '夜航手记' }) + ')')
  if (!fill.ok) throw new Error('pageAction could not fill the title input: ' + JSON.stringify(fill))
  const afterFill = await writer.evaluate('(' + pageSnapshot.toString() + ')({})')
  if (afterFill.elements.find((item) => item.id === 'book-title')?.value !== '夜航手记') throw new Error('Filled title was not readable in the next snapshot')

  const textarea = afterFill.elements.find((item) => item.id === 'chapter-body')
  const textareaFill = await writer.evaluate('(' + pageAction.toString() + ')(' + JSON.stringify({ type: 'fill', selector: textarea.selector, value: '第一章正文' }) + ')')
  if (!textareaFill.ok || await writer.evaluate('document.getElementById("chapter-body").value') !== '第一章正文') throw new Error('Textarea fill did not persist')

  const editor = afterFill.elements.find((item) => item.id === 'rich-editor')
  const editorFill = await writer.evaluate('(' + pageAction.toString() + ')(' + JSON.stringify({ type: 'fill', selector: editor.selector, value: '富文本正文' }) + ')')
  if (!editorFill.ok || await writer.evaluate('document.getElementById("rich-editor").textContent') !== '富文本正文') throw new Error('Contenteditable fill did not persist')

  const category = afterFill.elements.find((item) => item.id === 'book-category')
  const selection = await writer.evaluate('(' + pageAction.toString() + ')(' + JSON.stringify({ type: 'select', selector: category.selector, value: '奇幻' }) + ')')
  if (!selection.ok || selection.value !== 'fantasy' || await writer.evaluate('document.getElementById("category-status").textContent') !== 'fantasy') throw new Error('Native select did not dispatch a working selection change')

  const buttons = page.elements.filter((item) => item.tag === 'button' && item.text === '重复文案')
  if (buttons.length !== 2 || buttons[0].selector === buttons[1].selector || buttons.some((item) => !item.selectorVerified)) {
    throw new Error('Repeated button labels did not receive distinct verified selectors: ' + JSON.stringify(buttons))
  }
  const click = await writer.evaluate('(' + pageAction.toString() + ')(' + JSON.stringify({ type: 'click', selector: buttons[1].selector }) + ')')
  if (!click.ok) throw new Error('pageAction could not click the selected duplicate button: ' + JSON.stringify(click))
  const clicked = await writer.evaluate('JSON.stringify(window.__tomatoSmokeClicks)')
  if (clicked !== '[1]') throw new Error('Click landed on the wrong duplicate button: ' + clicked)

  const ambiguous = await writer.evaluate('(' + pageAction.toString() + ')(' + JSON.stringify({ type: 'click', selector: 'button' }) + ')')
  if (ambiguous.ok || !String(ambiguous.error || '').includes('匹配多个')) throw new Error('Ambiguous selectors must be rejected')
}

async function verifyNativeInputViaController() {
  const cdpPort = await freePort()
  const controlPort = await freePort()
  const dataDir = path.join(profileRoot, 'native-input-user-data')
  const harnessRoot = path.join(__dirname, 'tomato-writer-harness')
  const env = {
    ...process.env,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    MANJU_STUDIO_HOME: studioHome,
    TOMATO_WRITER_SMOKE_CDP_PORT: String(cdpPort),
    TOMATO_WRITER_SMOKE_CONTROL_PORT: String(controlPort),
  }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(exe, [harnessRoot, '--user-data-dir=' + dataDir], {
    cwd: root,
    env,
    stdio: 'ignore',
    windowsHide: true,
  })
  try {
    const writerTarget = await waitTarget(cdpPort, target => /fanqienovel\.com/i.test(target.url))
    const writer = connectCdp(writerTarget.webSocketDebuggerUrl)
    await writer.ready
    await writer.send('Runtime.enable')
    const html = '<!doctype html><html><head><title>原生输入控制器测试</title></head><body><form id="form" action="https://fanqienovel.com/writer/zone/?native-input-smoke=1"><input id="book-title" name="title" value="smoke"><button id="submit-book" type="submit">提交</button></form><output id="submit-status"></output></body></html>'
    await writer.send('Page.enable')
    const fixture = await postJson('http://127.0.0.1:' + controlPort + '/install-fixture', { html })
    if (!fixture.ok) throw new Error('Native input fixture did not install through the production BrowserWindow: ' + JSON.stringify(fixture))

    const fixtureState = await writer.evaluate('JSON.stringify({ title: document.title, hasInput: Boolean(document.querySelector("#book-title")), url: location.href })')
    const parsedFixtureState = JSON.parse(fixtureState)
    if (!parsedFixtureState.hasInput || parsedFixtureState.title !== '原生输入控制器测试') {
      throw new Error('Native input fixture is not visible in the production BrowserWindow target: ' + fixtureState)
    }

    const health = await getJson('http://127.0.0.1:' + controlPort + '/health')
    if (!health.ok || !health.windowReady) throw new Error('Native input harness did not finish initializing: ' + JSON.stringify(health))
    if (health.title !== parsedFixtureState.title) throw new Error('CDP target and production controller point at different pages: ' + JSON.stringify({ fixture: parsedFixtureState, controller: health }))
    let enter
    try {
      enter = await postJson('http://127.0.0.1:' + controlPort + '/action', { type: 'press', selector: '#book-title', key: 'Enter' })
    } catch (error) {
      throw new Error('Native Enter action failed: ' + error.message)
    }
    if (!enter.ok || enter.nativeInput !== true || enter.keyCode !== 'Enter') throw new Error('Controller did not report native Enter input: ' + JSON.stringify(enter))
    let enterState = null
    for (let attempt = 0; attempt < 20; attempt++) {
      enterState = JSON.parse(await writer.evaluate('JSON.stringify({ status: document.getElementById("submit-status")?.textContent || "", lastKey: document.body.dataset.lastKey || "", active: document.activeElement?.id || "" })'))
      if (enterState.status === 'submitted') break
      await sleep(25)
    }
    if (enterState.status !== 'submitted' || !['Enter', 'Return'].includes(enterState.lastKey)) {
      throw new Error('Production controller Enter did not submit the form fixture: ' + JSON.stringify({ enterState, action: enter }))
    }

    let tab
    try {
      tab = await postJson('http://127.0.0.1:' + controlPort + '/action', { type: 'press', selector: '#book-title', key: 'Tab' })
    } catch (error) {
      throw new Error('Native Tab action failed: ' + error.message)
    }
    if (!tab.ok || tab.nativeInput !== true || tab.keyCode !== 'Tab') throw new Error('Controller did not report native Tab input: ' + JSON.stringify(tab))
    let activeElement = ''
    for (let attempt = 0; attempt < 20; attempt++) {
      activeElement = await writer.evaluate('document.activeElement?.id || ""')
      if (activeElement === 'submit-book') break
      await sleep(25)
    }
    if (activeElement !== 'submit-book') {
      throw new Error('Production controller Tab did not move keyboard focus: ' + JSON.stringify({ activeElement }))
    }
    const screenshot = await writer.send('Page.captureScreenshot', { format: 'png' })
    const screenshotPath = path.join(os.tmpdir(), 'tomato-writer-native-input-' + Date.now() + '.png')
    fs.writeFileSync(screenshotPath, Buffer.from(screenshot.data, 'base64'))
    console.log('PASS native Enter submitted the fixture form; Tab focused the submit button')
    console.log('Native input screenshot: ' + screenshotPath)
    writer.close()
  } finally {
    await closeApp(cdpPort, child)
  }
}

async function closeApp(port, child) {
  try {
    const version = await getJson(`http://127.0.0.1:${port}/json/version`)
    const browser = connectCdp(version.webSocketDebuggerUrl)
    await browser.ready
    await browser.send('Browser.close').catch(() => {})
    browser.close()
  } catch {}
  if (await waitExit(child)) return
  try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }) } catch {}
  await waitExit(child, 10000)
}

async function main() {
  const port = await freePort()
  let child = null
  try {
    let app = await launch(port)
    child = app.child
    console.log('PASS isolated Electron app launched')
    let opened = await openWriter(port)
    console.log('PASS novel navigation entry is wired and positioned in left navigation: ' + JSON.stringify(opened.entry))
    console.log('PASS writer URL opened: ' + opened.writerTarget.url)

    const writer = connectCdp(opened.writerTarget.webSocketDebuggerUrl)
    await writer.ready
    await writer.send('Runtime.enable')
    const browserHelpers = await import('../../core/main-tomato-writer.js')
    await verifyPageToolLoop(writer, browserHelpers)
    console.log('PASS browser tools read a real DOM, return unique selectors, fill input/textarea/contenteditable, select, click, and confirm results')
    await writer.send('Network.enable')
    const write = await writer.send('Network.setCookie', {
      name: cookieName,
      value: cookieValue,
      url: 'https://fanqienovel.com/',
      path: '/',
      secure: true,
      sameSite: 'Lax',
      expires: Math.floor(Date.now() / 1000) + 3600,
    })
    if (!write.success) throw new Error('Could not create marker cookie')
    const before = await writer.send('Network.getCookies', { urls: ['https://fanqienovel.com/'] })
    if (!before.cookies.some(cookie => cookie.name === cookieName && cookie.value === cookieValue)) throw new Error('Marker cookie missing after write')
    writer.close()
    console.log('PASS marker cookie stored in persistent browser partition')

    await closeApp(port, child)
    child = null
    console.log('PASS first Electron instance closed')

    app = await launch(port)
    child = app.child
    console.log('PASS Electron app relaunched with same isolated profile')
    opened = await openWriter(port)
    const writerAgain = connectCdp(opened.writerTarget.webSocketDebuggerUrl)
    await writerAgain.ready
    await writerAgain.send('Network.enable')
    const after = await writerAgain.send('Network.getCookies', { urls: ['https://fanqienovel.com/'] })
    if (!after.cookies.some(cookie => cookie.name === cookieName && cookie.value === cookieValue)) throw new Error('Marker cookie did not survive restart')
    console.log('PASS marker cookie survived full app restart')
    console.log('PASS writer window reopened at: ' + opened.writerTarget.url)
    writerAgain.close()
    await closeApp(port, child)
    child = null
    await verifyNativeInputViaController()
  } finally {
    if (child) await closeApp(port, child)
    const tempRoot = path.resolve(os.tmpdir()) + path.sep
    const profilePath = path.resolve(profileRoot)
    if (!profilePath.startsWith(tempRoot) || !path.basename(profilePath).startsWith('tomato-writer-smoke-')) {
      throw new Error('Refusing to remove unexpected temp profile path: ' + profilePath)
    }
    fs.rmSync(profilePath, { recursive: true, force: true })
  }
}

main().catch(error => {
  console.error('FAIL', error && error.stack || error)
  process.exitCode = 1
})
