/**
 * 专家包（WorkBuddy 格式）+ 专家团派活 + 子任务默认自动放行（2026-12-19）回归测试。
 * 全部本地临时目录 + 假模型 HTTP 服务，不联网、不花余额、不碰真实项目。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { crc32 } from '../core/plugin-zip.js'

function freshHome(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `wishloom-experts-${tag}-`))
  process.env.MANJU_STUDIO_HOME = dir
  return dir
}

const ex = await import('../core/experts/index.js')
const runtime = await import('../core/experts/runtime.js')
const skills = await import('../core/agent/skills.js')
const tools = await import('../core/agent/tools.js')
const store = await import('../core/store.js')
const agent = await import('../core/agent/index.js')
const capIndex = await import('../core/dsh-lite/index.js')
const policy = await import('../core/agent/policy.js')
const hooks = await import('../core/dsh-lite/hooks.js')

/** 多条目 ZIP（store 方式，不压缩）。entries: [{name, text}] */
function makeZip(entries) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8')
    const data = Buffer.from(e.text, 'utf8')
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    locals.push(local, name, data)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)
    offset += 30 + name.length + data.length
  }
  const cd = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(cd.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cd, end])
}

/** 在磁盘上造一个 WorkBuddy 格式的专家包目录。 */
function writePkg(dir, { name, expertType, lead, members = [], quickPrompts = [], skills = [], avatar = null }) {
  fs.mkdirSync(path.join(dir, '.codebuddy-plugin'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'agents'), { recursive: true })
  const agentFile = (id, body, extra = '') =>
    `---\nname: ${id}\ndescription: ${id} desc\nprofession:\n  zh: ${id} 岗位\ndisplayName:\n  zh: ${id} 品牌\nmaxTurns: 80\n---\n# ${id}\n${body}\n${extra}`
  const agents = [`./agents/${lead.id}.md`, ...members.map((m) => `./agents/${m.id}.md`)]
  fs.writeFileSync(path.join(dir, 'agents', `${lead.id}.md`), agentFile(lead.id, lead.body), 'utf8')
  for (const m of members) fs.writeFileSync(path.join(dir, 'agents', `${m.id}.md`), agentFile(m.id, m.body), 'utf8')
  const manifest = {
    name,
    version: '1.2.3',
    description: 'desc en',
    expertType,
    displayName: { zh: `${name} 中文名`, en: name },
    profession: { zh: '测试职业' },
    displayDescription: { zh: `${name} 的中文说明` },
    ...(expertType === 'team' ? { teamInfo: { leadAgent: lead.id, memberAgents: members.map((m) => m.id) }, members: members.map((m) => ({ id: m.id })) } : {}),
    agents,
    quickPrompts: quickPrompts.map((zh) => ({ zh, en: zh })),
    defaultInitPrompt: { zh: '默认开场' },
    ...(avatar ? { avatar } : {}),
  }
  fs.writeFileSync(path.join(dir, '.codebuddy-plugin', 'plugin.json'), JSON.stringify(manifest, null, 2), 'utf8')
  if (avatar) {
    fs.mkdirSync(path.join(dir, 'avatars'), { recursive: true })
    fs.writeFileSync(path.join(dir, avatar), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  }
  for (const s of skills) {
    fs.mkdirSync(path.join(dir, 'skills', s.dir), { recursive: true })
    fs.writeFileSync(path.join(dir, 'skills', s.dir, 'SKILL.md'), `---\nname: ${s.name || s.dir}\ndescription: ${s.desc || '技能说明'}\n---\n${s.body || '技能正文'}`, 'utf8')
  }
}

function makePackages(base) {
  const single = path.join(base, 'pkg-single')
  writePkg(single, {
    name: 'drama-director-kit',
    expertType: 'agent',
    lead: { id: 'director', body: 'LEAD_SINGLE_SENTINEL 你是一位短剧导演。' },
    quickPrompts: ['帮我写第1集剧本', '把剧本转成分镜'],
    avatar: 'avatars/a.png',
  })
  const team = path.join(base, 'pkg-team')
  writePkg(team, {
    name: 'novel-studio-kit',
    expertType: 'team',
    lead: { id: 'chief', body: 'LEAD_TEAM_SENTINEL 你是主理人，只编排不亲自写。' },
    members: [
      { id: 'writer', body: 'MEMBER_WRITER_SENTINEL 你是正文主笔。' },
      { id: 'critic', body: 'MEMBER_CRITIC_SENTINEL 你是审稿人。' },
    ],
    quickPrompts: ['帮我从选题走到成稿'],
    skills: [{ dir: 'story-helper', name: '故事帮手', desc: '写故事时用', body: 'HELPER_SKILL_BODY' }],
    avatar: 'avatars/t.png',
  })
  return { single, team }
}

// ---------------------------------------------------------------- 1. 安装 / 模式隔离 / 选择

test('专家包：装到哪个模式就只在哪个模式出现；选哪个用哪个；跨模式选用被拒；zip 也能装', async () => {
  const home = freshHome('loader')
  const base = path.join(home, 'src')
  const { single, team } = makePackages(base)

  const a = ex.installFromDir(single, { mode: 'drama' })
  assert.equal(a.id, 'drama-director-kit')
  assert.equal(a.expertType, 'agent')
  assert.equal(a.name, 'drama-director-kit 中文名')
  assert.equal(a.version, '1.2.3')
  assert.equal(a.mode, 'drama')
  assert.ok(a.avatarAbs && fs.existsSync(a.avatarAbs), '头像文件应存在')

  // zip：把 team 包打成 zip 装到 novel
  const zipEntries = []
  const walk = (root, rel = '') => {
    for (const e of fs.readdirSync(root, { withFileTypes: true })) {
      const p = path.join(root, e.name)
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) walk(p, r)
      else zipEntries.push({ name: `novel-studio-kit/${r}`, text: fs.readFileSync(p, 'utf8') })
    }
  }
  // 头像/二进制条目别进 zip 文本测试（store 方式按 utf8 写会把 png 头改坏也没关系，这里只放文本文件）
  walk(team)
  const zipped = zipEntries.filter((e) => !/\.png$/.test(e.name))
  const b = ex.installFromZip(makeZip(zipped), { mode: 'novel' })
  assert.equal(b.id, 'novel-studio-kit')
  assert.equal(b.expertType, 'team')
  assert.equal(b.memberCount, 2)
  assert.deepEqual(b.members.map((m) => m.id), ['writer', 'critic'])

  // 模式过滤：短剧只看得到 drama 的，小说只看得到 novel 的
  assert.deepEqual(ex.listExperts('drama').map((x) => x.id), ['drama-director-kit'])
  assert.deepEqual(ex.listExperts('novel').map((x) => x.id), ['novel-studio-kit'])

  // 选哪个用哪个；不选（空串）就回到没选
  ex.setActiveExpert('drama', 'drama-director-kit')
  assert.equal(ex.activeExpertId('drama'), 'drama-director-kit')
  assert.equal(ex.activeExpertId('novel'), '')
  assert.equal(ex.activeExpertPackage('novel'), null)

  // 跨模式选用被拒（两个模式不互通）
  assert.throws(() => ex.setActiveExpert('novel', 'drama-director-kit'), /装在短剧模式里/)
  assert.throws(() => ex.setActiveExpert('drama', 'novel-studio-kit'), /装在小说模式里/)

  ex.setActiveExpert('drama', '')
  assert.equal(ex.activeExpertId('drama'), '')
  assert.equal(ex.activeExpertPackage('drama'), null)

  // 删掉：文件与登记都没了
  ex.removeExpert('drama-director-kit')
  assert.deepEqual(ex.listExperts('drama'), [])
  assert.equal(fs.existsSync(path.join(home, 'experts', 'drama-director-kit')), false)

  // 再选一次 novel 团并确认状态落盘
  ex.setActiveExpert('novel', 'novel-studio-kit')
  const disk = JSON.parse(fs.readFileSync(path.join(home, 'experts-index.json'), 'utf8'))
  assert.equal(disk.active.novel, 'novel-studio-kit')
  assert.equal(disk.active.drama, '')
})

