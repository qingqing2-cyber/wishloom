/**
 * ⑧ tool-todo —— 让它自己列清单，别干到一半忘了前面。
 *
 * 为什么这不是「花架子」：
 *   一轮 Agent 最多 200 步，中间会压缩上下文（core/agent/index.js 的 compact）。
 *   压缩之后「我做到第几步了」最先丢。清单落在项目文件里，压多少次都还在，
 *   而且下一次开新对话也能接上。
 *
 * 存在哪：项目 json 的 `agent.todo`（不是 userdata）。
 *   理由：清单是这本书/这部片子的一部分，跟着项目走 —— 项目备份、复制、
 *   发给别人时清单一起来；卸载能力也不会把它删掉。
 *
 * 形状：`[{ id, text, state:'todo'|'doing'|'done', at }]`
 *   id 用 `t1/t2/...` 递增，不重用 —— 重用了「改第 3 条」会改错。
 */
import { registerBundle } from '../registry.js'
import { readProject, patchProject } from '../../store.js'
import { ok, bad, clip } from '../util.js'

const MAX_ITEMS = 40
const STATES = ['todo', 'doing', 'done']

function readTodo(projectId) {
  let p
  try {
    p = readProject(projectId)
  } catch {
    return null
  }
  const list = p?.agent?.todo
  return Array.isArray(list) ? list : []
}

function writeTodo(projectId, list) {
  patchProject(projectId, { agent: { todo: list } })
  return list
}

/** 下一个 id：取现有最大数字 +1，删过的不复用。 */
function nextId(list) {
  let max = 0
  for (const it of list) {
    const m = /^t(\d+)$/.exec(String(it?.id || ''))
    if (m) max = Math.max(max, Number(m[1]))
  }
  return `t${max + 1}`
}

function render(list) {
  if (!list.length) return '清单是空的'
  const mark = { todo: '☐', doing: '▶', done: '☑' }
  return list.map((it) => `${mark[it.state] || '☐'} ${it.id} ${it.text}`).join('\n')
}

