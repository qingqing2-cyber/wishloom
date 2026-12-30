/**
 * Skill 分类分区 + 优先级（2026-12-24 用户要求）。
 *
 * 要钉住三件事：
 *   ① 出厂归类：两个模式的 skill 各自落到「去AI味 / 正文写作 / 选题大纲 / 人物设定 /
 *      连戏审校 / 拆书扫榜 / 发布 / 流程工具」这类分区，认不出的进 other；
 *   ② 手动归类与优先级别丢：存 <数据根>/skill-cats.json，改完能读回来，撤销回出厂值，
 *      两个模式互不影响（跟 skill-switch.json / skill-scope 一个规矩）；
 *   ③ 排序：novel-anti-ai-polish 在小说侧排最前（去AI味那一类里它第一，其余同类排后面），
 *      这样 Agent 每次请求看到的 Skill 目录里它就是第一位。
 *
 * 临时 MANJU_STUDIO_HOME，不碰真实 userdata；不联网、不花钱。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-skill-cats-'))
process.env.MANJU_STUDIO_HOME = home

const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8')

const cats = await import('../core/agent/skill-cats.js')
const { categoryOf, priorityOf, setCategory, setPriority, resetCategory, resetPriority, CATEGORIES, categoryLabel } = cats
const { listSkills } = await import('../core/agent/skills.js')

test('小说侧出厂归类：去AI味 / 正文 / 选题大纲 / 人物设定 / 连戏审校 / 拆书 / 发布 / 流程 各归各位', () => {
  const want = {
    // 去AI味 · 拟人
    'novel-anti-ai-polish': 'deslop',
    'story-deslop': 'deslop',
    'deslop-pro-max': 'deslop',
    aidetect: 'deslop',
    human: 'deslop',
    sepia: 'deslop',
    // 正文写作 · 扩写
    expand: 'write',
    'story-long-write': 'write',
    'story-short-write': 'write',
    'novel-writing': 'write',
    'novel-chapter-sop': 'write',
    'novel-craft-qc': 'write',
    'fanqie-baokuan-novel': 'write',
    'qidian-novel-pro': 'write',
    'qimao-novelist': 'write',
    'tomato-novelist': 'write',
    'interactive-fiction': 'write',
    'dialogue-systems': 'write',
    'scene-craft': 'write',
    'human-writing': 'write',
    // 选题 · 大纲 · 结构
    'plot-structure': 'plan',
    'premise-workshop': 'plan',
    goldfinger: 'plan',
    hook: 'plan',
    shuangdian: 'plan',
    'theme-craft': 'plan',
    brainstorm: 'plan',
    // 人物 · 设定 · 世界观
    'character-analysis': 'character',
    'character-management': 'character',
    worldbuilding: 'character',
    // 连戏 · 审校 · 质检
    'continuity-check': 'qc',
    'long-form-continuity': 'qc',
    'series-continuity': 'qc',
    'novel-consistency-guards': 'qc',
    'novel-finalization': 'qc',
    'review-chapter': 'qc',
    'story-review': 'qc',
    // 拆书 · 扫榜 · 学文风
    'story-long-analyze': 'analyze',
    'story-short-analyze': 'analyze',
    'story-long-scan': 'analyze',
    'story-short-scan': 'analyze',
    'story-import': 'analyze',
    'perfectly-replicate-writing-skills': 'analyze',
    'voice-style': 'analyze',
    // 发布 · 封面
    'story-publish': 'publish',
    'story-cover': 'publish',
    // 流程 · 工具箱 · 教学
    story: 'flow',
    'story-setup': 'flow',
    'session-handoff': 'flow',
    'writing-coach': 'flow',
  }
  for (const [dir, cat] of Object.entries(want)) {
    assert.equal(categoryOf('novel', dir, ''), cat, `${dir} 应该归进 ${cat}`)
  }
  // 认不出来的落到 other，不能瞎塞进某个区
  assert.equal(categoryOf('novel', 'zzz-unknown-skill', '一段完全无关的说明'), 'other')
})

test('短剧侧出厂归类：立项 / 剧本 / 视觉设定 / 分镜 / 提示词 / 生成 / 剪辑 / 声音 / 拆解 / 审查 / 工具', () => {
  const want = {
    'short-drama': 'dev',
    'short-drama-develop': 'dev',
    'short-drama-write': 'script',
    'novel-script': 'script',
    'novel-outline': 'script',
    'short-drama-assets': 'assets',
    'novel-art': 'assets',
    'novel-characters': 'assets',
    'character-refs': 'assets',
    'short-drama-storyboard': 'board',
    'novel-storyboard': 'board',
    'novel-staging': 'board',
    'short-drama-image-prompts': 'prompt',
    'short-drama-video-prompts': 'prompt',
    'jimeng-prompt-library': 'prompt',
    'h3-image-prompt-writing': 'prompt',
    'short-drama-produce': 'gen',
    'doubao-canvas': 'gen',
    'dreamina-free-credits': 'gen',
    'comfyui-skill-openclaw': 'gen',
    'magpie-image-gen': 'gen',
    'short-drama-edit': 'edit',
    hyperframes: 'edit',
    'ffmpeg-skill': 'edit',
    'video-recap': 'edit',
    'cli-anything-shotcut': 'edit',
    'cli-anything-kdenlive': 'edit',
    'cli-anything-obs-studio': 'edit',
    'cli-anything-openscreen': 'edit',
    'cli-anything-quietshrink': 'edit',
    'cli-anything-videocaptioner': 'edit',
    'anyaudio-scoring': 'audio',
    'anyaudio-clipbay': 'audio',
    'short-drama-breakdown': 'analyze',
    'short-drama-novel-analyze': 'analyze',
    'video-reference': 'analyze',
    'short-drama-review': 'qc',
    'browser-cdp': 'tool',
    'methods-index': 'tool',
    'session-handoff': 'tool',
  }
  for (const [dir, cat] of Object.entries(want)) {
    assert.equal(categoryOf('drama', dir, ''), cat, `${dir} 应该归进 ${cat}`)
  }
})

test('每个分区都有中文名，且两张表都含 other 兜底', () => {
  for (const mode of ['novel', 'drama']) {
    const keys = CATEGORIES[mode].map((c) => c.key)
    assert.ok(keys.includes('other'), `${mode} 要有 other 兜底分区`)
    for (const c of CATEGORIES[mode]) {
      assert.ok(String(c.label || '').trim(), `${mode}.${c.key} 要有显示名`)
    }
  }
  assert.ok(categoryLabel('novel', 'deslop').includes('AI'))
  assert.ok(categoryLabel('novel', 'no-such-cat'), '不认识的 key 也要有兜底文案')
})

test('手动归类落盘、可读回、能撤销，且两个模式互不影响', () => {
  assert.equal(categoryOf('novel', 'expand', ''), 'write')
  setCategory('novel', 'expand', 'plan')
  assert.equal(categoryOf('novel', 'expand', ''), 'plan', '手动归类要立刻生效')
  assert.ok(fs.existsSync(path.join(home, 'skill-cats.json')), '要落盘，重启后还在')
  // 短剧侧同名 skill 不该被带着改
  assert.notEqual(categoryOf('drama', 'expand', ''), 'plan')
  resetCategory('novel', 'expand')
  assert.equal(categoryOf('novel', 'expand', ''), 'write', '撤销后回到出厂判断')
})

test('优先级：novel-anti-ai-polish 出厂最前，手动设优先能盖过它，撤销后回到出厂', () => {
  assert.ok(priorityOf('novel', 'novel-anti-ai-polish') > priorityOf('novel', 'story-deslop'),
    '去AI味这一类里新装的 skill 要排第一（默认先用它）')
  assert.equal(priorityOf('novel', 'story-deslop'), 0, '没设过的就是 0')
  setPriority('novel', 'story-deslop', 900)
  assert.ok(priorityOf('novel', 'story-deslop') > priorityOf('novel', 'novel-anti-ai-polish'))
  resetPriority('novel', 'story-deslop')
  assert.ok(priorityOf('novel', 'novel-anti-ai-polish') > priorityOf('novel', 'story-deslop'))
})

test('listSkills：带上 category / priority 字段，排序按优先级优先（Agent 目录里 novel-anti-ai-polish 在最前）', async () => {
  const list = await listSkills('novel')
  const byDir = Object.fromEntries(list.map((s) => [s.dir, s]))
  const pin = byDir['novel-anti-ai-polish']
  assert.ok(pin, '刚装进 skills-novel/ 的 skill 要被扫到')
  assert.equal(pin.category, 'deslop')
  assert.ok(Number(pin.priority) > 0)
  const idx = (d) => list.findIndex((s) => s.dir === d)
  assert.ok(idx('novel-anti-ai-polish') >= 0)
  for (const other of ['story-deslop', 'deslop-pro-max', 'aidetect', 'human']) {
    if (idx(other) < 0) continue
    assert.ok(idx('novel-anti-ai-polish') < idx(other), `${other} 应排在 novel-anti-ai-polish 后面`)
  }
})

test('通用 skill 用对面那张表兜底，不塞进未分类；关键词不误伤', () => {
  // 小说清单里也躺着 ffmpeg / 配乐 / 出图这类通用 skill：归进对面表里说得出名字的分区
  assert.equal(categoryOf('novel', 'ffmpeg-skill', ''), 'edit')
  assert.equal(categoryOf('novel', 'anyaudio-scoring', ''), 'audio')
  assert.equal(categoryOf('novel', 'comfyui-skill-openclaw', ''), 'gen')
  assert.equal(categoryOf('novel', 'visual-novel', ''), 'write')
  // 对面的「精确点名」要赢过本模式的「关键词」：出图工具的说明里也带「角色 / 设定」，
  // 让本模式词表先赢就会把 comfyui / 豆包画布 / 即梦提示词归进「人物 · 设定」这种荒唐分区。
  assert.equal(categoryOf('novel', 'doubao-canvas', '账号池驱动，支持本地立绘当参考图保持角色一致'), 'gen')
  assert.equal(categoryOf('novel', 'jimeng-prompt-library', '即梦出图出视频 + 941 条实拍提示词库'), 'prompt')
  assert.equal(categoryOf('novel', 'video-recap', 'AI video editing and narration recap for shorts'), 'edit')
  // 没进表的新 skill：中文关键词按子串命中（「去 AI 味」这种连写也要认）
  assert.equal(categoryOf('novel', 'my-new-deslop', '帮正文去掉 AI 味、降朱雀检测率'), 'deslop')
  // 英文关键词必须按词边界：'DESCRIPTION' 里那个 script 不能把 skill 误判成剧本类
  assert.equal(categoryOf('drama', 'drama-dir-slug', 'SHORT_DRAMA_DESCRIPTION_BEGIN 长描述保留。DESCRIPTION_TAIL'), 'other')
  // 分区名两边都查得到（通用 skill 借用的分区也要有中文标题）
  assert.ok(categoryLabel('novel', 'edit').includes('剪'))
  assert.ok(categoryLabel('drama', 'deslop').length > 0)
})

test('IPC / preload / 界面都接上了：setCategory、setPriority、分区与折叠', () => {
  const settings = read('core/main-settings.js')
  assert.match(settings, /handle\('skill:setCategory'/)
  assert.match(settings, /handle\('skill:setPriority'/)
  assert.match(settings, /category: s\.category/, 'skill:list 要把分类带出去')
  assert.match(settings, /priority: s\.priority/, 'skill:list 要把优先级带出去')

  for (const f of ['preload.cjs', 'preload.mjs']) {
    const src = read(f)
    assert.match(src, /skillSetCategory: \(dir, cat, mode\) => call\('skill:setCategory', dir, cat, mode\)/, `${f} 要暴露 skillSetCategory`)
    assert.match(src, /skillSetPriority: \(dir, priority, mode\) => call\('skill:setPriority', dir, priority, mode\)/, `${f} 要暴露 skillSetPriority`)
  }

  const panes = read('renderer/skill-panes.js')
  assert.match(panes, /skill-cat/, '界面要渲染分区')
  assert.match(panes, /dataset\.cat = /, '分区要带 data-cat，拖放才知道落到哪')
  assert.match(panes, /addEventListener\('drop'/, '分区标题要能接住拖放')
  assert.match(panes, /collapsed/, '分区要能展开 / 收拢')
  assert.match(panes, /const foldKey = \(mode, pane, cat\) => `manju\.skillCat\./, '折叠状态的键要按 模式+栏+分区 分开')
  assert.match(panes, /localStorage\.setItem\(foldKey\(/, '折叠状态要记住')
  assert.match(panes, /api\.skillSetCategory\(/, '拖动后要写回主进程')
  assert.match(panes, /api\.skillSetPriority\(/, '要有「设为优先」入口')
  assert.match(panes, /createElement\('select'\)/, '触摸板用户要有一个不靠拖的入口')

  for (const f of ['renderer/style.css', 'renderer/novel-mode.css']) {
    assert.match(read(f), /\.skill-cat-head/, `${f} 要有分区样式`)
  }

  // 提示词里要带上分区，并说明「同区默认先用排最前的，但适用的有几个读几个，不能只读一个」
  const prompt = read('core/agent/skill-prompt.js')
  assert.match(prompt, /category/, '目录 JSON 要带分类，模型才分得清同类')
  assert.match(prompt, /同类/)
  assert.match(prompt, /不要只读一个|不能只读一个/, '不能限制成同区只读排最前的那个')
  assert.doesNotMatch(prompt, /只取排在最前的那一个/, '旧的「同区只取第一个」规则要删掉')
})

test.after(() => {
  delete process.env.MANJU_STUDIO_HOME
  fs.rmSync(home, { recursive: true, force: true })
})