// ---------------------------------------------------------------- 2. 提示词拼装

test('专家包运行时提示：主理人拿到原文+适配段+成员名册；成员拿到角色声明+原文', async () => {
  const home = freshHome('prompt')
  const base = path.join(home, 'src')
  const { single, team } = makePackages(base)
  ex.installFromDir(single, { mode: 'drama' })
  ex.installFromDir(team, { mode: 'novel' })
  ex.setActiveExpert('novel', 'novel-studio-kit')

  const pkg = ex.activeExpertPackage('novel')
  const lead = runtime.buildLeadPrompt({ pkg, mode: 'novel', catalog: 'TOOL_CATALOG_MARK', extra: 'EXTRA_RULE' })
  assert.ok(lead.includes('LEAD_TEAM_SENTINEL'), '主理人原文要在提示里')
  assert.ok(lead.includes('【许愿台运行环境'), '要带适配段')
  assert.ok(lead.includes('Read→read_file'), '要带 WorkBuddy 工具名对照')
  assert.ok(lead.includes('write_book_detail'), '小说模式要给出落点')
  assert.ok(lead.includes('【专家团成员名册'), '团队要注入成员名册')
  assert.ok(lead.includes('`writer`') && lead.includes('`critic`'), '名册要列成员 id')
  assert.ok(lead.includes('expert_team_dispatch'), '要告诉主理人怎么派活')
  assert.ok(lead.includes('TOOL_CATALOG_MARK') && lead.includes('EXTRA_RULE'))

  const w = runtime.findMember(pkg, 'writer')
  assert.ok(w, '找不到成员 writer')
  assert.equal(runtime.findMember(pkg, 'nobody'), null)
  const mp = runtime.buildMemberPrompt({ pkg, member: w, mode: 'novel', catalog: 'TOOL_CATALOG_MARK' })
  assert.ok(mp.includes('MEMBER_WRITER_SENTINEL'))
  assert.ok(mp.includes('【你的角色】'))
  assert.ok(mp.includes('writer 岗位'), '成员角色名用 profession')
  assert.ok(mp.includes('TOOL_CATALOG_MARK'))

  // 单人专家：没有成员名册段
  ex.setActiveExpert('drama', 'drama-director-kit')
  const singlePkg = ex.activeExpertPackage('drama')
  const leadS = runtime.buildLeadPrompt({ pkg: singlePkg, mode: 'drama', catalog: 'C' })
  assert.ok(leadS.includes('LEAD_SINGLE_SENTINEL'))
  assert.ok(!leadS.includes('【专家团成员名册'), '单人专家不该有成员名册')
  assert.ok(leadS.includes('write_shot'), '短剧模式要给出落点')
})

