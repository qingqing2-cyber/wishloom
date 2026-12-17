import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export const TOMATO_WRITER_URL = 'https://fanqienovel.com/writer/zone/'
export const TOMATO_WRITER_PARTITION = 'persist:tomato-writer'

const WINDOW_TITLE = '番茄作家专区'
const WINDOW_SIZE = { width: 1280, height: 860, minWidth: 960, minHeight: 640 }

function electronKeyCode(rawKey) {
  const key = String(rawKey || '').trim()
  if (/^[a-z0-9]$/i.test(key)) return key.toUpperCase()
  if (/^f(?:[1-9]|1[0-9]|2[0-4])$/i.test(key)) return key.toUpperCase()
  const aliases = {
    enter: 'Enter', return: 'Return', tab: 'Tab', escape: 'Esc', esc: 'Esc',
    space: 'Space', backspace: 'Backspace', delete: 'Delete', insert: 'Insert',
    home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown',
    arrowup: 'Up', up: 'Up', arrowdown: 'Down', down: 'Down',
    arrowleft: 'Left', left: 'Left', arrowright: 'Right', right: 'Right',
  }
  const code = aliases[key.toLowerCase()]
  if (code) return code
  throw new TypeError('不支持的键盘按键：' + (key || '(empty)'))
}

function secureWebPreferences() {
  return {
    partition: TOMATO_WRITER_PARTITION,
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    webSecurity: true,
  }
}

function isHttpsUrl(raw) {
  try {
    return new URL(String(raw)).protocol === 'https:'
  } catch {
    return false
  }
}

function writerUrl(raw) {
  let url
  try {
    url = new URL(String(raw || ''))
  } catch {
    throw new TypeError('番茄作家专区地址无效')
  }
  const host = url.hostname.toLowerCase()
  if (url.protocol !== 'https:' || !(host === 'fanqienovel.com' || host.endsWith('.fanqienovel.com'))) {
    throw new TypeError('只允许打开番茄小说 HTTPS 页面')
  }
  url.username = ''
  url.password = ''
  return url.toString()
}

export function pageSnapshot({ selector = '', includeHtml = false, maxChars = 12000 } = {}) {
  const limit = Math.max(500, Math.min(30000, Number(maxChars) || 12000))
  const cssString = (value) => `"${String(value)
    .replace(/\0/g, '\\fffd ')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\a ')
    .replace(/\r/g, '\\d ')
    .replace(/\f/g, '\\c ')}"`
  const matchesOnlyElement = (candidate, element) => {
    try {
      const matches = document.querySelectorAll(candidate)
      return matches.length === 1 && matches[0] === element
    } catch {
      return false
    }
  }
  const selectorFor = (element) => {
    const tag = element.tagName.toLowerCase()
    const attributes = ['id', 'data-testid', 'data-test', 'data-qa', 'name', 'aria-label', 'placeholder', 'title']
    for (const attribute of attributes) {
      const value = element.getAttribute(attribute)
      if (!value) continue
      const candidate = `${tag}[${attribute}=${cssString(value)}]`
      if (candidate.length <= 1000 && matchesOnlyElement(candidate, element)) return candidate
    }
    const segments = []
    let current = element
    while (current && current.nodeType === 1) {
      const currentTag = current.tagName.toLowerCase()
      const parent = current.parentElement
      if (!parent) {
        segments.unshift(currentTag)
        break
      }
      const sameTagSiblings = [...parent.children].filter((sibling) => sibling.tagName === current.tagName)
      const index = sameTagSiblings.indexOf(current) + 1
      segments.unshift(`${currentTag}:nth-of-type(${index})`)
      current = parent
    }
    const candidate = segments.join(' > ')
    if (candidate.length <= 1000 && matchesOnlyElement(candidate, element)) return candidate
    return ''
  }
  let root = document.body || document.documentElement
  if (selector) {
    try {
      root = document.querySelector(selector)
    } catch (error) {
      return { ok: false, error: `CSS 选择器无效：${error.message}` }
    }
    if (!root) return { ok: false, error: `找不到页面元素：${selector}` }
  }
  const text = String(root?.innerText || root?.textContent || '').trim()
  const elements = [...(root?.querySelectorAll?.('button, a, input, textarea, select, [role="button"], [contenteditable="true"]') || [])]
    .filter((element) => {
      const style = getComputedStyle(element)
      const rect = element.getBoundingClientRect()
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0
    })
    .slice(0, 100)
    .map((element) => {
      const tag = element.tagName.toLowerCase()
      const type = tag === 'input' ? String(element.type || 'text').toLowerCase() : ''
      const label = element.getAttribute('aria-label') || element.getAttribute('title') || ''
      const item = {
        tag,
        type,
        text: String(element.innerText || element.textContent || '').trim().slice(0, 300),
        label,
        id: element.id || '',
        name: element.getAttribute('name') || '',
        placeholder: element.getAttribute('placeholder') || '',
        disabled: Boolean(element.disabled),
      }
      item.selector = selectorFor(element)
      item.selectorVerified = Boolean(item.selector)
      if (tag === 'input' || tag === 'textarea' || tag === 'select') {
        if (type !== 'password') item.value = String(element.value || '').slice(0, 500)
      }
      if (tag === 'a') item.href = element.href || ''
      return item
    })
  const html = includeHtml ? String(root?.innerHTML || '').slice(0, limit) : undefined
  return {
    ok: true,
    url: location.href,
    title: document.title,
    text: text.slice(0, limit),
    truncated: text.length > limit,
    elements,
    ...(includeHtml ? { html, htmlTruncated: String(root?.innerHTML || '').length > limit } : {}),
  }
}

