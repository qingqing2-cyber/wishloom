import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  createTomatoWriterWindowController,
  TOMATO_WRITER_PARTITION,
  TOMATO_WRITER_URL,
} from '../core/main-tomato-writer.js'

function fixture({ failLoad = false, screenshotDir } = {}) {
  const windows = []
  class FakeWindow extends EventEmitter {
    constructor(options) {
      super()
      this.options = options
      this.id = windows.length + 1
      this.destroyed = false
      this.minimized = false
      this.shown = 0
      this.focused = 0
      this.restored = 0
      this.loaded = []
      this.currentUrl = ''
      this.scripts = []
      this.inputEvents = []
      this.navigationHandlers = new Map()
      const webContentsEvents = new Map()
      this.webContents = {
        setWindowOpenHandler: (handler) => { this.popupHandler = handler },
        on: (event, handler) => {
          const handlers = webContentsEvents.get(event) || []
          handlers.push(handler)
          webContentsEvents.set(event, handlers)
          if (event === 'will-navigate' || event === 'will-redirect') this.navigationHandlers.set(event, handler)
        },
        emit: (event, ...args) => { for (const handler of webContentsEvents.get(event) || []) handler(...args) },
        getURL: () => this.currentUrl,
        sendInputEvent: (event) => { this.inputEvents.push(event) },
        executeJavaScript: async (source) => {
          this.scripts.push(source)
          const match = source.match(/\)\(([\s\S]*)\)$/)
          const args = match ? JSON.parse(match[1]) : {}
          if (source.includes('function pageSnapshot')) {
            return {
              ok: true,
              url: this.currentUrl,
              title: '番茄作家专区',
              text: '作品管理',
              truncated: false,
              elements: [],
              ...(args.includeHtml ? { html: '<main>作品管理</main>', htmlTruncated: false } : {}),
            }
          }
          if (source.includes('function pageAction')) {
            return { ok: true, action: args.type, selector: args.selector || '', value: args.value || '', key: args.key || '', focused: true }
          }
          throw new Error('unknown page script')
        },
        capturePage: async () => ({ toPNG: () => {
          const png = Buffer.alloc(24)
          Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png)
          png.writeUInt32BE(1280, 16)
          png.writeUInt32BE(860, 20)
          return png
        } }),
      }
      windows.push(this)
    }
    isDestroyed() { return this.destroyed }
    isMinimized() { return this.minimized }
    restore() { this.restored++; this.minimized = false }
    show() { this.shown++ }
    focus() { this.focused++; this.emit('focus') }
    loadURL(url) {
      this.loaded.push(url)
      if (!failLoad) this.currentUrl = url
      return failLoad ? Promise.reject(new Error('load failed')) : Promise.resolve()
    }
    destroy() {
      this.destroyed = true
      this.emit('closed')
    }
  }
  const controller = createTomatoWriterWindowController({ BrowserWindow: FakeWindow, screenshotDir })
  return { windows, controller }
}

test('opens the official writer URL with isolated persistent site storage', async () => {
  const { windows, controller } = fixture()
  const result = await controller.open()
  assert.equal(windows.length, 1)
  assert.deepEqual(windows[0].loaded, ['https://fanqienovel.com/writer/zone/'])
  assert.equal(TOMATO_WRITER_URL, windows[0].loaded[0])
  assert.equal(TOMATO_WRITER_PARTITION, 'persist:tomato-writer')
  assert.deepEqual(windows[0].options.webPreferences, {
    partition: 'persist:tomato-writer',
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    webSecurity: true,
  })
  assert.equal(windows[0].options.webPreferences.preload, undefined)
  assert.equal(windows[0].shown, 1)
  assert.deepEqual(result, { url: TOMATO_WRITER_URL, reused: false, windowId: 1 })
})

test('reuses and restores an existing writer window without reloading its current page', async () => {
  const { windows, controller } = fixture()
  await controller.open()
  windows[0].minimized = true
  const result = await controller.open()
  assert.equal(windows.length, 1)
  assert.equal(windows[0].restored, 1)
  assert.equal(windows[0].shown, 2)
  assert.equal(windows[0].focused, 2)
  assert.equal(windows[0].loaded.length, 1)
  assert.equal(result.reused, true)
  assert.equal(controller.getWindow(), windows[0])
})

test('closing and reopening creates a new window on the same login partition', async () => {
  const { windows, controller } = fixture()
  await controller.open()
  windows[0].destroy()
  assert.equal(controller.getWindow(), null)
  await controller.open()
  assert.equal(windows.length, 2)
  assert.equal(windows[1].options.webPreferences.partition, 'persist:tomato-writer')
  assert.equal(controller.getWindow(), windows[1])
})

test('a failed load releases the singleton so the next click can retry', async () => {
  const { windows, controller } = fixture({ failLoad: true })
  await assert.rejects(controller.open(), /load failed/)
  assert.equal(windows[0].destroyed, true)
  assert.equal(controller.getWindow(), null)
  await assert.rejects(controller.open(), /load failed/)
  assert.equal(windows.length, 2)
})

