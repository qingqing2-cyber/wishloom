/**
 * 专家团队面板 + 成员界面（2026-12-19）回归测试。
 * 本地临时目录，不联网、不碰真实项目。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-expert-team-'))
process.env.MANJU_STUDIO_HOME = home

const store = await import('../core/store.js')
const ex = await import('../core/experts/index.js')
const runs = await import('../core/experts/runs.js')

function writeTeamPkg(dir) {
  fs.mkdirSync(path.join(dir, '.codebuddy-plugin'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'agents'), { recursive: true })
  const agent = (id, who, prof) =>
    `---\nname: ${id}\ndisplayName:\n  zh: ${who}\nprofession:\n  zh: ${prof}\ndescription: ${prof}\nmaxTurns: 80\n---\n${who}的正文\n`
  fs.writeFileSync(path.join(dir, 'agents', 'lead.md'), agent('lead', '江澜', '短剧统筹'), 'utf8')
  fs.writeFileSync(path.join(dir, 'agents', 'writer.md'), agent('writer', '文茵', '短剧编剧'), 'utf8')
  fs.writeFileSync(path.join(dir, 'agents', 'editor.md'), agent('editor', '陈编', '审稿编辑'), 'utf8')
  const manifest = {
    name: 'et-team',
    version: '1.0.0',
    description: '团队测试包',
    expertType: 'team',
    displayName: { zh: '测试专家团', en: 'ET Team' },
    profession: { zh: '测试' },
    teamInfo: { leadAgent: 'lead', memberAgents: ['writer', 'editor'] },
    members: [{ id: 'writer' }, { id: 'editor' }],
    agents: ['./agents/lead.md', './agents/writer.md', './agents/editor.md'],
    quickPrompts: [],
    defaultInitPrompt: { zh: '开始' },
  }
  fs.writeFileSync(path.join(dir, '.codebuddy-plugin', 'plugin.json'), JSON.stringify(manifest, null, 2), 'utf8')
}

test('专家团运行记录：idle → running → done；进程丢失的 running 算已中断（stale）', async () => {
  const p = store.createProject({ title: 'ET 状态', mode: 'novel' })

  // 没选专家包 → 没有 active（界面不画卡）
  let st = await runs.teamStatus(p.id)
  assert.equal(st.active, null)
  assert.deepEqual(st.members, [])

  // 装一个团队包并选上
  const dir = path.join(home, 'pkg-et-team')
  writeTeamPkg(dir)
  ex.installFromDir(dir, { mode: 'novel' })
  ex.setActiveExpert('novel', 'et-team')

  st = await runs.teamStatus(p.id)
  assert.equal(st.active.id, 'et-team')
  assert.equal(st.active.name, '测试专家团')
  assert.deepEqual(st.members.map((m) => m.id), ['writer', 'editor'])
  assert.equal(st.members[0].status, 'idle')
  assert.equal(st.members[1].status, 'idle')

  // 派活开始（tools-expert 的调用口径：id 以 sub- 开头，laneKey = 'sub-' + id）
  const rid = 'sub-test1'
  const laneKey = `sub-${rid}`
  runs.startRun(p.id, { id: rid, member: 'writer', memberName: '文茵', task: '写第 1 集剧本', goal: '交出 90 秒剧本', laneKey })

  // 模拟 isolate.js 往车道里写的过程记录
  const proj = await store.readProject(p.id)
  proj.agent = {
    ...(proj.agent || {}),
    lanes: {
      ...(proj.agent?.lanes || {}),
      [laneKey]: {
        history: [
          { role: 'user', text: '写第 1 集剧本' },
          { role: 'assistant', thought: '先看设定', text: '开始写剧本' },
          { role: 'tool', tool: 'patch_chapter', ok: true, text: '已写第 1 集', at: Date.now() },
        ],
      },
    },
  }
  await store.writeProject(proj)

  runs.progressRun(p.id, rid, { steps: 3, last: 'patch_chapter' })
  st = await runs.teamStatus(p.id)
  assert.equal(st.members[0].status, 'running', '派活中应显示 running')
  assert.match(st.members[0].task, /写第 1 集剧本/)
  assert.equal(st.members[0].steps, 3)
  assert.ok(st.members[0].lastActivity.includes('已写第 1 集') || st.members[0].lastActivity.includes('开始写剧本'))
  assert.equal(st.members[1].status, 'idle', '没派到的成员还是待命')

  let d = await runs.memberDetail(p.id, 'writer')
  assert.equal(d.ok, true)
  assert.equal(d.status, 'running')
  assert.equal(d.member.name, '文茵')
  assert.equal(d.history.length, 3)
  assert.equal(d.history[1].thought, '先看设定')

  // 结束
  runs.endRun(p.id, rid, { state: 'done', summary: '第 1 集剧本已写完', steps: 7 })
  st = await runs.teamStatus(p.id)
  assert.equal(st.members[0].status, 'done')
  assert.equal(st.members[0].steps, 7)
  assert.match(st.members[0].summary, /已写完/)

  d = await runs.memberDetail(p.id, 'writer')
  assert.equal(d.status, 'done')
  assert.match(d.summary, /第 1 集剧本已写完/)
  assert.equal(d.runs.length, 1)

  // 不存在的成员
  const d2 = await runs.memberDetail(p.id, 'nobody')
  assert.equal(d2.ok, false)

  // 文件里仍是 running，但内存里没登记（比如软件重启）→ 已中断（stale），不能永远显示「在干活」
  runs.startRun(p.id, { id: 'sub-t2', member: 'editor', memberName: '陈编', task: '审第 1 集', laneKey: 'sub-sub-t2' })
  runs.resetActiveForTest(p.id)
  st = await runs.teamStatus(p.id)
  assert.equal(st.members[1].status, 'stale')
})

// ---------------------------------------------------------------- 成员界面 DOM 冒烟

function makeEl(tag) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(), children: [], parentNode: null, className: '', title: '', type: '',
    textContent: '', hidden: false,
    appendChild(c) { c.parentNode = el; el.children.push(c); return c },
    append(...nodes) { for (const n of nodes) el.appendChild(n) },
    remove() { const p = el.parentNode; if (p) { const i = p.children.indexOf(el); if (i >= 0) p.children.splice(i, 1) } },
    setAttribute() {},
    addEventListener() {},
  }
  return el
}

function textOf(node) {
  const parts = []
  const visit = (n) => {
    if (typeof n.textContent === 'string' && n.textContent && !n.children.length) parts.push(n.textContent)
    for (const c of n.children || []) visit(c)
  }
  visit(node)
  return parts.join('')
}

test('成员界面 DOM：open 后显示成员名/状态/任务/历史，close 隐藏', async () => {
  const aside = makeEl('aside')
  aside.querySelector = () => null
  globalThis.document = { createElement: (t) => makeEl(t) }
  try {
    delete globalThis.getComputedStyle
  } catch { /* ignore */ }
  const api = {
    expertMember: async () => ({
      ok: true,
      data: {
        ok: true,
        member: { id: 'writer', name: '文茵', profession: '短剧编剧' },
        status: 'running',
        task: '写第 1 集剧本',
        goal: '交出 90 秒剧本',
        summary: '',
        steps: 2,
        startedAt: Date.now() - 3000,
        endedAt: 0,
        history: [
          { role: 'user', text: '写第 1 集剧本' },
          { role: 'assistant', tool: 'patch_chapter', thought: '先看设定', text: '开始写' },
          { role: 'tool', tool: 'patch_chapter', ok: true, text: '已写第 1 集', at: Date.now() },
        ],
        runs: [{ state: 'running', task: '写第 1 集剧本', startedAt: Date.now(), steps: 2 }],
      },
    }),
  }
  const { installExpertTeam } = await import('../renderer/expert-team-ui.js')
  const ui = installExpertTeam({ api, aside, getProjectId: () => 'proj-1' })
  assert.ok(ui, '应安装成功')
  ui.open('writer')
  await new Promise((r) => setTimeout(r, 10))
  const pane = aside.children.find((c) => c.className === 'et-pane')
  assert.ok(pane, 'aside 里应有 et-pane')
  assert.equal(pane.hidden, false)
  const all = textOf(pane)
  assert.match(all, /文茵/)
  assert.match(all, /短剧编剧/)
  assert.match(all, /在干活/)
  assert.match(all, /写第 1 集剧本/)
  assert.match(all, /用工具：patch_chapter/)
  assert.match(all, /已写第 1 集/)
  ui.close()
  assert.equal(pane.hidden, true)
})

