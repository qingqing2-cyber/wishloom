/**
 * Agent 多会话（2026-12-21）红绿测试。
 *
 * 数据口径：活动会话仍然住在 project.agent 根上（history/pending/queue/turns…），
 * 其余会话存在 project.agent.sessions[id]；切换 = 把当前根归档进 sessions、把目标记录换到根上。
 * 这样老的 project.agent.history 读写、旧测试、旧项目迁移全部不用改。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

const previousHome = process.env.MANJU_STUDIO_HOME
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wishloom-agent-sessions-'))
process.env.MANJU_STUDIO_HOME = home
process.env.MANJU_AGENT_AUTO_CONTINUE = '0'

const store = await import('../core/store.js')
const caps = await import('../core/dsh-lite/index.js')
const agent = await import('../core/agent/index.js')
caps.init(store.dataRoot())

after(() => {
  if (previousHome === undefined) delete process.env.MANJU_STUDIO_HOME
  else process.env.MANJU_STUDIO_HOME = previousHome
  fs.rmSync(home, { recursive: true, force: true })
})

const newProject = (title = '会话测试') => store.createProject({ title, mode: 'drama' })
const save = (pid, st) => agent.saveAgentStateForTest(pid, st)

test('[1] 新项目自带一个活动会话，标题默认「新会话」', async () => {
  const p = newProject()
  const list = await agent.agentSessions(p.id)
  assert.equal(list.activeId, 'main')
  assert.equal(list.sessions.length, 1)
  assert.equal(list.sessions[0].id, 'main')
  assert.equal(list.sessions[0].active, true)
  assert.equal(list.sessions[0].title, '新会话')
  const st = await agent.agentState(p.id)
  assert.equal(st.activeSessionId, 'main')
  assert.equal(st.sessionId, 'main')
  assert.equal(st.sessions.length, 1)
  assert.equal(agent.deriveSessionTitle([{ role: 'user', text: '帮我拆第 3 章的分镜' }]), '帮我拆第 3 章的分镜')
})

test('[2] 旧项目（没有 sessions 字段）迁移：历史保留、标题从第一条用户消息起、摘要车道仍是空串', async () => {
  const p = newProject()
  const proj = store.readProject(p.id)
  proj.agent = {
    history: [
      { role: 'user', text: '把第 2 章拆成 12 个镜头，风格冷一点', at: 100 },
      { role: 'assistant', text: '好，我先看正文', at: 101 },
    ],
    pending: null,
    mode: 'auto',
    draftTarget: 'candidate',
    turns: 3,
  }
  store.writeProject(p.id, proj)
  const list = await agent.agentSessions(p.id)
  assert.equal(list.activeId, 'main')
  assert.equal(list.sessions.length, 1)
  assert.equal(list.sessions[0].title, '把第 2 章拆成 12 个镜头，风格冷一点')
  assert.equal(list.sessions[0].messageCount, 2)
  const st = await agent.readAgentState(p.id)
  assert.equal(st.history.length, 2)
  assert.equal(st.mode, 'auto')
  assert.equal(st.draftTarget, 'candidate')
  assert.equal(st.sessionCompactLane, '')
})

test('[3] 新建会话：当前会话归档、新会话空历史、切回去历史原样回来', async () => {
  const p = newProject()
  const st0 = await agent.readAgentState(p.id)
  st0.history.push({ role: 'user', text: '第一段对话：先做角色定妆', at: 1 })
  await save(p.id, st0)

  const made = await agent.agentSessionNew(p.id)
  assert.ok(made.id && made.id !== 'main')
  assert.equal(made.activeId, made.id)
  let list = await agent.agentSessions(p.id)
  assert.equal(list.sessions.length, 2)
  assert.equal(list.activeId, made.id)
  const root = store.readProject(p.id)
  assert.equal(root.agent.history.length, 0, '新会话的活动历史应该是空的')
  assert.equal(root.agent.sessions.main.history.length, 1, '旧会话历史应归档在 sessions.main')

  const st1 = await agent.readAgentState(p.id)
  assert.equal(st1.history.length, 0)
  st1.history.push({ role: 'user', text: '第二段对话：出分镜图', at: 2 })
  await save(p.id, st1)

  await agent.agentSessionSwitch(p.id, 'main')
  list = await agent.agentSessions(p.id)
  assert.equal(list.activeId, 'main')
  const back = await agent.readAgentState(p.id)
  assert.equal(back.history.length, 1)
  assert.equal(back.history[0].text, '第一段对话：先做角色定妆')
  const root2 = store.readProject(p.id)
  assert.equal(root2.agent.sessions[made.id].history[0].text, '第二段对话：出分镜图')
})

test('[4] 后台会话隔离：别的会话在跑并写状态，不会盖掉当前活动会话；切过去能看到', async () => {
  const p = newProject()
  const st0 = await agent.readAgentState(p.id)
  st0.history.push({ role: 'user', text: '活动会话的话', at: 1 })
  await save(p.id, st0)
  const made = await agent.agentSessionNew(p.id)
  await agent.agentSessionSwitch(p.id, 'main')

  // 模拟「新会话在后台跑」：用 withSession 写它的状态
  await agent.withSession(made.id, async () => {
    const bg = await agent.readAgentState(p.id)
    assert.equal(bg.sessionId, made.id)
    assert.equal(bg.history.length, 0)
    bg.history.push({ role: 'user', text: '后台会话的话', at: 2 })
    bg.turns = 5
    await save(p.id, bg)
  })

  const root = store.readProject(p.id)
  assert.equal(root.agent.history.length, 1, '活动会话的根历史不能被后台会话盖掉')
  assert.equal(root.agent.history[0].text, '活动会话的话')
  assert.equal(root.agent.turns, 0)
  assert.equal(root.agent.sessions[made.id].history[0].text, '后台会话的话')
  assert.equal(root.agent.sessions[made.id].turns, 5)

  await agent.agentSessionSwitch(p.id, made.id)
  const cur = await agent.readAgentState(p.id)
  assert.equal(cur.history[0].text, '后台会话的话')
})

test('[5] 自动标题：第一条用户消息起名；重命名后不再被自动覆盖', async () => {
  const p = newProject()
  const st = await agent.readAgentState(p.id)
  st.history.push({ role: 'user', text: '帮我把第一章拆成分镜', at: 1 })
  await save(p.id, st)
  let list = await agent.agentSessions(p.id)
  assert.equal(list.sessions[0].title, '帮我把第一章拆成分镜')

  await agent.agentSessionRename(p.id, 'main', '分镜专场')
  list = await agent.agentSessions(p.id)
  assert.equal(list.sessions[0].title, '分镜专场')
  const st2 = await agent.readAgentState(p.id)
  st2.history.push({ role: 'user', text: '再来一条新消息', at: 2 })
  await save(p.id, st2)
  list = await agent.agentSessions(p.id)
  assert.equal(list.sessions[0].title, '分镜专场', '手动改过的标题不能被自动标题覆盖')

  // 新会话也会自动起名
  const made = await agent.agentSessionNew(p.id)
  const st3 = await agent.readAgentState(p.id)
  st3.history.push({ role: 'user', text: '给角色沈月出生图', at: 3 })
  await save(p.id, st3)
  list = await agent.agentSessions(p.id)
  assert.equal(list.sessions.find((x) => x.id === made.id).title, '给角色沈月出生图')
})

test('[6] 重置与截断只动指定会话；mode/draftTarget 是项目共享的，不被后台会话写坏', async () => {
  const p = newProject()
  const st = await agent.readAgentState(p.id)
  st.history.push({ role: 'user', text: '第一条', at: 1 }, { role: 'assistant', text: '回一', at: 2 }, { role: 'user', text: '第二条', at: 3 })
  await save(p.id, st)
  const made = await agent.agentSessionNew(p.id)
  const st2 = await agent.readAgentState(p.id)
  st2.history.push({ role: 'user', text: '新会话的话', at: 4 })
  await save(p.id, st2)
  // 切回 main，让新会话变成「后台会话」
  await agent.agentSessionSwitch(p.id, 'main')

  // 后台会话试图把 mode 写回 step —— 不应影响项目共享的 mode
  await agent.agentSetMode(p.id, 'full')
  await agent.withSession(made.id, async () => {
    const bg = await agent.readAgentState(p.id)
    assert.equal(bg.mode, 'full', '后台会话读到的应是共享 mode')
    bg.mode = 'step'
    await save(p.id, bg)
  })
  assert.equal(store.readProject(p.id).agent.mode, 'full')

  // 重置后台会话（新会话）：活动会话 main 不受影响
  await agent.agentReset(p.id, made.id)
  let list = await agent.agentSessions(p.id)
  assert.equal(list.sessions.find((x) => x.id === made.id).messageCount, 0)
  assert.equal(list.sessions.find((x) => x.id === 'main').messageCount, 3)
  assert.equal(list.activeId, 'main', '重置只清历史，不换会话')

  // 截断活动会话 main 到最后一条用户消息之前
  const stm = await agent.readAgentState(p.id)
  const ref = stm.history.find((m) => m.text === '第二条').ref
  assert.ok(ref)
  await agent.agentTruncate(p.id, ref, 'main')
  const after = await agent.readAgentState(p.id)
  assert.equal(after.history.length, 2)
  assert.equal(store.readProject(p.id).agent.history.length, 2)
})

test('[7] 删除会话：删非活动只删那条；删活动自动切到别的；删光了仍留一个新会话', async () => {
  const p = newProject()
  const st = await agent.readAgentState(p.id)
  st.history.push({ role: 'user', text: 'main 的话', at: 1 })
  await save(p.id, st)
  const a = await agent.agentSessionNew(p.id)
  let stA = await agent.readAgentState(p.id)
  stA.history.push({ role: 'user', text: 'A 的话', at: 2 })
  await save(p.id, stA)

  await agent.agentSessionDelete(p.id, 'main')
  let list = await agent.agentSessions(p.id)
  assert.equal(list.sessions.length, 1)
  assert.equal(list.activeId, a.id)

  const b = await agent.agentSessionNew(p.id)
  await agent.agentSessionDelete(p.id, b.id) // 删活动
  list = await agent.agentSessions(p.id)
  assert.equal(list.activeId, a.id, '删掉活动会话后应切回剩下的那条')
  assert.equal(list.sessions.length, 1)

  await agent.agentSessionDelete(p.id, a.id) // 删最后一条
  list = await agent.agentSessions(p.id)
  assert.equal(list.sessions.length, 1, '删光后仍保留一个新会话')
  assert.equal(list.activeId, list.sessions[0].id)
  const stEnd = await agent.readAgentState(p.id)
  assert.equal(stEnd.history.length, 0)
})

test('[8] 新会话的压缩车道独立：老会话是空串，新会话是 session:<id>', async () => {
  const p = newProject()
  const made = await agent.agentSessionNew(p.id)
  const st = await agent.readAgentState(p.id)
  assert.equal(st.sessionCompactLane, `session:${made.id}`)
  await agent.agentSessionSwitch(p.id, 'main')
  const old = await agent.readAgentState(p.id)
  assert.equal(old.sessionCompactLane, '')
})
