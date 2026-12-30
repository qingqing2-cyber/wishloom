/**
 * 第三条剪辑路线 · 真软件 UI 验收（2026-12-25）
 *
 * 启动真的 `electron .`（真 main.js / 真 renderer/index.html），用 CDP 在真窗口里：
 *   URL ?project= 打开测试项目 → 点「剪辑」页签 → 检查路线选项框出现三项且当前=内嵌剪辑台
 *   → 切到剪映草稿再切回内嵌剪辑台（验证 edit:setRoute 真存盘）→ 点「打开剪辑台」进工作台 → 截图。
 *
 * 跑法：node core/timeline/route-ui.e2e.cjs
 */
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const WebSocket = require('ws')
const { pathToFileURL } = require('node:url')

const ROOT = path.resolve(__dirname, '..', '..')
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-route-ui-'))
// 父进程写测试项目也必须用临时数据根（否则会写进用户真实 userdata）
process.env.MANJU_STUDIO_HOME = HOME
const OUT = path.join(ROOT, 'tests', 'e2e', 'out')
fs.mkdirSync(OUT, { recursive: true })
const PORT = 9413
let bad = 0
const pass = (m) => console.log(`  ✓ ${m}`)
const fail = (m) => { bad += 1; console.log(`  ✗ ${m}`) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function httpJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let s = ''
      res.on('data', (c) => (s += c))
      res.on('end', () => { try { resolve(JSON.parse(s)) } catch (e) { reject(e) } })
    }).on('error', reject)
  })
}

async function waitTarget(timeoutMs) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    try {
      const list = await httpJson(`http://127.0.0.1:${PORT}/json/list`)
      const page = list.find((t) => t.type === 'page' && /index\.html|home\.html/.test(t.url))
      if (page?.webSocketDebuggerUrl) return page
    } catch { /* 还没起来 */ }
    await sleep(400)
  }
  return null
}

function connect(url) {
  const ws = new WebSocket(url)
  let id = 0
  const waiting = new Map()
  ws.on('message', (raw) => {
    let msg
    try { msg = JSON.parse(String(raw)) } catch { return }
    if (msg.id && waiting.has(msg.id)) {
      const { resolve, reject } = waiting.get(msg.id)
      waiting.delete(msg.id)
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result)
    }
  })
  const ready = new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej) })
  return {
    ready,
    send(method, params) {
      const myId = ++id
      return new Promise((resolve, reject) => {
        waiting.set(myId, { resolve, reject })
        ws.send(JSON.stringify({ id: myId, method, params: params || {} }))
        setTimeout(() => { if (waiting.has(myId)) { waiting.delete(myId); reject(new Error('CDP 超时: ' + method)) } }, 20000)
      })
    },
    async eval(expr) {
      const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' :: ' + (r.exceptionDetails.exception?.description || ''))
      return r.result.value
    },
    close() { try { ws.close() } catch { /* ignore */ } },
  }
}