// ---------------------------------------------------------------- 3. 工具表 / 别名 / edit_file

test('专家兼容层：没选专家时工具表不变；选了专家才开放 Write/Edit/Bash，且别名参数能归一', async () => {
  const home = freshHome('tools')
  const base = path.join(home, 'src')
  const { single, team } = makePackages(base)
  ex.installFromDir(single, { mode: 'drama' })
  ex.installFromDir(team, { mode: 'novel' })

  // 没选专家：write_file 不可用（维护者专属），派活工具也不在
  assert.equal(tools.toolByName('write_file', 'drama'), null)
  assert.equal(tools.toolByName('expert_team_dispatch', 'drama'), null)
  assert.equal(tools.toolsForMode('drama').some((t) => t.name === 'write_file'), false)

  ex.setActiveExpert('drama', 'drama-director-kit')
  assert.ok(tools.toolByName('write_file', 'drama'), '选了专家后 write_file 可用')
  assert.ok(tools.toolByName('edit_file', 'drama'), '选了专家后 edit_file 可用')
  const wr = tools.toolByName('Write', 'drama')
  assert.equal(wr.name, 'write_file')
  assert.deepEqual(wr.__aliasArgs({ file_path: 'x.md', content: 'hi' }), { file_path: 'x.md', content: 'hi', path: 'x.md', text: 'hi' })
  const ed = tools.toolByName('Edit', 'drama')
  assert.equal(ed.name, 'edit_file')
  assert.equal(ed.__aliasArgs({ file_path: 'x.md', old_string: 'a', new_string: 'b' }).path, 'x.md')
  const bs = tools.toolByName('Bash', 'drama')
  assert.equal(bs.name, 'shell')
  assert.equal(bs.__aliasArgs({ command: 'echo 1', timeout: 3000 }).timeoutMs, 3000)
  const sk = tools.toolByName('Skill', 'drama')
  assert.equal(sk.name, 'read_skill')
  assert.equal(sk.__aliasArgs({ skill: 'story-helper' }).name, 'story-helper')
  assert.equal(tools.toolByName('Glob', 'drama').name, 'glob')
  assert.equal(tools.toolByName('Grep', 'drama').name, 'grep')
  // 单人专家没有团 → 派活工具不可用；团只在它的模式可用
  assert.equal(tools.toolByName('expert_team_dispatch', 'drama'), null)
  ex.setActiveExpert('novel', 'novel-studio-kit')
  assert.ok(tools.toolByName('expert_team_dispatch', 'novel'), '小说团激活后派活工具出现')
  assert.equal(tools.toolByName('expert_team_dispatch', 'drama'), null)

  // edit_file 真能用：替换唯一匹配；多处不唯一时报错；replace_all 全换
  const editFile = tools.TOOLS.find((t) => t.name === 'edit_file')
  assert.ok(editFile, 'TOOLS 里应有 edit_file')
  const f = path.join(home, 'edit-me.txt')
  fs.writeFileSync(f, 'alpha beta alpha', 'utf8')
  const r1 = await editFile.run({ projectId: '' }, { path: 'edit-me.txt', old_string: 'beta', new_string: 'BETA' })
  assert.equal(r1.ok, true)
  assert.equal(fs.readFileSync(f, 'utf8'), 'alpha BETA alpha')
  const r2 = await editFile.run({ projectId: '' }, { path: 'edit-me.txt', old_string: 'alpha', new_string: 'A' })
  assert.equal(r2.ok, false, '多处匹配不该瞎改')
  assert.match(r2.summary, /出现了 2 处/)
  const r3 = await editFile.run({ projectId: '' }, { path: 'edit-me.txt', old_string: 'alpha', new_string: 'A', replace_all: true })
  assert.equal(r3.ok, true)
  assert.equal(fs.readFileSync(f, 'utf8'), 'A BETA A')
})

