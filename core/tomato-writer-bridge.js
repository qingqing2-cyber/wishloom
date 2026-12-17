const TOMATO_WRITER_METHODS = new Set([
  'open',
  'snapshot',
  'navigate',
  'action',
  'screenshot',
])

let tomatoWriterBrowser = null

/** Attach the main-process BrowserWindow controller used by Agent tools. */
export function attachTomatoWriterBrowser(controller) {
  if (controller == null || typeof controller !== 'object') {
    throw new TypeError('番茄作家专区浏览器控制器必须是对象')
  }
  tomatoWriterBrowser = controller
  return () => {
    if (tomatoWriterBrowser === controller) tomatoWriterBrowser = null
  }
}

/** Call one explicitly supported controller method from the Agent tool layer. */
export async function callTomatoWriterBrowser(method, args = {}) {
  const name = String(method || '')
  if (!TOMATO_WRITER_METHODS.has(name)) {
    throw new Error(`不支持的番茄浏览器操作：${name || '(empty)'}`)
  }
  const controller = tomatoWriterBrowser
  const operation = controller?.[name]
  if (typeof operation !== 'function') {
    throw new Error(`番茄作家专区浏览器控制器尚未绑定或缺少 ${name} 方法`)
  }
  return await operation.call(controller, args)
}

export const TOMATO_WRITER_BROWSER_METHODS = Object.freeze([...TOMATO_WRITER_METHODS])
