// 隔离组件集成验收：生产蓝图 DOM 函数 + 生产 preload + 真实蓝图 IPC/磁盘。
// 不启动 main.js，避免第二个应用启动时关闭用户正在用的本地模型服务。
// 跑法：node_modules/electron/dist/electron.exe tests/e2e/blueprint-form.cjs
// --baseline 使用修复前快照的章节匹配函数，应重现表单空白，退出码为 1。
const { app, BrowserWindow, ipcMain } = require('electron')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const ROOT = path.resolve(__dirname, '../..')
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'manju-blueprint-form-'))
const OUT = path.join(__dirname, 'out')
const baseline = process.argv.includes('--baseline')
const results = []
process.env.MANJU_STUDIO_HOME = HOME
app.setPath('userData', path.join(HOME, 'chromium'))
fs.mkdirSync(OUT, { recursive: true })

function check(name, ok, actual) {
  results.push({ name, ok: Boolean(ok), actual })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify(actual)}`)
}
async function until(fn, timeout = 7000) {
  const deadline = Date.now() + timeout
  do {
    const result = await fn()
    if (result) return result
    await new Promise((resolve) => setTimeout(resolve, 50))
  } while (Date.now() < deadline)
  throw new Error('等待表单状态超时')
}

let win
app.whenReady().then(async () => {
  try {
    const store = await import(pathToFileURL(path.join(ROOT, 'core/store.js')).href)
    const bp = await import(pathToFileURL(path.join(ROOT, 'core/blueprint.js')).href)
    const project = store.createProject({
      title: '蓝图表单测试（示例数据）', mode: 'novel',
      chapters: [
        { id: 'C1257', name: '第一千零二十四章 三日', volume: 4 },
        { id: 'C1258', name: '第一千零二十五章 签了就是', volume: 4 },
      ],
    })
    const entry = { id: 'CH562042', title: '第一千零二十五章 签了就是（卷四·剧情5·清算·灵气复苏第十七月）' }
    const expected = {
      role: '推进', purpose: '核对签名与名册，让线索向前推进。',
      keyEvents: '去小屋找签名单\n把名字与半印对齐', characters: '主角\n管卷者',
      relationships: '主角与管卷者：从询问变成相互试探。', hook: '签名的人究竟是谁？',
      state: '两张纸并摆灯下，三日之期已记下。', threads: '半印\n签名单\n三日期限',
    }
    bp.patchBlueprint(project.id, 'C1258', expected)
    const handle = (channel, fn) => ipcMain.handle(channel, async (_event, ...args) => {
      try { return { ok: true, data: await fn(...args) } }
      catch (error) { return { ok: false, error: error.message } }
    })
    handle('blueprint:fields', () => bp.BLUEPRINT_FIELDS)
    handle('blueprint:list', (id) => bp.readBlueprints(id))
    handle('blueprint:save', (id, chapterId, patch) => bp.patchBlueprint(id, chapterId, patch))

    const source = fs.readFileSync(path.join(ROOT, 'renderer/novel-mode.js'), 'utf8')
    const start = source.indexOf('let bpFieldsCache = null')
    const end = source.indexOf('// ================================================================== 线索板', start)
    if (start < 0 || end < 0) throw new Error('生产蓝图函数边界已变化，请更新验收入口')
    let formSource = source.slice(start, end)
    if (baseline) {
      const previous = fs.readFileSync(path.join(ROOT, 'renderer/novel-mode.blueprint-lookup.bak.js'), 'utf8')
      const a = previous.indexOf('function chapterIdOfEntry(entry) {')
      const b = previous.indexOf('\nfunction blueprintBlock(entry)', a)
      const currentA = formSource.indexOf('function chapterIdOfEntry(entry) {')
      const currentB = formSource.indexOf('\nfunction blueprintBlock(entry)', currentA)
      if ([a, b, currentA, currentB].some((value) => value < 0)) throw new Error('基线函数边界已变化')
      formSource = formSource.slice(0, currentA) + previous.slice(a, b) + formSource.slice(currentB)
    }
    const moduleFile = path.join(HOME, 'blueprint-form.mjs')
    fs.writeFileSync(moduleFile, [
      `import { chapterIdForOutline } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'renderer/chapter-identity.js')).href)}`,
      'const api = window.manju;',
      `const state = ${JSON.stringify({ projectId: project.id, project, bps: null })};`,
      'function $(selector) { return document.querySelector(selector) }',
      'function el(tag, cls, text) { const node = document.createElement(tag); if (cls) node.className = cls; if (text != null) node.textContent = text; return node }',
      'function unwrap(result) { if (!result || result.ok === false) throw new Error(result?.error || "IPC failed"); return result.data }',
      'function toast(message) { document.getElementById("errors").textContent += String(message) }',
      'function paintSaveState(kind, text) { document.getElementById("save-state").textContent = text }',
      'function trackDebounce() {}',
      formSource,
      `const entry = ${JSON.stringify(entry)};`,
      'window.showBlueprint = () => document.getElementById("form").replaceChildren(blueprintBlock(entry));',
      'window.showBlueprint();',
    ].join('\n'), 'utf8')
    const htmlFile = path.join(HOME, 'blueprint-form.html')
    fs.writeFileSync(htmlFile, `<!doctype html><html><head><meta charset="UTF-8"><link rel="stylesheet" href="${pathToFileURL(path.join(ROOT, 'renderer/novel-mode.css')).href}"></head><body style="padding:24px"><h3>蓝图表单集成验收 · 示例数据</h3><div id="form"></div><p id="save-state"></p><p id="errors"></p><script type="module" src="${pathToFileURL(moduleFile).href}"></script></body></html>`, 'utf8')
    win = new BrowserWindow({ show: false, width: 1500, height: 900, webPreferences: {
      preload: path.join(ROOT, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true,
    } })
    await win.loadFile(htmlFile)
    const fields = await until(() => win.webContents.executeJavaScript(`document.querySelectorAll('.bp-input').length === 8 && [...document.querySelectorAll('.bp-input')].map(input => input.value)`))
    const values = bp.BLUEPRINT_FIELDS.map((field) => expected[field.key])
    check('生产表单加载八格实际内容而非占位符', JSON.stringify(fields) === JSON.stringify(values), { populated: fields.filter(Boolean).length, total: fields.length })
    if (!baseline && results[0].ok) {
      const newHook = '签名旁的半印还有另一半。'
      await win.webContents.executeJavaScript(`(() => { const input = document.querySelectorAll('.bp-input')[5]; input.value = ${JSON.stringify(newHook)}; input.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
      await until(async () => bp.readBlueprints(project.id).byId.C1258?.hook === newHook)
      const saved = bp.readBlueprints(project.id).byId
      check('编辑后按章节 ID 落盘，未写到章纲文档 ID', saved.C1258.hook === newHook && !saved[entry.id], Object.keys(saved))
      check('保存一格时保留其余七格', bp.BLUEPRINT_FIELDS.filter((field) => field.key !== 'hook').every((field) => saved.C1258[field.key] === expected[field.key]), true)
      await win.webContents.executeJavaScript('window.showBlueprint(); true')
      const reopened = await until(() => win.webContents.executeJavaScript(`document.querySelectorAll('.bp-input').length === 8 && [...document.querySelectorAll('.bp-input')].map(input => input.value)`))
      check('重新打开表单可读回刚保存的内容', reopened[5] === newHook, reopened[5])
      const errors = await win.webContents.executeJavaScript('document.getElementById("errors").textContent')
      check('表单读取及保存期间没有 IPC 错误', !errors, errors)
      fs.writeFileSync(path.join(OUT, 'blueprint-form.png'), (await win.webContents.capturePage()).toPNG())
    }
  } catch (error) {
    check('验收脚本完成', false, error.stack || String(error))
  } finally {
    if (win && !win.isDestroyed()) win.destroy()
    fs.writeFileSync(path.join(OUT, baseline ? 'blueprint-form-baseline-report.json' : 'blueprint-form-report.json'), JSON.stringify(results, null, 2), 'utf8')
    try { fs.rmSync(HOME, { recursive: true, force: true }) } catch { /* Chromium profile may still be locked until exit. */ }
    const failures = results.filter((result) => !result.ok).length
    console.log(`${results.length - failures}/${results.length} 项通过${baseline ? '（修复前基线，预期复现空白）' : ''}`)
    app.exit(failures ? 1 : 0)
  }
})
