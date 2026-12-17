import { callTomatoWriterBrowser } from '../tomato-writer-bridge.js'

function resultFor(label, result) {
  const details = result && typeof result === 'object' ? result : {}
  const summary = typeof details.summary === 'string' && details.summary.trim()
    ? details.summary
    : `已完成番茄作家专区浏览器操作：${label}`
  return {
    ...details,
    ok: details.ok !== false,
    summary,
  }
}

function browserTool({ name, label, desc, kind = 'read', params = {}, method, actionType }) {
  return {
    name,
    label,
    desc,
    kind,
    params,
    async run(_ctx, args = {}) {
      try {
        const input = actionType ? { type: actionType, ...args } : args
        return resultFor(label, await callTomatoWriterBrowser(method, input))
      } catch (error) {
        return {
          ok: false,
          summary: `番茄作家专区浏览器操作失败：${error?.message || String(error)}`,
        }
      }
    },
  }
}

export const TOMATO_BROWSER_TOOLS = [
  browserTool({
    name: 'tomato_browser_open',
    label: '打开番茄作家专区',
    desc: '打开或聚焦持久登录的番茄作家专区浏览器窗口。首次打开进入作家专区首页。',
    method: 'open',
    params: {
      url: '可选；仅支持番茄小说 HTTPS 页面，省略时打开作家专区首页。',
    },
  }),
  browserTool({
    name: 'tomato_browser_read',
    label: '读取番茄页面',
    desc: '读取当前番茄页面的标题、地址、可见文本和交互元素；可选返回 HTML。',
    method: 'snapshot',
    params: {
      includeHtml: '可选；是否在页面快照中附带 HTML，默认 false。',
      selector: '可选；只读取匹配 CSS 选择器的区域。',
      maxChars: '可选；可见文本的最大字符数。',
    },
  }),
  browserTool({
    name: 'tomato_browser_navigate',
    label: '跳转番茄页面',
    desc: '在番茄作家专区持久登录窗口中打开 HTTPS 页面。',
    method: 'navigate',
    params: {
      url: '要打开的番茄小说 HTTPS 页面地址。',
    },
  }),
  browserTool({
    name: 'tomato_browser_screenshot',
    label: '截取番茄页面',
    desc: '将当前番茄页面截图保存为 PNG，返回本地文件位置、尺寸及是否截取完整页面；截图图像本身不会作为图像载荷返回。',
    method: 'screenshot',
    params: {
      fullPage: '可选；是否截取完整页面，默认 false。',
    },
  }),
  browserTool({
    name: 'tomato_browser_click',
    label: '点击番茄页面元素',
    desc: '按 CSS 选择器点击当前番茄页面中的一个元素。',
    kind: 'text',
    method: 'action',
    actionType: 'click',
    params: {
      selector: '要点击的 CSS 选择器。',
    },
  }),
  browserTool({
    name: 'tomato_browser_fill',
    label: '填写番茄页面字段',
    desc: '将文本写入当前番茄页面中匹配 CSS 选择器的输入框。',
    kind: 'text',
    method: 'action',
    actionType: 'fill',
    params: {
      selector: '目标输入框的 CSS 选择器。',
      value: '要填写的文本。',
    },
  }),
  browserTool({
    name: 'tomato_browser_press',
    label: '按下番茄页面按键',
    desc: '先聚焦匹配元素，再发送原生按键事件。支持 Enter、Tab、Escape、方向键、Space、Backspace、Delete、Insert、Home、End、PageUp、PageDown、F1–F24，以及单个字母或数字；完成后读取页面核验结果。',
    kind: 'text',
    method: 'action',
    actionType: 'press',
    params: {
      selector: '接收按键的 CSS 选择器。',
      key: '按键名称。',
    },
  }),
  browserTool({
    name: 'tomato_browser_scroll',
    label: '滚动番茄页面',
    desc: '滚动番茄页面的视口。',
    method: 'action',
    actionType: 'scroll',
    params: {
      direction: '滚动方向：up 或 down。',
      amount: '可选；滚动像素数，默认由页面控制器决定。',
    },
  }),
  browserTool({
    name: 'tomato_browser_select',
    label: '选择番茄页面选项',
    desc: '在番茄页面的下拉选择框中选择给定值。',
    kind: 'text',
    method: 'action',
    actionType: 'select',
    params: {
      selector: '下拉框的 CSS 选择器。',
      value: '要选择的选项值。',
    },
  }),
]
