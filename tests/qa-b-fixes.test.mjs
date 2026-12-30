/**
 * 方向 B QA 修复回归测试（B1–B15 中可在纯 Node 下验证的部分）。
 * 临时数据根：MANJU_STUDIO_HOME 指向 mkdtemp，不碰真实 userdata。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const previousHome = process.env.MANJU_STUDIO_HOME
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-qa-b-'))
process.env.MANJU_STUDIO_HOME = home

const pl = await import('../core/prompt-loader.js')
const pt = await import('../core/prompt-templates.js')
const { PromptBuilder } = await import('../core/prompt-builder.js')
const skills = await import('../core/agent/skills.js')
const zh = await import('../core/agent/skill-zh.js')
const presets = await import('../core/agent-presets.js')

after(() => {
  pl.setPromptRoots({ userDir: '', projectDir: '' })
  if (previousHome === undefined) delete process.env.MANJU_STUDIO_HOME
  else process.env.MANJU_STUDIO_HOME = previousHome
  fs.rmSync(home, { recursive: true, force: true })
})

function freshUserDir(name) {
  const dir = path.join(home, name)
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  pl.setPromptRoots({ userDir: dir, projectDir: '' })
  pl.clearPromptCache()
  return dir
}

test('B1: 21 个可编辑模板保存成用户覆盖后 overlay 不再漏出 {{…}} 字面量', () => {
  freshUserDir('b1')
  const origWarn = console.warn
  console.warn = () => {}
  try {
    for (const key of pt.EDITABLE_KEYS) {
      const base = pl.readTemplateText(key, 'zh-CN', 'builtin')
      assert.ok(base && base.systemRole, `${key} builtin systemRole 非空`)
      const w = pl.writeTemplateText(key, 'zh-CN', 'user', {
        systemRole: base.systemRole,
        content: base.content,
        taskGuidance: base.taskGuidance,
      })
      assert.equal(w.ok, true, `${key} 写入覆盖`)
      pl.clearPromptCache()
      // 调用方只给自己那点业务变量，基础变量 projectCtxText/historyText/systemShort 等没传
      const out = pl.overlay(key, { system: 'BUILTIN_SYS', user: 'BUILTIN_USER' }, {})
      assert.ok(out.overlayFrom, `${key} 命中了用户覆盖`)
      const joined = `${out.system || ''}\n${out.user || ''}`
      const residue = joined.match(/\{\{[^}]+\}\}/g) || []
      assert.deepEqual(residue, [], `${key} 仍残留占位符：${residue.join(',')}`)
    }
  } finally {
    console.warn = origWarn
  }
})

test('B2/B7: 保存写作助手不丢 prompts/novel-agent.md 规矩；空串保存回落内置；合同强制存在', () => {
  freshUserDir('b2')
  const base = pl.readTemplateText('novel-agent', 'zh-CN', 'builtin')
  assert.match(base.systemRole, /写完后强制去味/)
  assert.match(base.content, /【什么时候写记忆】/)
  // 正常保存（改 guidance）
  let r = pl.writeTemplateText('novel-agent', 'zh-CN', 'user', {
    systemRole: base.systemRole,
    content: base.content,
    taskGuidance: `${base.taskGuidance}\n（用户加一句）`,
  })
  assert.equal(r.ok, true)
  const vars = {
    projectCtxText: '<P>', historyText: '<H>', toolCatalog: '<T>', systemShort: '<S>',
    memoryText: '<M>', cowriteLine: '', writingLanguage: 'zh-CN',
  }
  let out = pl.overlay('novel-agent', { system: 'BS', user: 'BU' }, vars)
  assert.match(out.system, /写完后强制去味/)
  assert.match(out.user, /【什么时候写记忆】/)
  assert.match(out.user, /deslop-guide\.md/)
  assert.match(out.user, /用户加一句/)
  assert.ok(!`${out.system}${out.user}`.includes('{{'))
  assert.match(out.system, /【不可变系统合同】/)
  assert.ok(out.user.includes('<P>') && out.user.includes('<H>') && out.user.includes('<T>'))
  // 空串保存（旧 UI 内置态直接点保存）：空字段回落内置，不能把 systemRole 写成空串
  r = pl.writeTemplateText('novel-agent', 'zh-CN', 'user', {
    systemRole: '',
    content: base.content,
    taskGuidance: '   ',
  })
  const saved = JSON.parse(fs.readFileSync(r.path, 'utf8'))
  assert.ok(saved.systemRole.length > 1000, '空 systemRole 回落内置正文')
  assert.equal(saved.systemSuffix, undefined, 'systemSuffix 不写进用户覆盖')
  pl.clearPromptCache()
  out = pl.overlay('novel-agent', { system: 'BS', user: 'BU' }, vars)
  assert.match(out.system, /写完后强制去味/)
  assert.match(out.system, /【不可变系统合同】/)
  // 用户覆盖的 systemRole 删掉合同也不生效
  pl.writeTemplateText('novel-agent', 'zh-CN', 'user', {
    systemRole: 'USER_ROLE_NO_CONTRACT',
    content: base.content,
    taskGuidance: base.taskGuidance,
  })
  pl.clearPromptCache()
  out = pl.overlay('novel-agent', { system: 'BS', user: 'BU' }, vars)
  assert.match(out.system, /^USER_ROLE_NO_CONTRACT/)
  assert.match(out.system, /【不可变系统合同】/)
})

test('B3: .md 覆盖的 SYSTEM 也做变量替换，USER 支持 {{__user}}', () => {
  const dir = freshUserDir('b3')
  fs.writeFileSync(
    path.join(dir, 'novel-agent.md'),
    '===== SYSTEM =====\nCUSTOM_SYS {{toolCatalog}}\n===== USER =====\nCUSTOM_USER {{projectCtxText}} {{__user}}\n',
    'utf8',
  )
  pl.clearPromptCache()
  const out = pl.overlay(
    'novel-agent',
    { system: 'BUILTIN_SYS', user: 'BUILTIN_USER' },
    { projectCtxText: '<CTX>', toolCatalog: '<TOOLS>', writingLanguage: 'zh-CN' },
  )
  assert.match(out.system, /CUSTOM_SYS <TOOLS>/)
  assert.match(out.system, /【不可变系统合同】/)
  assert.match(out.user, /CUSTOM_USER <CTX> BUILTIN_USER/)
  assert.ok(!/{{__user}}|{{toolCatalog}}/.test(`${out.system}${out.user}`))
})

test('B4/A5: novelRefineFromReview 有 chapterInfo；三条线带 story-deslop 去味要求与全部变量', () => {
  const tpl = pt.builtinTemplate('novelRefineFromReview', 'zh-CN')
  assert.ok(tpl.variables.some((v) => v.key === 'chapterInfo'))
  assert.match(tpl.content, /\{\{chapterInfo\}\}/)
  for (const key of ['novelFirstDraft', 'novelRefineChapter', 'novelRefineFromReview']) {
    const t = pt.builtinTemplate(key, 'zh-CN')
    assert.match(t.taskGuidance, /story-deslop/, `${key} guidance 带去味要求`)
  }
  const src = fs.readFileSync(path.join(REPO, 'core/novel-line.js'), 'utf8')
  assert.match(src, /chapterInfo: chapterInfo\(projectId, chapterId\)[\s\S]{0,400}wordNumber/s)
  assert.match(src, /export const DESLOP_RULE = `【去 AI 味写作要求/)
  // 机检不再只是嘴上承诺：代码里真实调用 check-ai-patterns.js 并支持回炉
  assert.ok(src.includes('runDeslopScan') && src.includes('check-ai-patterns.js') && src.includes('execFileAsync'), '文本线落盘后须真执行机检')
  // draft 的 builtin 不再只有 297 字符：必须带历史/风格/蓝图/去味
  const draftStart = src.indexOf('export async function draft')
  const draftEnd = src.indexOf('export async function check')
  const draftBlock = src.slice(draftStart, draftEnd)
  for (const v of ['{{historyText}}', '{{systemShort}}', '{{blueprint}}', '{{writingStyle}}', '{{wordNumber}}', 'DESLOP_RULE']) {
    assert.ok(draftBlock.includes(v), `draft builtin 缺少 ${v}`)
  }
})

test('B5/B13: 两个脚本支持 --ack <rule-id>:<理由> 与 --respect-skip；默认不豁免跳过标记', () => {
  const dir = fs.mkdtempSync(path.join(home, 'b5-'))
  const aiFile = path.join(dir, 'dense-dash.txt')
  fs.writeFileSync(
    aiFile,
    '他沿着长街往前走——风从巷口灌进来——路灯一盏接一盏亮起——他停下脚步——回头看那条路——没有人跟上来——他继续走——心里想着那件事——街角的店还开着——门帘被风吹动——他低头穿过——雨点落在肩上——他终于回到家。'.repeat(3),
    'utf8',
  )
  const ai = path.join(REPO, 'skills-novel/story-deslop/scripts/check-ai-patterns.js')
  const deg = path.join(REPO, 'skills-novel/story-deslop/scripts/check-degeneration.js')
  const run = (script, args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })

  // 非法格式 exit 2；合法 --ack 降级 em-dash 并带 acked
  assert.equal(run(ai, ['--check', '--ack=oops', aiFile]).status, 2)
  const before = run(ai, ['--json', '--fail-on=review_required', aiFile])
  assert.equal(before.status, 1)
  const acked = run(ai, ['--json', '--fail-on=review_required', '--ack=em-dash:剧情需要保留', aiFile])
  assert.equal(acked.status, 0)
  const parsed = JSON.parse(acked.stdout)
  const em = parsed.findings.find((f) => f.type === 'em-dash')
  assert.equal(em.severity, 'advisory')
  assert.match(em.acked, /^em-dash:/)

  const degFile = path.join(dir, 'meta.txt')
  fs.writeFileSync(degFile, '脑子寄存处。\n\n这是一个测试句子。\n', 'utf8')
  const d1 = run(deg, ['--json', '--fail-on=review_required', degFile])
  assert.equal(d1.status, 1)
  const d2 = run(deg, ['--json', '--fail-on=review_required', '--ack', 'author-meta-header:作者保留', degFile])
  assert.equal(d2.status, 0)
  assert.equal(JSON.parse(d2.stdout).findings[0].acked, 'author-meta-header:作者保留')

  const skipFile = path.join(dir, 'skip.txt')
  fs.writeFileSync(skipFile, '<!-- 去味:跳过 -->\n脑子寄存处。\n\n这是一个测试句子。\n', 'utf8')
  // 默认不豁免（显式去味照常扫描）
  assert.equal(run(deg, ['--json', '--fail-on=review_required', skipFile]).status, 1)
  assert.equal(run(deg, ['--json', '--fail-on=review_required', '--respect-skip', skipFile]).status, 0)
  const aiSkip = path.join(dir, 'ai-skip.txt')
  fs.writeFileSync(aiSkip, `<!-- 去味:跳过 -->\n${fs.readFileSync(aiFile, 'utf8')}\n`, 'utf8')
  assert.equal(run(ai, ['--json', '--fail-on=review_required', aiSkip]).status, 1)
  assert.equal(run(ai, ['--json', '--fail-on=review_required', '--respect-skip', aiSkip]).status, 0)

  // 4 份副本 sha 一致
  const dirs = ['story-deslop', 'story-long-write', 'story-review', 'story-short-write']
  for (const name of ['check-ai-patterns.js', 'check-degeneration.js']) {
    const bufs = dirs.map((d) => fs.readFileSync(path.join(REPO, 'skills-novel', d, 'scripts', name)))
    for (const b of bufs) assert.ok(b.equals(bufs[0]), `${name} 在 ${dirs[0]} 与其他副本不一致`)
  }
})

test('B6/B10: SKILL 文档描述与脚本一致；去 AI 味技能无不存在引用', () => {
  const sk = fs.readFileSync(path.join(REPO, 'skills-novel/story-deslop/SKILL.md'), 'utf8')
  assert.match(sk, /同目录存在 `设定\.md` 或 `小节大纲\.md` 时走 short/)
  assert.match(sk, /--ack <rule-id>:<理由>/)
  assert.match(sk, /--respect-skip/)
  for (const rel of ['aidetect', 'human', 'expand']) {
    const root = path.join(REPO, 'skills-novel', rel)
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
      const p = path.join(d, e.name)
      return e.isDirectory() ? walk(p) : e.name.endsWith('.md') ? [p] : []
    })
    for (const f of walk(root)) {
      const text = fs.readFileSync(f, 'utf8')
      assert.ok(!/`(deslop|review|emotion|annotate)`/.test(text), `${f} 仍引用不存在的 skill`)
      assert.ok(!/skills\/(deslop|review|emotion|annotate)\b/.test(text), `${f} 仍有坏 skills 路径`)
      assert.ok(!/一章顶多一次|一章里偶尔一次就够/.test(text) || f.endsWith('anti-ai-checklist.md'), `${f} 破折号条文未对齐`)
    }
  }
  const cl = fs.readFileSync(path.join(REPO, 'skills-novel/aidetect/references/anti-ai-checklist.md'), 'utf8')
  assert.ok(!/一章里偶尔一次就够/.test(cl))
  assert.match(cl, /按密度控制，不机械删/)
})

test('B11: skills-novel 各 SKILL.md 引用的附件都存在', () => {
  const root = path.join(REPO, 'skills-novel')
  let missing = []
  for (const n of fs.readdirSync(root)) {
    const skillRoot = path.join(root, n)
    const md = path.join(skillRoot, 'SKILL.md')
    if (!fs.existsSync(md)) continue
    const text = fs.readFileSync(md, 'utf8')
    const refs = new Set()
    for (const m of text.matchAll(/`((?:references|scripts|agents|assets|templates)\/[^`\s)]+)`/g)) refs.add(m[1])
    for (const m of text.matchAll(/\]\(([^)#\s]+)\)/g)) if (!/^https?:/.test(m[1])) refs.add(m[1].replace(/^\.\//, ''))
    for (const m of text.matchAll(/\b((?:references|scripts)\/[A-Za-z0-9_\-./一-鿿]+\.(?:md|js|py|json|yaml|yml|txt))/g)) refs.add(m[1])
    for (const r of refs) {
      const clean = r.replace(/[.,;:)]+$/, '')
      if (/[<>{}*]/.test(clean) || clean.includes('…')) continue
      if (!fs.existsSync(path.join(skillRoot, clean))) missing.push(`${n} -> ${clean}`)
    }
  }
  assert.deepEqual(missing, [])
})

test('B8/B12: zhOf 有 expand 映射；折叠标量描述折成空格', async () => {
  assert.deepEqual(zh.zhOf('expand')?.name, '正文扩写')
  const all = await skills.listSkills('novel')
  for (const name of ['tomato-novelist', 'dialogue-systems', 'visual-novel']) {
    const s = all.find((x) => x.dir === name)
    assert.ok(s && s.description.length > 20, `${name} description 非空`)
    assert.ok(!s.description.includes('\n'), `${name} 折叠标量不应含裸换行`)
  }
})

test('B9: skill:read 能读到跨模式 common 技能文件', async () => {
  const mainSettings = await import('../core/main-settings.js')
  const handlers = new Map()
  mainSettings.installSettingsHandlers({
    handle: (ch, fn) => handlers.set(ch, fn),
    getWin: () => null,
    appRoot: REPO,
    assertSafeOpenPath: (p) => p,
    safeExternalUrl: (u) => u,
    safeName: (s) => s,
  })
  const read = handlers.get('skill:read')
  assert.ok(read)
  assert.ok((await read('ffmpeg-skill', 'novel')).length > 0)
  assert.ok((await read('character-refs', 'novel')).length > 0)
  assert.ok((await read('story-deslop', 'novel')).length > 0)
  assert.ok((await read('session-handoff', 'drama')).length > 0)
})

test('B14: 内置预设人设能从仓库 prompts/ 回落读出（非空）', () => {
  const userDir = freshUserDir('b14')
  const dataRoot = path.join(home, 'b14-data')
  fs.mkdirSync(dataRoot, { recursive: true })
  for (const id of ['maker', 'editor', 'novelist', 'maintainer']) {
    const text = presets.readPresetPrompt(dataRoot, id)
    assert.ok(text.length > 100, `${id} 内置预设人设不能是空串`)
    assert.match(text, /===== SYSTEM =====/)
  }
  // 保存小说家预设写 userDir/novel-agent.md 后走 md 分支：变量替换 + 保留 USER 段记忆规矩
  presets.updatePreset(dataRoot, 'novelist', { prompt: 'CUSTOM_NOVELIST {{toolCatalog}}' })
  assert.ok(fs.existsSync(path.join(userDir, 'novel-agent.md')))
  pl.clearPromptCache()
  const out = pl.overlay('novel-agent', { system: 'S', user: 'U' }, {
    projectCtxText: 'P', historyText: 'H', toolCatalog: 'CAT', systemShort: 'SH', memoryText: 'M',
  })
  assert.match(out.system, /CUSTOM_NOVELIST CAT/)
  assert.match(out.system, /【不可变系统合同】/)
  assert.match(out.user, /【什么时候写记忆】/)
})

test('C19: prompts/novel-agent.md 第 9 条教 plant_thread/write_character，不教 patch_chapter 备注', () => {
  const text = fs.readFileSync(path.join(REPO, 'prompts/novel-agent.md'), 'utf8')
  assert.match(text, /plant_thread/)
  assert.match(text, /list_threads/)
  assert.match(text, /write_character/)
  assert.ok(!/patch_chapter 的备注/.test(text))
})
