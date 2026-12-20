/**
 * Skill 清单 / MCP 清单 / 会话检索的模式隔离。
 *
 * 为什么值得单独测：
 *   这三个功能都长着同一张脸 —— 「列出你现在能用的东西」。它们的价值不在
 *   列得出来（那只要 readdir 一次），而在**列得对**：
 *     · 短剧模式不该看见小说专用 skill，否则模型读到「黄金三章」就开始写散文；
 *     · 小说模式不该看见只给短剧开的 MCP；
 *     · 会话检索不该把另一模式的章节捞进短剧的对话里。
 *   模式判断一旦取错字段（ctx.mode 是 toolMode，项目开 maintain 时会变成
 *   'maintain'），三个功能会一起静默失灵 —— 界面照常显示，内容全错。
 *   所以这里既测「隔离生效」，也测「ctx.mode 不会被当成项目模式」。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function freshHome(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dshcat-${tag}-`))
  process.env.MANJU_STUDIO_HOME = dir
  return dir
}

/** 在指定目录下造一个带 frontmatter 的 skill，返回它的目录名。 */
function makeSkill(root, name, description) {
  const dir = path.join(root, name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n正文。\n`,
    'utf8',
  )
  return name
}

test('P3-1 两个新能力包已注册，工具能按名字找到', async () => {
  const home = freshHome('reg')
  try {
    const capIndex = await import('../core/dsh-lite/index.js')
    capIndex.init(home)
    const registry = await import('../core/dsh-lite/registry.js')
    const tools = await import('../core/dsh-lite/tools.js')

    const skill = registry.getBundle('skill-catalog')
    const mcp = registry.getBundle('mcp-catalog')
    assert.ok(skill, 'skill-catalog 没注册上（检查 index.js 与 tools.js 两份 import 清单）')
    assert.ok(mcp, 'mcp-catalog 没注册上（检查 index.js 与 tools.js 两份 import 清单）')
    assert.equal(skill.group, '基础能力')
    assert.equal(mcp.group, '基础能力')

    assert.equal(tools.isCapTool('dsh_skill_list'), true)
    assert.equal(tools.isCapTool('dsh_mcp_list'), true)
    // bundleOfTool 返回的是包对象（不是 id），取 id 再比
    assert.equal(registry.bundleOfTool('dsh_skill_list')?.id, 'skill-catalog')
    assert.equal(registry.bundleOfTool('dsh_mcp_list')?.id, 'mcp-catalog')

    // 两个包都随软件发布、默认开 —— 它们是「看自己装了什么」的入口，关掉就看不见了
    assert.equal(skill.defaultEnabled, true)
    assert.equal(mcp.defaultEnabled, true)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('P3-2 skill 清单按目录归属隔离：短剧看不到小说专用，反之亦然', async () => {
  const home = freshHome('skill')
  const skills = await import('../core/agent/skills.js')
  // 2026-12-19：不再往仓库 skills/ 里写临时目录 —— 并发跑测试时别的文件正在扫同一个目录，
  // 会数出多出来的 skill（npm test 偶发 41 !== 42）。改用各自临时数据根的插件目录。
  const dramaRoot = path.join(home, 'plugins', 'skill')
  const novelRoot = path.join(home, 'plugins', 'skill-novel')
  const tag = `zz-cat-${Date.now().toString(36)}`
  const dramaName = `${tag}-drama`
  const novelName = `${tag}-novel`
  try {
    makeSkill(dramaRoot, dramaName, '短剧专用的分镜拆解')
    makeSkill(novelRoot, novelName, '小说专用的黄金三章体检')

    const forDrama = await skills.listSkills('drama')
    const forNovel = await skills.listSkills('novel')
    const dramaDirs = forDrama.map((s) => s.dir)
    const novelDirs = forNovel.map((s) => s.dir)

    assert.ok(dramaDirs.includes(dramaName), 'skills/ 里的 skill 没出现在短剧列表里')
    assert.equal(dramaDirs.includes(novelName), false, '小说专用 skill 漏进了短剧列表')
    assert.ok(novelDirs.includes(novelName), 'skills-novel/ 里的 skill 没出现在小说列表里')
    assert.equal(novelDirs.includes(dramaName), false, '短剧专用 skill 漏进了小说列表')

    // 字段齐全：前端靠 enabled 把「关掉的」画成灰的，缺了会显示成可用
    const one = forDrama.find((s) => s.dir === dramaName)
    assert.equal(one.enabled, true)
    assert.equal(one.scope, 'drama')
    assert.equal(one.description, '短剧专用的分镜拆解')
    assert.ok(one.chars > 0)
  } finally {
    fs.rmSync(path.join(dramaRoot, dramaName), { recursive: true, force: true })
    fs.rmSync(path.join(novelRoot, novelName), { recursive: true, force: true })
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('P3-3 用户显式改归属后，skill 跨模式出现（拖过的用户说了算）', async () => {
  const home = freshHome('scope')
  const skills = await import('../core/agent/skills.js')
  const scope = await import('../core/agent/skill-scope.js')
  // 2026-12-19：不再往仓库 skills/ 里写临时目录 —— 并发跑测试时别的文件正在扫同一个目录，
  // 会数出多出来的 skill（npm test 偶发 41 !== 42）。改用各自临时数据根的插件目录。
  const dramaRoot = path.join(home, 'plugins', 'skill')
  const tag = `zz-scope-${Date.now().toString(36)}`
  try {
    makeSkill(dramaRoot, tag, '原本属于短剧')
    assert.equal((await skills.listSkills('novel')).some((s) => s.dir === tag), false)

    scope.setScope(tag, 'novel')
    assert.equal((await skills.listSkills('novel')).some((s) => s.dir === tag), true)
    assert.equal((await skills.listSkills('drama')).some((s) => s.dir === tag), false)

    // 非法归属要当场拒绝，不能悄悄写进去
    assert.throws(() => scope.setScope(tag, 'movie'), /归属只能是/)

    // 传空串 = 回到出厂判断
    const back = scope.setScope(tag, '')
    assert.equal(back.explicit, false)
    assert.equal((await skills.listSkills('drama')).some((s) => s.dir === tag), true)
  } finally {
    fs.rmSync(path.join(dramaRoot, tag), { recursive: true, force: true })
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('P3-4 dsh_skill_list：项目模式说了算，ctx.mode=maintain 不能顶掉它', async () => {
  const home = freshHome('tool')
  const skills = await import('../core/agent/skills.js')
  const tools = await import('../core/dsh-lite/tools.js')
  // 2026-12-19：不再往仓库 skills/ 里写临时目录 —— 并发跑测试时别的文件正在扫同一个目录，
  // 会数出多出来的 skill（npm test 偶发 41 !== 42）。改用各自临时数据根的插件目录。
  const dramaRoot = path.join(home, 'plugins', 'skill')
  const novelRoot = path.join(home, 'plugins', 'skill-novel')
  const tag = `zz-tool-${Date.now().toString(36)}`
  try {
    makeSkill(dramaRoot, `${tag}-d`, '短剧那一个')
    makeSkill(novelRoot, `${tag}-n`, '小说那一个')
    const tool = tools.CAP_TOOLS.find((t) => t.name === 'dsh_skill_list')
    assert.ok(tool, 'dsh_skill_list 没出现在 CAP_TOOLS 里')

    // 项目是小说模式 → 只列小说的
    const novel = await tool.run({ projectId: 'p1', projectMode: 'novel' }, {})
    assert.equal(novel.ok, true)
    assert.equal(novel.mode, 'novel')
    assert.ok(novel.skills.some((s) => s.dir === `${tag}-n`))
    assert.equal(novel.skills.some((s) => s.dir === `${tag}-d`), false)

    // 维护模式的 ctx.mode 是 'maintain'，但项目还是短剧 → 必须按短剧列
    const maintain = await tool.run({ projectId: 'p1', projectMode: 'drama', mode: 'maintain' }, {})
    assert.equal(maintain.ok, true)
    assert.equal(maintain.mode, 'drama', 'ctx.mode=maintain 被当成了项目模式')
    assert.ok(maintain.skills.some((s) => s.dir === `${tag}-d`))

    // 显式传 mode 覆盖项目模式
    const forced = await tool.run({ projectId: 'p1', projectMode: 'drama' }, { mode: 'novel' })
    assert.equal(forced.mode, 'novel')
    assert.ok(forced.skills.some((s) => s.dir === `${tag}-n`))

    // keyword 只筛名字/说明，不改模式
    const kw = await tool.run({ projectId: 'p1', projectMode: 'drama' }, { keyword: 'zz-不存在-' + tag })
    assert.equal(kw.ok, true)
    assert.equal(kw.count, 0)
    assert.ok(kw.hint)
  } finally {
    fs.rmSync(path.join(dramaRoot, `${tag}-d`), { recursive: true, force: true })
    fs.rmSync(path.join(novelRoot, `${tag}-n`), { recursive: true, force: true })
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('P3-5 dsh_mcp_list：按 modes 隔离，token 只报有没有不报是什么', async () => {
  const home = freshHome('mcp')
  try {
    const servers = await import('../core/mcp/servers.js')
    const tools = await import('../core/dsh-lite/tools.js')
    const tag = `zz${Date.now().toString(36)}`

    servers.upsertServer({ id: `${tag}-drama`, name: '短剧专用', transport: 'http', url: 'https://example.com/mcp', modes: ['drama'], token: 'sk-secret-value' })
    servers.upsertServer({ id: `${tag}-both`, name: '两边通用', transport: 'http', url: 'https://example.com/mcp' })
    servers.upsertServer({ id: `${tag}-broken`, name: '起不来', transport: 'stdio', command: 'zz-no-such-binary-xyz' })

    const tool = tools.CAP_TOOLS.find((t) => t.name === 'dsh_mcp_list')
    assert.ok(tool, 'dsh_mcp_list 没出现在 CAP_TOOLS 里')

    const forDrama = await tool.run({ projectMode: 'drama' }, {})
    const forNovel = await tool.run({ projectMode: 'novel' }, {})
    const ids = (r) => r.servers.map((s) => s.id)

    assert.equal(forDrama.ok, true)
    assert.equal(forDrama.mode, 'drama')
    assert.ok(ids(forDrama).includes(`${tag}-drama`), 'drama 专用那台没列出来')
    assert.ok(ids(forDrama).includes(`${tag}-both`), '通用那台没列出来')

    assert.equal(ids(forNovel).includes(`${tag}-drama`), false, 'drama 专用的 MCP 漏进了小说模式')
    assert.ok(ids(forNovel).includes(`${tag}-both`), '通用那台在小说模式里也该在')

    // 显式 mode 能跨过去
    const forced = await tool.run({ projectMode: 'novel' }, { mode: 'drama' })
    assert.ok(ids(forced).includes(`${tag}-drama`))

    // 打码：返回体里不许出现 token 明文，但要能看出「配了」
    const withToken = forDrama.servers.find((s) => s.id === `${tag}-drama`)
    assert.equal(withToken.hasToken, true)
    assert.equal(JSON.stringify(forDrama).includes('sk-secret-value'), false, 'MCP 清单把 token 明文吐出来了')

    // stdio 型找不到命令 → ready:false，并且摘要里点名
    const broken = forDrama.servers.find((s) => s.id === `${tag}-broken`)
    assert.equal(broken.ready, false)
    assert.ok(broken.missing.length > 0)
    assert.match(forDrama.summary, /起不来/)

    // 维护模式的 ctx.mode 同样不能顶掉项目模式
    const maintain = await tool.run({ projectMode: 'drama', mode: 'maintain' }, {})
    assert.equal(maintain.mode, 'drama')

    for (const id of [`${tag}-drama`, `${tag}-both`, `${tag}-broken`]) servers.removeServer(id)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('P3-6 会话检索：索引里带模式，默认只搜当前模式，mode:all 才跨过去', async () => {
  const home = freshHome('search')
  try {
    const store = await import('../core/store.js')
    const ss = await import('../core/dsh-lite/bundles/session-search.js')
    const tools = await import('../core/dsh-lite/tools.js')

    const drama = store.createProject({ title: '短剧甲', mode: 'drama' })
    const novel = store.createProject({ title: '小说乙', mode: 'novel' })
    const KEY = '录取通知书'
    store.patchProject(drama.id, { shots: [{ id: 'S01', visual: `${KEY}递到手上`, line: '妈，我考上了' }] })
    store.patchProject(novel.id, { chapters: [{ id: 'c1', title: '第一章', text: `${KEY}压在桌角，纸边卷了。` }] })

    const stat = ss.rebuild(home, { full: true })
    assert.ok(stat.docs >= 2, '索引里没有两边的正文')

    const tool = tools.CAP_TOOLS.find((t) => t.name === 'dsh_session_search')
    assert.ok(tool, 'dsh_session_search 没出现在 CAP_TOOLS 里')

    const onlyDrama = await tool.run({ projectMode: 'drama' }, { query: KEY })
    assert.equal(onlyDrama.ok, true)
    assert.equal(onlyDrama.scope, 'drama')
    assert.ok(onlyDrama.hits.length > 0, '短剧模式搜不到自己的镜头')
    assert.equal(onlyDrama.hits.every((h) => h.m === 'drama'), true, '小说章节漏进了短剧检索')
    assert.equal(onlyDrama.hits.every((h) => h.project === drama.id), true)

    const onlyNovel = await tool.run({ projectMode: 'novel' }, { query: KEY })
    assert.equal(onlyNovel.scope, 'novel')
    assert.equal(onlyNovel.hits.every((h) => h.m === 'novel'), true, '短剧镜头漏进了小说检索')
    assert.equal(onlyNovel.hits.some((h) => h.project === novel.id), true)

    // 跨模式必须显式要
    const all = await tool.run({ projectMode: 'drama' }, { query: KEY, mode: 'all' })
    assert.equal(all.scope, 'all')
    const projects = new Set(all.hits.map((h) => h.project))
    assert.equal(projects.has(drama.id) && projects.has(novel.id), true, 'mode:all 没有跨到另一边')

    // 搜不到时的提示要指出「可能在另一个模式」
    const miss = await tool.run({ projectMode: 'drama' }, { query: 'zz-绝不存在-' + Date.now() })
    assert.equal(miss.hits.length, 0)
    assert.match(miss.hint, /另一个模式/)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})
