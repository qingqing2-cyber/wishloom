/**
 * 对话框图标化 + 「+」引用菜单 + 上下文环 + 蓝图挂卡芯片（2026-12-24 用户截图需求）。
 *
 * 覆盖：
 *   - 四个按钮只留图标（垃圾桶 / 停止方块 / ✦ / 向上箭头），悬停才显示字；
 *   - 上下文用量环与估算逻辑；
 *   - 「+ 图片」→「+ 菜单」：添加任意文件 + 技能 + 按模式分组的资料引用；
 *   - 引用后以芯片形式出现在输入框上方，悬停看内容，发送时把内容交给 Agent；
 *   - 蓝图两格也改成同样的芯片，每块后面带 × 点一下删除。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8')

const { ICONS, contextRing } = await import('../renderer/icons.js')
const { CONTEXT_PARTS, estimateContextUsage, contextUsageLabel, contextWindowLabel } = await import('../core/context-usage.js')
const { windowRangeOf } = await import('../core/context-window.js')

test('图标模块：自己画的 SVG，四个动作与上下文环齐备', () => {
  for (const k of ['trash', 'stop', 'send', 'sparkle', 'plus', 'file', 'skill', 'character', 'settings', 'outline', 'chapter', 'manuscript', 'image', 'video', 'music', 'lines', 'edit', 'suggest']) {
    assert.ok(ICONS[k], `缺图标 ${k}`)
    assert.match(ICONS[k], /^<svg /)
    assert.match(ICONS[k], /viewBox="0 0 24 24"/)
    assert.ok(!/https?:|<img/i.test(ICONS[k]), '不能引用外部图片')
  }
  // 垃圾桶有盖和桶身、暂停是方块、发送是向上的箭头
  assert.match(ICONS.trash, /M3 6h18/)
  assert.match(ICONS.stop, /<rect /)
  assert.match(ICONS.send, /M12 19V5/)
  const ring = contextRing(47.7)
  assert.match(ring, /stroke-dasharray="[\d.]+ [\d.]+"/)
  assert.match(ring, /<circle /)
})

test('两个模式的四个按钮都改成纯图标 + 悬停提示，并加了上下文环', () => {
  for (const file of ['renderer/index.html', 'renderer/novel-mode.html']) {
    const html = read(file)
    const ids = file.includes('novel-mode')
      ? ['btn-clear-chat', 'btn-pause', 'btn-enhance-prompt', 'btn-send', 'btn-context-usage']
      : ['btn-clear-chat', 'btn-stop', 'btn-enhance-prompt', 'btn-send', 'btn-context-usage']
    for (const id of ids) {
      const m = html.match(new RegExp(`<button id="${id}"[^>]*>([\\s\\S]*?)</button>`))
      assert.ok(m, `${file} 缺按钮 ${id}`)
      assert.equal(m[1].trim(), '', `${file} 的 ${id} 不应该再有文字`)
      assert.match(m[0], /data-tip="[^"]+"/, `${file} 的 ${id} 要有悬停提示`)
    }
    assert.match(html, /id="composer-attach-menu"/)
    assert.match(html, /id="composer-refs"/)
    assert.match(html, /id="composer-attach-count"/)
    // 「+」不再写死图片，file input 也不再限定图片格式
    const plus = html.match(/<button id="agent-image-pick"[^>]*>([\s\S]*?)<\/button>/)
    assert.ok(plus && plus[1].trim() === '＋', `${file} 的加号按钮应是纯 ＋`)
    assert.ok(!/accept="image\//.test(html), `${file} 的文件选择不应再限定图片`)
    assert.match(html, /添加任何文件、引用资料给 Agent/)
  }
  const css = read('renderer/style.css')
  for (const sel of ['.composer-icon-btn', '[data-tip]::after', '.composer-plus-btn', '.attach-menu', '.ref-chip', '.ref-chip-pop', '.bp-ref-chip', '.bp-ref-x']) {
    assert.ok(css.includes(sel), `样式缺 ${sel}`)
  }
})

test('上下文用量估算：按当前历史与通道窗口算百分比和文案', () => {
  const llm = { model: 'gpt-4o', context: 100000 }
  const u = estimateContextUsage({ history: [{ text: '甲'.repeat(2500) }, { feed: '乙'.repeat(2500), wireSkip: false }], llm, systemChars: 5000 })
  assert.ok(u.pct > 0 && u.pct <= 100)
  assert.equal(u.total, 100000)
  assert.equal(u.used, Math.round(u.chars / 2.5))
  assert.match(contextUsageLabel(u), /^\d+(\.\d)?% · .* 上下文已使用/)
  // wireSkip 的历史不算进当前窗口
  const u2 = estimateContextUsage({ history: [{ text: '甲'.repeat(2500), wireSkip: true }], llm })
  assert.equal(u2.used, 0)
  // 模型通道登记齐
  const main = read('main.js')
  assert.match(main, /handle\('agent:contextUsage', async \(id, sessionId = ''\) => contextUsageOf\(id, sessionId\)\)/)
  assert.match(main, /estimateContextUsage/)
  assert.match(main, /range: windowRangeOf\(llm\)/)
  assert.match(read('scripts/ipc-manifest.mjs'), /'agent:contextUsage': 'read',/)
  assert.match(read('preload.cjs'), /agentContextUsage: \(id, sessionId = ''\) => call\('agent:contextUsage', id, sessionId\)/)
  assert.match(read('preload.mjs'), /agentContextUsage: \(id, sessionId = ''\) => call\('agent:contextUsage', id, sessionId\)/)
})

test('上下文环可点击：按五类拆开占比，弹出明细浮层（2026-12-24 晚）', () => {
  const llm = { model: 'gpt-4o', context: 100000 }
  const u = estimateContextUsage({
    history: [
      { role: 'user', text: '甲'.repeat(2500) },
      { role: 'assistant', text: '乙'.repeat(2500), thought: '想'.repeat(500) },
      { role: 'tool', text: '丙'.repeat(2500), feed: '丁'.repeat(2500) },
      { role: 'compact', text: '戊'.repeat(2500) },
    ],
    llm,
    systemChars: 5000,
    catalogChars: 2500,
  })
  assert.deepEqual(u.parts.map((p) => p.key), CONTEXT_PARTS.map((p) => p.key))
  assert.deepEqual(u.parts.map((p) => p.label), ['系统提示词', '工具表', '对话消息', '工具结果', '压缩摘要'])
  const by = Object.fromEntries(u.parts.map((p) => [p.key, p]))
  assert.equal(by.system.chars, 5000)
  assert.equal(by.tools.chars, 2500)
  assert.equal(by.chat.chars, 2500 + 3000, '用户 + 助手（含想到的）')
  assert.equal(by.toolResults.chars, 5000, '工具结果 = text + feed')
  assert.equal(by.compact.chars, 2500)
  // 五类加起来必须正好是总量，不另起口径
  assert.equal(u.parts.reduce((n, p) => n + p.chars, 0), u.chars)
  assert.equal(u.parts.reduce((n, p) => n + p.used, 0), u.used)
  assert.ok(by.chat.pct > by.system.pct)
  // 窗口档位文案
  assert.equal(contextWindowLabel(u), '100000 上下文 · 标准')
  assert.equal(contextWindowLabel({ total: 65536 }), '65536 上下文 · 标准')
  assert.equal(contextWindowLabel({ total: 1048576 }), '1048576 上下文 · 超长')
  assert.equal(contextWindowLabel({ total: 200000 }), '200000 上下文 · 长')
  assert.equal(contextWindowLabel({ total: 32768 }), '32768 上下文 · 紧凑')

  // main 把 windowLabel 一起给前端（弹层底栏用）
  const main = read('main.js')
  assert.match(main, /contextWindowLabel \} = await import\('\.\/core\/context-usage\.js'\)/)
  assert.match(main, /windowLabel: contextWindowLabel\(u\)/)

  // 环要真的能点：click 绑定 + 浮层渲染 + 点外面/Esc 关闭 + 打开时轮询刷新
  const src = read('renderer/composer-refs.js')
  assert.match(src, /ring\.addEventListener\('click'/)
  assert.match(src, /const openPop = \(\) => \{/)
  assert.match(src, /function closePop\(\) \{/)
  assert.match(src, /el\('div', 'ctx-pop'\)/)
  assert.match(src, /已使用 \$\{fmtK\(u\.used\)\} \/ \$\{fmtK\(u\.total\)\}/)
  assert.match(src, /ctx-seg-\$\{String\(p\.key\)\.toLowerCase\(\)\}/)
  assert.match(src, /ctx-dot-\$\{String\(p\.key\)\.toLowerCase\(\)\}/)
  assert.match(src, /u\.windowLabel/)
  assert.match(src, /e\.key === 'Escape' && popOpen/)
  assert.match(src, /pop\.contains\(e\.target\)/)
  assert.match(src, /点击看明细/)
  const css = read('renderer/style.css')
  for (const sel of ['.ctx-pop', '.ctx-pop-pct', '.ctx-pop-bar', '.ctx-seg', '.ctx-dot', '.ctx-pop-row', '.ctx-pop-foot', '.ctx-dot-toolresults', '.composer-icon-btn.ctx-open']) {
    assert.ok(css.includes(sel), `样式缺 ${sel}`)
  }
})

test('任意文件附件：图片走原流程，其它文件读正文交给 Agent', () => {
  const ui = read('renderer/agent-image-input.js')
  assert.match(ui, /MAX_FILES = 6/)
  assert.match(ui, /async function prepareFile\(/)
  assert.match(ui, /await file\.text\(\)/)
  assert.match(ui, /kind: 'file'/)
  assert.match(ui, /export function createAgentImageComposer/)
  assert.match(ui, /countEl/)
  assert.match(ui, /bindPick = true/)
  assert.match(read('core/agent-images.js'), /filter\(\(x\) => x\?\.kind !== 'file'\)/)
  assert.match(read('core/agent/index.js'), /【附件文件：/)
})

test('「+」菜单按模式分组：共享添加文件/技能，小说五类，短剧各标签页', () => {
  const src = read('renderer/composer-refs.js')
  assert.match(src, /installComposerRefs/)
  assert.match(src, /initComposerIcons/)
  assert.match(src, /'添加文件'/)
  assert.match(src, /'技能（当前模式的 Skill）'/)
  assert.match(src, /api\.skillList\?\.\(mode\)/)
  assert.match(src, /loadNovelItems/)
  assert.match(src, /loadDramaItems/)
  for (const k of ['character', 'other', 'outline', 'chapter', 'manuscript']) {
    assert.ok(src.includes(`key: '${k}'`), `小说菜单缺 ${k}`)
  }
  for (const k of ['chapters', 'characters', 'script', 'lines', 'image', 'video', 'music', 'edit', 'suggest']) {
    assert.ok(src.includes(`key: '${k}'`), `短剧菜单缺 ${k}`)
  }
  // 引用芯片：悬停看内容，发送时拼进消息
  assert.match(src, /ref-chip-pop/)
  assert.match(src, /【本次引用的资料/)
  assert.match(src, /takeRefs\(\)/)
  assert.match(read('renderer/app.js'), /composerRefs\?\.takeRefs\?\.\(\)/)
  assert.match(read('renderer/novel-mode.js'), /composerRefs\?\.takeRefs\?\.\(\)/)
})

test('蓝图两格改为芯片展示，带 × 删除', () => {
  const src = read('renderer/novel-mode.js')
  assert.match(src, /bp-ref-chips/)
  assert.match(src, /bp-ref-chip/)
  assert.match(src, /bp-ref-x/)
  assert.match(src, /x\.onclick = \(\) => \{/)
  assert.match(src, /queueBpSave\(bpKey, f\.key, lines\.join\('\\n'\)\)/)
  assert.match(src, /await ensureRefSettings\(\)/)
  // 芯片悬停也能看出「这条对不上卡」
  assert.match(src, /书里还没有这张卡，写正文时带不出去/)
})

test('「+」菜单贴着加号弹出且不裁切；暂停图标不再被文字覆盖', () => {
  const css = read('renderer/style.css')
  // 加号菜单的锚点必须是 .composer-image-tools（原来没设 position，菜单跑到整个对话区顶部被裁）
  assert.match(css, /\.composer-image-tools\s*\{[^}]*position:\s*relative/)
  assert.match(css, /\.attach-menu\s*\{[^}]*bottom:\s*calc\(100% \+ 8px\)/)
  // 暂停 = 实心强调色圆 + 白色圆角方块（跟截图里的方形停止图标一致）
  assert.match(css, /\.composer-icon-btn\.stop\s*\{[^}]*background:\s*var\(--accent/)
  assert.match(css, /\.composer-icon-btn\.stop\s*\{[^}]*color:\s*#fff/)
  assert.match(ICONS.stop, /<rect[^>]*fill="currentColor"/)
  // 小说模式里曾有三处 textContent 把图标又写回「暂停」文字
  const novel = read('renderer/novel-mode.js')
  assert.ok(!/pause\.textContent\s*=\s*'暂停'/.test(novel), 'renderQueue 不能再把暂停图标覆盖成文字')
  assert.ok(!/btn\.textContent\s*=\s*'正在停/.test(novel), '暂停中不能再把图标覆盖成文字')
  assert.ok(!/btn\.textContent\s*=\s*'暂停'/.test(novel), '暂停收尾不能再把图标覆盖成文字')
  assert.match(novel, /setTip\(pause,/)
  assert.match(novel, /setTip\(btn, '正在停…'\)/)
  // 短剧模式同样不许用文字覆盖图标
  const drama = read('renderer/app.js')
  assert.ok(!/stop\.textContent\s*=\s*'暂停'/.test(drama))
  assert.ok(!/send\.textContent\s*=\s*'交给/.test(drama))
})

test('上下文容量滑杆：底栏可滑动选档位，按模型写入 modelContext', () => {
  const r = windowRangeOf({ model: 'gpt-4o' })
  assert.equal(r.native, 128000)
  assert.equal(r.current, 128000)
  assert.ok(r.stops.includes(128000), '档位里一定有模型原生窗口')
  assert.ok(r.stops.includes(1048576), '名字对得上也照样给到 1M 档')
  assert.ok(r.stops.length >= 4)
  assert.ok(r.stops.every((n, i) => i === 0 || n > r.stops[i - 1]), '档位递增不重复')
  const r2 = windowRangeOf({ model: 'gpt-4o', contextWindow: 200000 })
  assert.ok(r2.stops.includes(200000), '用户已设的更大值也要能选回去')
  assert.ok(r2.max >= 200000)
  const r3 = windowRangeOf({ model: 'gemini-2.5-pro' })
  assert.ok(r3.stops.includes(1048576))
  assert.ok(r3.max >= 1048576)

  const main = read('main.js')
  assert.match(main, /range: windowRangeOf\(llm\)/)
  assert.match(main, /handle\('agent:setContextWindow', async \(id, value, sessionId = ''\) => \{/)
  assert.match(main, /p\.modelContext = \{.*\[model\]: n \}/)
  assert.match(main, /store\.resolveLlm\(cfg, String\(st\?\.providerId \|\| ''\)\)/)
  assert.match(read('scripts/ipc-manifest.mjs'), /'agent:setContextWindow': 'write',/)
  for (const p of ['preload.cjs', 'preload.mjs']) {
    assert.match(read(p), /agentSetContextWindow: \(id, value, sessionId = ''\) => call\('agent:setContextWindow', id, value, sessionId\)/)
  }
  const src = read('renderer/composer-refs.js')
  assert.match(src, /contextWindowLevel \} from '\.\.\/core\/context-usage\.js'/)
  assert.match(src, /el\('input', 'ctx-slider'\)/)
  assert.match(src, /const stops = \(Array\.isArray\(rg\.stops\) && rg\.stops\.length/)
  assert.match(src, /slider\.oninput = \(\) => \{/)
  assert.match(src, /slider\.onchange = async \(\) => \{/)
  assert.match(src, /apiCall\('agentSetContextWindow'/)
  assert.match(src, /ctx-slider-note/)
  assert.match(src, /SOURCE_TEXT/)
  assert.match(src, /reported: /)
  assert.match(src, /rg\.source \|\| \(rg\.guessed \? 'guess' : 'model'\)/)
  assert.ok(read('core/store.js').includes('reportedContext: Number(cfg?.modelLive?.['))
  const css = read('renderer/style.css')
  for (const sel of ['.ctx-pop-cap', '.ctx-slider', '.ctx-slider::-webkit-slider-thumb', '.ctx-slider-ends']) {
    assert.ok(css.includes(sel), `样式缺 ${sel}`)
  }
})

test('引用芯片在输入框里；暂停与增强提示词换位置；技能用中文显示', () => {
  for (const file of ['renderer/index.html', 'renderer/novel-mode.html']) {
    const html = read(file)
    assert.equal((html.match(/id="composer-refs"/g) || []).length, 1, `${file} 只能有一个 composer-refs`)
    const box = html.match(/<div class="composer-input-box">([\s\S]*?)<\/div>\s*<(?:div|!--)/)
    assert.ok(box && box[1].includes('id="input"') && box[1].includes('id="composer-refs"'), `${file} 输入框和引用芯片必须同一个 .composer-input-box`)
    const stopId = file.includes('novel-mode') ? 'btn-pause' : 'btn-stop'
    const enh = html.indexOf('id="btn-enhance-prompt"')
    const stop = html.indexOf(`id="${stopId}"`)
    assert.ok(enh > 0 && stop > enh, `${file} 增强提示词应在暂停左边`)
  }
  const css = read('renderer/style.css')
  assert.match(css, /\.composer-input-box\s*\{/)
  assert.match(css, /\.composer-input-box:focus-within/)
  assert.match(css, /\.composer-refs:not\(\[hidden\]\)/)
  const src = read('renderer/composer-refs.js')
  assert.match(src, /Promise\.all\(\[api\.skillList\?\.\(mode\), api\.skillCategories\?\.\(mode\)\]\)/)
  assert.match(src, /label: s\.zhName \|\| s\.name \|\| s\.dir \|\| s\.id/)
  assert.match(src, /group: catLabel\(s\)/)
  assert.match(src, /s\.zhDescription \|\| s\.description \|\| s\.about/)
  assert.match(src, /x\.search \|\| x\.preview/)
})

test('两个模式在启动时都装了图标与引用菜单', () => {
  for (const file of ['renderer/app.js', 'renderer/novel-mode.js']) {
    const src = read(file)
    assert.match(src, /initComposerIcons\(/)
    assert.match(src, /installComposerRefs\(/)
    assert.match(src, /bindPick: false/)
  }
})