// ---------------------------------------------------------------- 4. 专家自带技能

test('专家自带技能：只在选中该专家且对应模式时出现在 skill 清单里、可 read_skill', async () => {
  const home = freshHome('skills')
  const base = path.join(home, 'src')
  const { team } = makePackages(base)
  ex.installFromDir(team, { mode: 'novel' })

  // 没选专家（或装在短剧）时看不到
  assert.equal((await skills.listSkills('novel')).some((s) => s.dir === 'story-helper'), false)
  assert.equal((await skills.listSkills('drama')).some((s) => s.dir === 'story-helper'), false)

  ex.setActiveExpert('novel', 'novel-studio-kit')
  const list = await skills.listSkills('novel')
  const hit = list.find((s) => s.dir === 'story-helper')
  assert.ok(hit, '选了专家后应出现它自带的技能')
  assert.equal(hit.expert, true)
  assert.equal(hit.name, '故事帮手')
  assert.equal((await skills.listSkills('drama')).some((s) => s.dir === 'story-helper'), false, '小说专家的技能不该出现在短剧模式')
  const body = await skills.readSkill('story-helper', { mode: 'novel' })
  assert.match(body.text, /HELPER_SKILL_BODY/)
  await assert.rejects(() => skills.readSkill('story-helper', { mode: 'drama' }), /没有这个 skill/)

  // 取消使用后技能也消失
  ex.setActiveExpert('novel', '')
  assert.equal((await skills.listSkills('novel')).some((s) => s.dir === 'story-helper'), false)
})

// ---------------------------------------------------------------- 5. 子任务默认自动放行（设置 + 审批 hook）

test('子任务默认自动放行：缺省开；关掉后 approval.preTool 对 autoApprove:true 又会要求确认', async () => {
  const home = freshHome('auto')
  capIndex.init(home)
  assert.equal(policy.subagentAutoApproveEnabled(store.loadConfig()), true, '缺省配置应默认开')
  assert.equal(policy.subagentAutoApproveEnabled({ agent: { subagentAutoApprove: false } }), false)

  const spawnTool = { name: 'dsh_subagent_spawn', kind: 'gen' }
  const args = { task: 'x', autoApprove: true }
  // 默认设置（开）：审批补强不再为 autoApprove:true 追加确认
  const g1 = hooks.preTool(home, { tool: spawnTool, args, mustAsk: false, mode: 'never', projectId: 'p' })
  assert.notEqual(g1?.ask, true, '默认开时不该追加确认')

  // 设置关掉：回到「模型自己写 autoApprove:true 要人确认一次」
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ agent: { subagentAutoApprove: false } }), 'utf8')
  const g2 = hooks.preTool(home, { tool: spawnTool, args, mustAsk: false, mode: 'never', projectId: 'p' })
  assert.equal(g2?.ask, true, '关掉设置后应要求确认')
})

// ---------------------------------------------------------------- 6. 端到端：主理人 → 成员（独立车道 + 成员角色）→ 子任务内写入自动放行 → 结论回传