export function pageAction({ type, selector = '', value = '', key = '', direction = 'down', amount = 500 } = {}) {
  const action = String(type || '').toLowerCase()
  if (action === 'scroll') {
    const pixels = Math.max(1, Math.min(3000, Number(amount) || 500))
    const delta = String(direction).toLowerCase() === 'up' ? -pixels : pixels
    window.scrollBy({ top: delta, left: 0, behavior: 'instant' })
    return { ok: true, action, direction: delta < 0 ? 'up' : 'down', amount: pixels, scrollY: window.scrollY }
  }
  if (!selector || String(selector).length > 1000) return { ok: false, error: '需要长度不超过 1000 字符的 CSS 选择器' }
  let matches
  try {
    matches = [...document.querySelectorAll(selector)]
  } catch (error) {
    return { ok: false, error: `CSS 选择器无效：${error.message}` }
  }
  if (!matches.length) return { ok: false, error: `找不到页面元素：${selector}` }
  if (matches.length > 1) return { ok: false, error: `CSS 选择器匹配多个页面元素：${selector}` }
  const element = matches[0]

  if (action === 'click') {
    element.click()
    return { ok: true, action, selector, text: String(element.innerText || element.textContent || '').trim().slice(0, 300) }
  }
  if (action === 'fill') {
    const text = String(value)
    element.focus()
    if (element.isContentEditable) {
      element.textContent = text
      element.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }))
    } else if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
      const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set
      if (setter) setter.call(element, text)
      else element.value = text
      element.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }))
      element.dispatchEvent(new Event('change', { bubbles: true }))
    } else {
      return { ok: false, error: '目标不是可填写的输入框或可编辑区域' }
    }
    return { ok: true, action, selector, value: String(element.value ?? element.textContent ?? '').slice(0, 500) }
  }
  if (action === 'press') {
    const keyName = String(key || '').trim()
    if (!keyName || keyName.length > 40) return { ok: false, error: '需要有效的按键名称' }
    element.focus()
    if (document.activeElement !== element) return { ok: false, error: '目标元素无法取得键盘焦点' }
    return { ok: true, action, selector, key: keyName, focused: true }
  }
  if (action === 'select') {
    if (!(element instanceof HTMLSelectElement)) return { ok: false, error: '目标不是下拉选择框' }
    const optionValue = String(value)
    const option = [...element.options].find((item) => item.value === optionValue || item.label === optionValue)
    if (!option) return { ok: false, error: `下拉选项不存在：${optionValue}` }
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
    if (setter) setter.call(element, option.value)
    else element.value = option.value
    element.dispatchEvent(new Event('input', { bubbles: true }))
    element.dispatchEvent(new Event('change', { bubbles: true }))
    return { ok: true, action, selector, value: element.value, label: option.label }
  }
  return { ok: false, error: `不支持的番茄页面操作：${action || '(empty)'}` }
}

/**
 * Creates one isolated Electron window for the Tomato writer site.
 * The persistent partition keeps its cookies and site storage across app restarts.
 */