// ---------------------------------------------------------------- 接线静态断言

test('专家团队接线：IPC / 权限清单 / 右栏卡片 / 成员界面 / 两模式壳都接上', () => {
  const root = path.resolve(import.meta.dirname, '..')
  const read = (p) => fs.readFileSync(path.join(root, p), 'utf8')

  const preload = read('preload.cjs')
  const preloadMjs = read('preload.mjs')
  const main = read('main.js')
  const manifest = read('scripts/ipc-manifest.mjs')
  for (const ch of ['expert:team', 'expert:member']) {
    assert.ok(preload.includes(`'${ch}'`), `preload.cjs 缺 ${ch}`)
    assert.ok(preloadMjs.includes(`'${ch}'`), `preload.mjs 缺 ${ch}`)
    assert.ok(main.includes(`handle('${ch}'`), `main.js 缺 ${ch} handler`)
    assert.ok(manifest.includes(`'${ch}'`), `ipc-manifest 缺 ${ch}`)
  }

  const capSide = read('renderer/cap-side.js')
  assert.ok(capSide.includes('function teamCard'), 'cap-side 缺专家团队卡')
  assert.ok(capSide.includes("'专家团队'"), '卡片标题应是「专家团队」')
  assert.ok(capSide.includes('openExpertMember'), '卡片点击应调 openExpertMember')
  assert.ok(capSide.includes('api.expertTeam'), 'cap-side 应查 expert:team')
  // 团队卡在用量卡之后入队（在它下面）
  const idxTok = capSide.indexOf('if (tkc) nodes.push(tkc)')
  const idxTeam = capSide.indexOf('if (etc) nodes.push(etc)')
  assert.ok(idxTok > 0 && idxTeam > idxTok, '专家团队卡应排在用量卡下面')

  const ui = read('renderer/expert-team-ui.js')
  assert.ok(ui.includes('export function installExpertTeam'))
  assert.ok(ui.includes('返回对话'))
  assert.ok(ui.includes('expertMember'))

  const app = read('renderer/app.js')
  const novel = read('renderer/novel-mode.js')
  for (const [name, src] of [['app.js', app], ['novel-mode.js', novel]]) {
    assert.ok(src.includes("from './expert-team-ui.js'"), `${name} 没引入 expert-team-ui`)
    assert.ok(src.includes('installExpertTeam('), `${name} 没装成员界面`)
    assert.ok(src.includes('openExpertMember:'), `${name} 没给能力卡传 openExpertMember`)
  }

  const css = read('renderer/style.css')
  assert.ok(css.includes('.cap-side-team') && css.includes('.cap-side-teamrow'), 'style.css 缺专家团队卡样式')
  assert.ok(css.includes('.et-pane') && css.includes('.et-badge'), 'style.css 缺成员界面样式')

  const dispatcher = read('core/agent/tools-expert.js')
  assert.ok(dispatcher.includes('startRun') && dispatcher.includes('endRun'), '派活工具没记运行状态')
})