test('端到端假模型：专家团主理人派活给成员，成员以自己角色运行、写入被默认自动放行、结论回传主理人', async () => {
  const home = freshHome('e2e')
  capIndex.init(home)
  const base = path.join(home, 'src')
  const { team } = makePackages(base)
  ex.installFromDir(team, { mode: 'novel' })
  ex.setActiveExpert('novel', 'novel-studio-kit')

  const p = store.createProject({ title: '专家团集成用例', mode: 'novel' })
  await agent.agentReset(p.id)
  await agent.agentSetMode(p.id, 'step')

  const reqs = []
  let memberWrites = 0
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      reqs.push(body)
      const isMember = body.includes('MEMBER_WRITER_SENTINEL')
      const memberFile = path.join(store.projectPath(p.id), 'member-note.txt')
      let reply
      if (isMember) {
        if (!fs.existsSync(memberFile)) {
          memberWrites += 1
          // 故意用 WorkBuddy 原文里的别名工具名 + 它的参数键（file_path/content）：
          // 这一步在成员车道里要经过「待确认 → 自动放行 → 审批后执行」，
          // 回归 2026-12-19 修过的坑：别名参数必须在落 pending 前就映射成规范键。
          reply = { thought: '写一份成员笔记', tool: 'Write', args: { file_path: 'member-note.txt', content: 'MEMBER_DONE' } }
        } else {
          reply = { reply: 'MEMBER_CONCLUSION_42', done: true }
        }
      } else if (body.includes('MEMBER_CONCLUSION_42')) {
        reply = { reply: 'LEAD_FINAL_OK：成员结论已汇总', done: true }
      } else {
        reply = { thought: '派给 writer', tool: 'expert_team_dispatch', args: { member: 'writer', task: '按你的角色写一份成员笔记，并给出一句结论' } }
      }
      const payload = {
        id: 'fake', object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(reply) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(payload))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`
  try {
    store.patchConfig({
      llm: {
        active: 'fake',
        providers: { fake: { label: '假模型', baseUrl, apiKey: 'x', model: 'fake-1', kind: 'openai' } },
      },
    })
    const events = []
    const r1 = await agent.agentSend(p.id, '请开始这个任务', { providerId: 'fake', onEvent: (e) => events.push(e) })
    // 逐步档下「派活」本身是 gen 动作，先停下来问人一次（派活之后成员内部不再停）
    assert.equal(r1.action, 'need-confirm', `应先停在派活确认上，实际 ${r1.action}`)
    assert.equal(r1.pending.tool, 'expert_team_dispatch')

    // 第一个请求是主理人：系统提示里要有主理人原文 + 成员名册 + 派活工具 + 适配段
    const leadReq = reqs[0] || ''
    assert.ok(leadReq.includes('LEAD_TEAM_SENTINEL'), '主理人请求里没有专家包人设')
    assert.ok(leadReq.includes('【专家团成员名册'), '主理人请求里没有成员名册')
    assert.ok(leadReq.includes('expert_team_dispatch'), '主理人请求里没有派活工具')
    assert.ok(leadReq.includes('Read→read_file'), '主理人请求里没有适配段')

    // 点确认：派活执行 → 成员在独立车道跑（写文件需要确认 → 默认自动放行）→ 结论回传 → 主理人汇总
    const r2 = await agent.agentApprove(p.id, { providerId: 'fake', pendingId: r1.pending.pendingId, onEvent: (e) => events.push(e) })
    assert.ok(['reply', 'done'].includes(r2.action), `应走到最终答复，实际 ${r2.action} ${JSON.stringify(r2).slice(0, 200)}`)
    assert.match(String(r2.text || ''), /LEAD_FINAL_OK/)
    // 主理人最后一轮模型请求里应带着成员回传的结论（它据此才回出 LEAD_FINAL_OK）
    const lastLeadReq = reqs[reqs.length - 1] || ''
    assert.ok(lastLeadReq.includes('MEMBER_CONCLUSION_42'), '主理人最后一轮没拿到成员回传的结论')

    // 成员确实以自己的角色（成员 md）跑过
    const memberReq = reqs.find((b) => b.includes('MEMBER_WRITER_SENTINEL'))
    assert.ok(memberReq, '没有出现成员角色的模型请求 —— 成员车道没用成员 SOP')
    assert.ok(memberReq.includes('【你的角色】'), '成员请求缺少角色声明段')
    // 成员的写入被默认自动放行并真的落盘（期间没有再让人确认）
    assert.equal(memberWrites, 1)
    assert.equal(fs.readFileSync(path.join(store.projectPath(p.id), 'member-note.txt'), 'utf8'), 'MEMBER_DONE')
    // 成员内部那次写入没有让主对话再停一次：整个 agentApprove 一次就收到了主理人的最终答复；
    // 事件流里也不该出现以 write_file 为工具的主对话待确认（成员车道的 need-confirm 只是
    // 通过 progress 转播给界面看的，随后由 isolate 按「子任务默认自动放行」自动批准）。
    const parentConfirms = events.filter((e) => e.type === 'need-confirm' && e.tool === 'write_file')
    assert.equal(parentConfirms.length, 0, '成员内部的写入不应弹到主对话等确认')
    assert.equal(events.filter((e) => e.type === 'need-confirm').length >= 1, true)
  } finally {
    await new Promise((r) => server.close(r))
  }
})