registerBundle({
  id: 'tool-todo',
  name: '任务清单',
  group: 'Agent 核心',
  note: '把多步任务摊开写在项目里，压缩上下文也不丢',
  version: '1.0.0',
  defaultEnabled: true,
  rows: [
    {
      id: 'todo',
      kind: 'read',
      label: '当前清单',
      callable: 'dsh_todo_write',
      panel: 'capability-detail',
      action: null,
    },
  ],
  tools: [
    {
      name: 'dsh_todo_write',
      kind: 'text',
      label: '维护任务清单',
      desc:
        '把一件要分好几步做的事摊成清单，之后每完成一步回来改状态。' +
        '任务超过三步、或者你发现自己开始重复做同一件事时用它。' +
        'action 三选一：set（整份替换）、add（加一条）、update（改一条的状态或文字）。' +
        '不传 action 或 action=read 读当前清单。',
      params: {
        action: 'read | set | add | update，不传就是读',
        items: 'set 用。字符串数组，整份替换',
        text: 'add 用。这一条要做什么',
        id: 'update 用。改哪一条，如 t3',
        state: 'update 用。todo | doing | done',
      },
      run: async (ctx, a) => {
        const pid = ctx?.projectId
        if (!pid) return bad('这个工具要在项目里用（拿不到 projectId）')
        const list = readTodo(pid)
        if (list === null) return bad(`读不到项目 ${pid}`)
        const action = String(a?.action ?? '').trim()

        if (!action || action === 'read') {
          return ok(`清单 ${list.filter((x) => x.state === 'done').length}/${list.length} 完成`, {
            todo: list,
            text: render(list),
          })
        }

        if (action === 'set') {
          const raw = Array.isArray(a?.items) ? a.items : []
          if (!raw.length) return bad('set 需要 items：字符串数组，比如 ["读原文","拆章","写大纲"]')
          if (raw.length > MAX_ITEMS) return bad(`最多 ${MAX_ITEMS} 条，现在给了 ${raw.length} 条`)
          const now = new Date().toISOString()
          const fresh = raw.map((t, i) => ({
            id: `t${i + 1}`,
            text: clip(String(t ?? ''), 200),
            state: 'todo',
            at: now,
          }))
          writeTodo(pid, fresh)
          return ok(`清单已重建，${fresh.length} 条`, { todo: fresh, text: render(fresh) })
        }

        if (action === 'add') {
          const text = clip(String(a?.text ?? ''), 200)
          if (!text) return bad('add 需要 text：这一条要做什么')
          if (list.length >= MAX_ITEMS) return bad(`清单已经 ${MAX_ITEMS} 条了，先删几条再add`)
          const item = { id: nextId(list), text, state: STATES.includes(a?.state) ? a.state : 'todo', at: new Date().toISOString() }
          const next = [...list, item]
          writeTodo(pid, next)
          return ok(`加了 ${item.id}：${text}`, { todo: next, text: render(next) })
        }

        if (action === 'update') {
          const id = String(a?.id ?? '').trim()
          if (!id) return bad('update 需要 id：改哪一条，比如 t3')
          const i = list.findIndex((x) => x.id === id)
          if (i < 0) return bad(`没有 ${id}。现在有的是：${list.map((x) => x.id).join('、') || '（空）'}`)
          const next = list.map((x) => ({ ...x }))
          if (a?.state != null) {
            if (!STATES.includes(a.state)) return bad(`state 只能是 ${STATES.join(' / ')}`)
            next[i].state = a.state
            next[i].at = new Date().toISOString()
          }
          if (a?.text != null) next[i].text = clip(String(a.text), 200)
          writeTodo(pid, next)
          const done = next.filter((x) => x.state === 'done').length
          return ok(`${id} 已更新，${done}/${next.length} 完成`, { todo: next, text: render(next) })
        }

        return bad(`不认识的 action：${action}。只有 read / set / add / update，或者不传 action 读清单`)
      },
    },
  ],
  // 界面传参的声明（2026-12-08 审计：cap:call 要有参数校验）。
  paramSchema: { detail: { type: 'string' } },
  api: {
    read: readTodo,
    /** 界面用：给设置页详情面板画清单。 */
    detail(projectId) {
      const list = readTodo(projectId)
      return list === null ? { ok: false, why: '项目不存在' } : { ok: true, todo: list, text: render(list) }
    },
    /**
     * 界面用：点一下清单行就翻状态（2026-12-09 用户 m41470「能创建任务」）。
     * 只允许 todo ↔ done；doing 是模型自己标的「正在做」，不该由界面手点。
     */
    toggle(projectId, id) {
      const list = readTodo(projectId)
      if (list === null) return bad('项目不存在')
      const i = list.findIndex((x) => x.id === String(id || ''))
      if (i < 0) return bad(`没有 ${id}`)
      const next = list.map((x) => ({ ...x }))
      next[i].state = next[i].state === 'done' ? 'todo' : 'done'
      next[i].at = new Date().toISOString()
      writeTodo(projectId, next)
      return ok(`${id} → ${next[i].state === 'done' ? '做完了' : '待做'}`, { todo: next, text: render(next) })
    },
    /** 界面用：清掉所有已完成的条目（全部做完时自动收走，别让旧清单一直挂着）。 */
    clearDone(projectId) {
      const list = readTodo(projectId)
      if (list === null) return bad('项目不存在')
      const next = list.filter((x) => x.state !== 'done')
      const removed = list.length - next.length
      if (removed) writeTodo(projectId, next)
      return ok(removed ? `清掉 ${removed} 条已完成` : '没有已完成的条目', { todo: next, text: render(next) })
    },
    /** 界面用：加一条。 */
    add(projectId, text) {
      const list = readTodo(projectId)
      if (list === null) return bad('项目不存在')
      const t = clip(String(text ?? ''), 200)
      if (!t) return bad('要写这一条做什么')
      if (list.length >= MAX_ITEMS) return bad(`清单已经 ${MAX_ITEMS} 条了`)
      const item = { id: nextId(list), text: t, state: 'todo', at: new Date().toISOString() }
      const next = [...list, item]
      writeTodo(projectId, next)
      return ok(`加了 ${item.id}：${t}`, { todo: next, text: render(next) })
    },
  },
})
