/**
 * 增强提示词（2026-12-24 用户要求：把 WorkBuddy 那个 ✦ 按钮搬进许愿台，两个模式都要）。
 *
 * 语义照 WorkBuddy：只把用户输入框里那句话改写清楚，填回输入框，**不替他发出去**。
 * 这里测三件事：改写提示词的形状（带项目上下文、限定不改原意）、
 * 模型回复的清洗（围栏 / 「增强后：」/ 尾随客套话都得剥掉），
 * 以及两个模式的输入框边上真有这个按钮、点了真会调 IPC 并保留撤销。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8')

const { buildMessages, cleanEnhanced, capEnhanced } = await import('../core/prompt-enhance.js')

test('改写提示词：带原话、带项目上下文、限定只输出改写后的那一段', () => {
  const { system, user } = buildMessages({ raw: '把第三章改一下', context: '《测试书》1056 章', mode: 'novel' })
  assert.match(user, /把第三章改一下/)
  assert.match(user, /《测试书》1056 章/)
  assert.match(system, /只输出改写后的那一段话/)
  assert.match(system, /保持原意与人称/)
  assert.match(system, /不新增用户没提的要求/)
  assert.match(system, /先问我一次再动手/)
  // 短剧模式的身份要说得出出图出片
  const d = buildMessages({ raw: '把浴室那几镜重出', mode: 'drama' })
  assert.match(d.system, /出图出视频/)
  assert.match(d.user, /浴室那几镜/)
  // 没有项目上下文时不要留个空壳段
  const bare = buildMessages({ raw: '随便', mode: 'novel' })
  assert.ok(!bare.user.includes('【项目现状】'))
})

test('清洗模型回复：剥掉围栏、前缀、整体引号与尾随客套', () => {
  assert.equal(cleanEnhanced('```\n把第三章改清楚\n```'), '把第三章改清楚')
  assert.equal(cleanEnhanced('```markdown\n第一行\n第二行\n```'), '第一行\n第二行')
  assert.equal(cleanEnhanced('增强后：\n把第三章的冲突提前到开头'), '把第三章的冲突提前到开头')
  assert.equal(cleanEnhanced('好的，这是增强后的提示词：\n把第 7 章拆分镜'), '把第 7 章拆分镜')
  assert.equal(cleanEnhanced('「把第三章改清楚」'), '把第三章改清楚')
  assert.equal(
    cleanEnhanced('把第三章改清楚\n\n如需调整请告诉我'),
    '把第三章改清楚',
  )
  assert.equal(cleanEnhanced('第一行\n\n\n\n第二行'), '第一行\n\n第二行')
  assert.equal(capEnhanced('甲'.repeat(1300)).length, 1201, '超长要截一刀')
  assert.equal(cleanEnhanced('   '), '')
})

test('后端通道齐：prompt:enhance 注册、preload 两边都暴露、风险清单归 net', () => {
  const main = read('main.js')
  assert.match(main, /handle\('prompt:enhance', async \(id, text, opts = \{\}\) => \{/)
  assert.match(main, /promptEnhance/)
  assert.match(main, /cleanEnhanced/)
  assert.match(main, /不替他发出去/)
  const cjs = read('preload.cjs')
  const mjs = read('preload.mjs')
  assert.match(cjs, /enhancePrompt: \(id, text, opts = \{\}\) => call\('prompt:enhance', id, text, opts\)/)
  assert.match(mjs, /enhancePrompt: \(id, text, opts = \{\}\) => call\('prompt:enhance', id, text, opts\)/)
  assert.match(read('scripts', 'ipc-manifest.mjs'), /'prompt:enhance': 'net',/)
})

test('两个模式的输入框右下角都有 ✦ 增强提示词，并接好点击逻辑（保留撤销、空输入不白跑）', () => {
  for (const file of ['renderer/index.html', 'renderer/novel-mode.html']) {
    const html = read(file)
    const at = html.indexOf('id="btn-enhance-prompt"')
    const send = html.indexOf('id="btn-send"')
    assert.ok(at > 0, `${file} 要有增强按钮`)
    assert.ok(send > 0 && at < send, `${file} 增强按钮要在「发送」左边（右下角那一排）`)
    assert.match(html, /增强提示词/)
  }
  for (const file of ['renderer/app.js', 'renderer/novel-mode.js']) {
    const js = read(file)
    assert.match(js, /#btn-enhance-prompt/)
    assert.match(js, /api\.enhancePrompt\(/)
    assert.match(js, /先写一句/)
    // 用 insertText 替换才留得住输入框自己的撤销栈（Ctrl+Z 能退回原话）
    assert.match(js, /document\.execCommand\('insertText', false, text\)/)
    assert.match(js, /Ctrl\+Z/)
  }
  assert.match(read('renderer/novel-mode.css'), /\.btn-enhance/)
})