test('HTTPS login popups share the site partition and cannot inherit the app preload', async () => {
  const { windows, controller } = fixture()
  await controller.open()
  const popup = windows[0].popupHandler({ url: 'https://fanqienovel.com/passport/login/' })
  assert.equal(popup.action, 'allow')
  assert.deepEqual(popup.overrideBrowserWindowOptions.webPreferences, windows[0].options.webPreferences)
  assert.equal(popup.overrideBrowserWindowOptions.webPreferences.preload, undefined)
  for (const url of ['javascript:alert(1)', 'file:///C:/test.html', 'http://example.com/', 'invalid']) {
    assert.deepEqual(windows[0].popupHandler({ url }), { action: 'deny' })
  }
})

test('Agent browser follows an HTTPS login popup and falls back when it closes', async () => {
  const { windows, controller } = fixture()
  await controller.open()
  const primary = windows[0]
  const popup = new primary.constructor({ title: '番茄登录' })
  popup.currentUrl = 'https://passport.fanqienovel.com/login/'
  primary.webContents.emit('did-create-window', popup, { url: popup.currentUrl })

  assert.equal((await controller.snapshot()).url, popup.currentUrl)
  const action = await controller.action({ type: 'click', selector: '#continue' })
  assert.equal(action.ok, true)
  assert.ok(popup.scripts.some((script) => script.includes('function pageAction')))
  assert.equal(primary.scripts.length, 0)

  await controller.navigate({ url: 'https://fanqienovel.com/writer/books' })
  assert.equal(popup.currentUrl, 'https://fanqienovel.com/writer/books')
  popup.destroy()
  assert.equal((await controller.snapshot()).url, primary.currentUrl)
})

test('non-HTTPS redirects and navigations are blocked', async () => {
  const { windows, controller } = fixture()
  await controller.open()
  for (const eventName of ['will-navigate', 'will-redirect']) {
    let blocked = false
    windows[0].navigationHandlers.get(eventName)({ preventDefault: () => { blocked = true } }, 'file:///C:/private.txt')
    assert.equal(blocked, true)
    let allowed = false
    windows[0].navigationHandlers.get(eventName)({ preventDefault: () => { allowed = true } }, 'https://fanqienovel.com/writer/zone/')
    assert.equal(allowed, false)
  }
})

test('native Enter sends raw keydown, character, and keyup events', async () => {
  const { windows, controller } = fixture()
  const result = await controller.action({ type: 'press', selector: 'input.title', key: 'Enter' })
  assert.equal(result.nativeInput, true)
  assert.equal(result.keyCode, 'Enter')
  assert.deepEqual(windows[0].inputEvents, [
    { type: 'rawKeyDown', keyCode: 'Enter' },
    { type: 'char', keyCode: 'Enter' },
    { type: 'keyUp', keyCode: 'Enter' },
  ])
})

test('Agent-facing controller methods read, navigate, act on, and capture the live page', async (t) => {
  const screenshotDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tomato-writer-controller-'))
  t.after(() => fs.rm(screenshotDir, { recursive: true, force: true }))
  const { windows, controller } = fixture({ screenshotDir })

  const page = await controller.snapshot({ includeHtml: true, maxChars: 2000 })
  assert.equal(page.ok, true)
  assert.equal(page.title, '番茄作家专区')
  assert.match(page.summary, /作品管理/)
  assert.equal(page.html, '<main>作品管理</main>')
  assert.ok(windows[0].scripts[0].includes('function pageSnapshot'))

  const navigation = await controller.navigate({ url: 'https://fanqienovel.com/writer/books' })
  assert.equal(navigation.ok, true)
  assert.equal(windows[0].currentUrl, 'https://fanqienovel.com/writer/books')

  const action = await controller.action({ type: 'fill', selector: 'input.title', value: '新书' })
  assert.equal(action.ok, true)
  assert.equal(action.action, 'fill')
  assert.equal(action.selector, 'input.title')
  assert.ok(windows[0].scripts.some((script) => script.includes('function pageAction')))

  const press = await controller.action({ type: 'press', selector: 'input.title', key: 'Tab' })
  assert.deepEqual(windows[0].inputEvents, [
    { type: 'rawKeyDown', keyCode: 'Tab' },
    { type: 'keyUp', keyCode: 'Tab' },
  ])
  assert.equal(press.nativeInput, true)
  assert.equal(press.keyCode, 'Tab')
  assert.equal(press.focused, true)
  await assert.rejects(controller.action({ type: 'press', selector: 'input.title', key: 'DefinitelyNotAKey' }), /不支持的键盘按键/)

  const capture = await controller.screenshot()
  assert.equal(capture.ok, true)
  assert.equal(capture.fullPage, false)
  assert.equal(capture.width, 1280)
  assert.equal(capture.height, 860)
  assert.equal((await fs.stat(capture.file)).isFile(), true)
})

test('browser controller only navigates to HTTPS Tomato domains', async () => {
  const { windows, controller } = fixture()
  await assert.rejects(controller.navigate({ url: 'http://fanqienovel.com/writer/books' }), /只允许.*HTTPS/)
  await assert.rejects(controller.navigate({ url: 'https://example.com/' }), /只允许.*HTTPS/)
  await assert.rejects(controller.open({ url: 'https://notfanqienovel.com/' }), /只允许.*HTTPS/)
  assert.equal(windows.length, 0)
})

test('page tools surface load errors when no writer page can be opened', async () => {
  const { windows, controller } = fixture({ failLoad: true })
  await assert.rejects(controller.snapshot(), /load failed/)
  assert.equal(windows.length, 1)
  assert.equal(windows[0].destroyed, true)
  assert.equal(controller.getWindow(), null)
})