export function createTomatoWriterWindowController({
  BrowserWindow,
  getParent = () => null,
  iconPath = '',
  hasIcon = () => false,
  screenshotDir = () => path.join(os.tmpdir(), 'manju-tomato-writer', 'screenshots'),
}) {
  if (typeof BrowserWindow !== 'function') throw new TypeError('BrowserWindow is required')

  let browserWindow = null
  let activeWindow = null
  const trackedWindows = []

  function isLiveWindow(window) {
    return Boolean(window && typeof window.isDestroyed === 'function' && !window.isDestroyed())
  }

  function markActive(window) {
    if (!isLiveWindow(window)) return
    activeWindow = window
    const index = trackedWindows.indexOf(window)
    if (index >= 0) trackedWindows.splice(index, 1)
    trackedWindows.push(window)
  }

  function currentWindow() {
    if (isLiveWindow(activeWindow)) return activeWindow
    activeWindow = [...trackedWindows].reverse().find(isLiveWindow) || (isLiveWindow(browserWindow) ? browserWindow : null)
    return activeWindow
  }

  function popupHandler() {
    return ({ url }) => {
      if (!isHttpsUrl(url)) return { action: 'deny' }
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          title: WINDOW_TITLE,
          autoHideMenuBar: true,
          webPreferences: secureWebPreferences(),
        },
      }
    }
  }

  function trackWindow(opened, { primary = false } = {}) {
    if (!opened || opened.isDestroyed()) return
    if (primary) browserWindow = opened
    if (!trackedWindows.includes(opened)) trackedWindows.push(opened)
    markActive(opened)
    opened.once('closed', () => {
      const index = trackedWindows.indexOf(opened)
      if (index >= 0) trackedWindows.splice(index, 1)
      if (browserWindow === opened) browserWindow = null
      if (activeWindow === opened) {
        activeWindow = [...trackedWindows].reverse().find(isLiveWindow) || (isLiveWindow(browserWindow) ? browserWindow : null)
      }
    })
    opened.on('focus', () => markActive(opened))
    opened.webContents.setWindowOpenHandler(popupHandler())
    const keepNavigationSecure = (event, url) => {
      if (!isHttpsUrl(url)) event.preventDefault()
    }
    opened.webContents.on('will-navigate', keepNavigationSecure)
    opened.webContents.on('will-redirect', keepNavigationSecure)
    opened.webContents.on('did-create-window', (childWindow) => trackWindow(childWindow))
  }

  async function open({ url } = {}) {
    const requestedUrl = url == null || String(url).trim() === '' ? '' : writerUrl(url)
    if (browserWindow && !browserWindow.isDestroyed()) {
      markActive(browserWindow)
      if (requestedUrl && browserWindow.webContents.getURL?.() !== requestedUrl) {
        await browserWindow.loadURL(requestedUrl)
      }
      if (browserWindow.isMinimized()) browserWindow.restore()
      browserWindow.show()
      browserWindow.focus()
      return { url: browserWindow.webContents.getURL?.() || requestedUrl || TOMATO_WRITER_URL, reused: true, windowId: browserWindow.id }
    }

    const options = {
      ...WINDOW_SIZE,
      title: WINDOW_TITLE,
      autoHideMenuBar: true,
      show: false,
      webPreferences: secureWebPreferences(),
    }
    const parent = getParent()
    if (parent && !parent.isDestroyed()) options.parent = parent
    if (iconPath && hasIcon(iconPath)) options.icon = iconPath

    const opened = new BrowserWindow(options)
    browserWindow = opened
    trackWindow(opened, { primary: true })

    try {
      const loading = opened.loadURL(requestedUrl || TOMATO_WRITER_URL)
      opened.show()
      opened.focus()
      await loading
    } catch (error) {
      if (browserWindow === opened) browserWindow = null
      if (!opened.isDestroyed()) opened.destroy()
      throw error
    }

    return { url: opened.webContents.getURL?.() || requestedUrl || TOMATO_WRITER_URL, reused: false, windowId: opened.id }
  }

  async function ensureWindow() {
    let opened = currentWindow()
    if (!opened) {
      await open()
      opened = currentWindow()
    }
    if (!opened) throw new Error('番茄作家专区窗口未能打开')
    return opened
  }

  async function snapshot(options = {}) {
    const opened = await ensureWindow()
    const normalized = {
      selector: String(options.selector || ''),
      includeHtml: options.includeHtml === true,
      maxChars: Number(options.maxChars) || 12000,
    }
    const data = await opened.webContents.executeJavaScript(`(${pageSnapshot.toString()})(${JSON.stringify(normalized)})`, true)
    if (!data?.ok) throw new Error(data?.error || '读取番茄页面失败')
    const excerpt = data.text ? data.text.slice(0, 1600) : '当前页面没有可见文本'
    return {
      ...data,
      summary: `番茄页面：${data.title || '(无标题)'}\n${data.url}\n${excerpt}${data.truncated ? '\n[文本已截断]' : ''}`,
    }
  }

  async function navigate({ url } = {}) {
    const targetUrl = writerUrl(url)
    const opened = await ensureWindow()
    await opened.loadURL(targetUrl)
    return { ok: true, url: opened.webContents.getURL?.() || targetUrl, summary: `已打开番茄页面：${targetUrl}` }
  }

  async function action(options = {}) {
    const opened = await ensureWindow()
    const actionType = String(options.type || '').toLowerCase()
    const keyCode = actionType === 'press' ? electronKeyCode(options.key) : ''
    const data = await opened.webContents.executeJavaScript(`(${pageAction.toString()})(${JSON.stringify(options)})`, true)
    if (!data?.ok) throw new Error(data?.error || '番茄页面操作失败')
    if (actionType === 'press') {
      if (typeof opened.isVisible === 'function' && !opened.isVisible()) opened.show()
      if (typeof opened.focus === 'function') opened.focus()
      const contents = opened.webContents
      if (typeof opened.focusOnWebView === 'function') opened.focusOnWebView()
      if (typeof contents.focus === 'function') contents.focus()
      if (typeof contents.isFocused === 'function') {
        let attempts = 0
        while (!contents.isFocused() && attempts < 20) {
          await new Promise(resolve => setTimeout(resolve, 10))
          attempts++
        }
        if (!contents.isFocused()) throw new Error('番茄页面没有取得键盘焦点，原生按键未发送')
      }
      if (typeof contents.sendInputEvent !== 'function') throw new Error('当前浏览器窗口不支持原生键盘输入')
      await new Promise(resolve => setTimeout(resolve, 50))
      contents.sendInputEvent({ type: 'rawKeyDown', keyCode })
      if (/^[A-Z0-9]$/.test(keyCode) || keyCode === 'Enter') contents.sendInputEvent({ type: 'char', keyCode })
      contents.sendInputEvent({ type: 'keyUp', keyCode })
      return { ...data, nativeInput: true, keyCode, summary: '已发送原生按键：' + data.key + '（' + data.selector + '）' }
    }
    return { ...data, summary: `已完成番茄页面操作：${data.action}${data.selector ? `（${data.selector}）` : ''}` }
  }

  async function screenshot({ fullPage = false } = {}) {
    const opened = await ensureWindow()
    const contents = opened.webContents
    let png = null
    let capturedFullPage = false
    if (fullPage && contents.debugger?.sendCommand) {
      let attachedHere = false
      try {
        if (!contents.debugger.isAttached()) {
          contents.debugger.attach('1.3')
          attachedHere = true
        }
        const metrics = await contents.debugger.sendCommand('Page.getLayoutMetrics')
        const size = metrics.cssContentSize || metrics.contentSize
        if (size?.width && size?.height) {
          const result = await contents.debugger.sendCommand('Page.captureScreenshot', {
            format: 'png',
            fromSurface: true,
            captureBeyondViewport: true,
            clip: { x: 0, y: 0, width: size.width, height: size.height, scale: 1 },
          })
          if (result?.data) {
            png = Buffer.from(result.data, 'base64')
            capturedFullPage = true
          }
        }
      } catch {
        png = null
      } finally {
        if (attachedHere && contents.debugger.isAttached()) contents.debugger.detach()
      }
    }
    if (!png) png = (await contents.capturePage()).toPNG()
    const directory = typeof screenshotDir === 'function' ? screenshotDir() : screenshotDir
    await fs.mkdir(directory, { recursive: true })
    const file = path.join(directory, `tomato-${Date.now()}-${Math.random().toString(16).slice(2)}.png`)
    await fs.writeFile(file, png)
    const width = png.length >= 24 ? png.readUInt32BE(16) : 0
    const height = png.length >= 24 ? png.readUInt32BE(20) : 0
    return {
      ok: true,
      file,
      width,
      height,
      fullPage: capturedFullPage,
      summary: `已截取番茄页面${capturedFullPage ? '完整页面' : '当前视口'}（${width}×${height}），图片已保存。`,
    }
  }

  return {
    open,
    snapshot,
    navigate,
    action,
    screenshot,
    getWindow: () => isLiveWindow(browserWindow) ? browserWindow : null,
  }
}