async function main() {
  const store = await import(pathToFileURL(path.join(ROOT, 'core/store.js')).href)
  store.writeProject({
    id: 'p-route-ui', title: '路线UI验收', aspectRatio: '9:16',
    chapters: [{ id: 'C01', name: '第1集', editRoute: 'timeline' }],
    shots: [
      { id: 'EP01-S01', chapterId: 'C01', duration: 3, subtitle: '第一句', video: { versions: [{ n: 1, file: 'v/1.mp4' }], current: 1 } },
    ],
  })

  const exe = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe')
  const env = { ...process.env, MANJU_STUDIO_HOME: HOME, MANJU_CDP_PORT: String(PORT) }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn(exe, ['.', `--user-data-dir=${path.join(HOME, 'chromium')}`, '--disable-gpu', '--no-sandbox'], {
    cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  })
  let out = ''
  child.stdout.on('data', (c) => { out += String(c) })
  child.stderr.on('data', (c) => { out += String(c) })
  let cdp = null
  try {
    const target = await waitTarget(25000)
    if (!target) throw new Error('CDP 没起来：' + out.slice(0, 600))
    cdp = connect(target.webSocketDebuggerUrl)
    await cdp.ready
    await cdp.send('Page.enable')
    const nav = await cdp.eval(`location.href = new URL('index.html?project=p-route-ui', location.href).href; true`)
    void nav
    await sleep(2200)

    // 等书架上项目被 query 打开 + tab 的事件真正绑好（boot 末尾才绑 onclick）
    const opened = await (async () => {
      const t0 = Date.now()
      while (Date.now() - t0 < 30000) {
        const ok = await cdp.eval(`!!document.querySelector('.tab[data-tab="edit"]') && typeof document.querySelector('.tab[data-tab="edit"]').onclick === 'function' && !document.querySelector('#shelf')?.offsetParent`).catch(() => false)
        if (ok) return true
        await sleep(400)
      }
      return false
    })()
    opened ? pass('真应用通过 ?project= 打开测试项目（tab 事件已就绪）') : fail('项目没打开或 boot 还没绑 tab')

    // 首次启动会弹「欢迎许愿台」引导层，先跳过，否则截图/点击都被它挡着
    const skip = await cdp.eval(`(() => {
      const b = document.querySelector('#btn-wz-skip')
      if (b && typeof b.onclick === 'function') b.click()
      const m = document.querySelector('#modal-wizard')
      if (m) m.classList.remove('show')
      return true
    })()`).catch(() => false)
    if (skip) { console.log('  · 已跳过首次欢迎层'); await sleep(500) }
    const dbg0 = await cdp.eval(`(() => ({
      href: location.href,
      tabs: [...document.querySelectorAll('.tab')].map(t => [t.dataset.tab, t.className, !!t.offsetParent]),
      active: document.querySelector('.tab.active')?.dataset.tab || '',
      cards: (document.querySelector('#cards')?.innerText || '').slice(0, 120),
      toolbar: (document.querySelector('#tab-toolbar')?.innerText || '').slice(0, 120),
      flow: !!document.querySelector('.edit-flow-bar'),
      shelf: !!document.querySelector('#shelf')?.offsetParent,
    }))()`).catch((e) => ({ err: String(e?.message || e) }))
    console.log('DBG0', JSON.stringify(dbg0))
    const dbgList = await cdp.eval(`(async () => {
      const r = await window.manju.listProjects()
      const one = await window.manju.readProject('p-route-ui')
      return { list: (r.data || []).map(p => ({ id: p.id, mode: p.mode, title: p.title })), readOk: one.ok, readTitle: one.data?.title, header: (document.querySelector('#header')?.innerText || '').slice(0, 80) }
    })()`).catch((e) => ({ err: String(e?.message || e) }))
    console.log('DBG1', JSON.stringify(dbgList))

    await sleep(1200)
    let box = null
    for (let i = 0; i < 16 && !box; i++) {
      await cdp.eval(`document.querySelector('.tab[data-tab="edit"]')?.click(); true`).catch(() => {})
      await sleep(500)
      box = await cdp.eval(`(() => {
        const s = document.querySelector('.edit-route-select')
        return s ? { options: [...s.options].map(o => o.value), labels: [...s.options].map(o => o.textContent), value: s.value, width: s.getBoundingClientRect().width } : null
      })()`).catch(() => null)
    }
    box ? pass('剪辑页工具栏出现路线选项框') : fail('没找到 .edit-route-select')
    if (box) {
      box.options.join(',') === 'jianying,hyperframes,timeline' ? pass(`选项框三项：${box.options.join(' / ')}`) : fail(`选项不对：${box.options.join(',')}`)
      box.value === 'timeline' ? pass('当前路线读出来是「内嵌剪辑台」') : fail(`当前路线不对：${box.value}`)
    }

    // 切换并验证保存
    await cdp.eval(`(() => { const s=document.querySelector('.edit-route-select'); s.value='jianying'; s.dispatchEvent(new Event('change')); return true })()`)
    await sleep(700)
    const p1 = store.readProject('p-route-ui')
    p1.chapters[0].editRoute === 'jianying' ? pass('切到「剪映草稿」真存盘') : fail(`切剪映没存：${p1.chapters[0].editRoute}`)
    await cdp.eval(`(() => { const s=document.querySelector('.edit-route-select'); s.value='timeline'; s.dispatchEvent(new Event('change')); return true })()`)
    await sleep(700)
    const p2 = store.readProject('p-route-ui')
    p2.chapters[0].editRoute === 'timeline' ? pass('切回「内嵌剪辑台」真存盘') : fail(`切回没存：${p2.chapters[0].editRoute}`)

    // 选项框截图（还在剪辑页，能看到路线下拉与三项）
    const shot0 = await cdp.send('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync(path.join(OUT, 'cut-route-options.png'), Buffer.from(shot0.data, 'base64'))

    const btn = await cdp.eval(`(() => { const b=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()==='打开剪辑台'); if(!b) return false; b.click(); return true })()`)
    await sleep(900)
    const cut = await cdp.eval(`(() => ({ hidden: document.querySelector('#cut-studio')?.hidden, visible: !!document.querySelector('#cut-studio')?.offsetParent }))()`)
    btn && cut ? pass('点「打开剪辑台」真进入剪辑工作台（#cut-studio 可见）') : fail(`进剪辑台失败：${JSON.stringify(cut)}`)

    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' })
    const file = path.join(OUT, 'cut-route-ui.png')
    fs.writeFileSync(file, Buffer.from(shot.data, 'base64'))
    console.log('SCREENSHOT', file)
  } catch (e) {
    fail(`真软件 UI 验收失败：${String(e?.message || e)}`)
    console.log(out.slice(0, 800))
  } finally {
    try { cdp?.close() } catch { /* ignore */ }
    try { child.kill() } catch { /* ignore */ }
    await sleep(300)
    try { fs.rmSync(HOME, { recursive: true, force: true }) } catch { /* ignore */ }
  }
  console.log(`\n${bad ? '❌' : '✅'}  路线 UI 真软件验收：${bad ? '有失败' : '全过'}\n`)
  process.exit(bad ? 1 : 0)
}

main().catch((e) => { console.error('FATAL', e); process.exit(1) })
