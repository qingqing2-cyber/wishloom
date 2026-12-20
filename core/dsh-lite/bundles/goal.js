/**
 * ⑨ goal —— 一个跨轮次活着的目标。
 *
 * 和「任务清单」的分工（这两件事老被混在一起）：
 *   清单 = 这一次要做哪几步，做完就删。
 *   目标 = 这件大事要干到什么程度算完，可能几十轮都在。
 * 所以目标存 userdata（跟人走，不跟项目走），清单存项目（跟项目走）。
 *
 * 为什么不塞进 continuation.js：
 *   那个文件是纯函数（零模型零网络，只算「要不要续」）。目标是有状态的，
 *   混进去以后那段最该被单测的逻辑就没法单测了。这里只把「该不该续」
 *   的判断结果喂给它：api.shouldContinue()。
 *
 * 什么时候算完成：必须有人（用户）或者 Agent 自己明确说 done。
 *   步数用完、连续两轮没进展都不算完成 —— 那只是「卡住了」，得报出来。
 */
import { registerBundle } from '../registry.js'
import { dataRoot } from '../../store.js'
import { readState, patchBundle } from '../state.js'
import { ok, bad, clip, ago } from '../util.js'
import { append } from '../log.js'

// 目标不设轮数上限（用户 m36879：「不要设置agent的轮数限制」）。
// 旧的 40 轮会让长活跑到一半硬停（一本书 112 章那种永远做不完）。
// 真正的刹车在 runOneLoop 的 noOk / sameKey 和模型预算，不靠轮数；
// 0 = 不限，跟 maxSteps 用同一个哨兵（JSON 存不下 Infinity）。
const MAX_ROUNDS = 0

function cfg() {
  const c = readState(dataRoot()).bundles?.goal?.config ?? {}
  return {
    objective: String(c.objective ?? ''),
    /**
     * 这个目标是在哪个项目里设的（2026-12-06 用户 m32585）。
     *
     * 目标本身是「跟人走」的（跨项目的长期事），但界面把它画在每个项目的
     * Agent 侧栏上，于是新项目一打开就看见上个项目留下的「把前 20 章拆完」，
     * 看着像它自己冒出来的。带上 projectId，侧栏才能只给本项目的项目看。
     * 老记录没有这个字段 → 视为「不归任何项目」，只在书架（没开项目）时显示。
     */
    projectId: String(c.projectId ?? ''),
    state: ['active', 'paused', 'done', 'blocked'].includes(c.state) ? c.state : 'idle',
    rounds: Number(c.rounds ?? 0) || 0,
    // 轮数不设上限（用户 m36879：「不要设置agent的轮数限制」）。
    // 老配置里可能还写着 40/200，一律不看也不回显 —— 传进来的 maxRounds 直接忽略，
    // 状态里只报「已跑 N 轮」，不再出现 0/0 或 N/限。
    maxRounds: 0,
    startedAt: c.startedAt ?? null,
    updatedAt: c.updatedAt ?? null,
    note: String(c.note ?? ''),
    // 乐观锁：每次改都 +1。界面拿着旧 revision 来改 = 中间被别人改过，
    // 直接拒掉，而不是把别人的改动悄悄盖掉（DSH 的 update_goal 就是这么做的）。
    revision: Number(c.revision ?? 0) || 0,
    // 「卡住了」要连续 3 轮同一个阻塞才算数。一轮就判死，长任务会被误杀；
    // 永远不判，又会变成一个无限续跑的僵尸。
    blockedHits: Number(c.blockedHits ?? 0) || 0,
    blockedReason: String(c.blockedReason ?? ''),
  }
}

function save(patch) {
  const root = dataRoot()
  const cur = cfg()
  const next = { ...cur, ...patch, revision: cur.revision + 1, updatedAt: new Date().toISOString() }
  patchBundle(root, 'goal', { config: next })
  return next
}

function roundText(g) {
  return `已跑 ${g.rounds} 轮`
}

function brief(g) {
  if (!g.objective) return '没有设定目标'
  const tag = { active: '进行中', paused: '已暂停', done: '已完成', blocked: '卡住了', idle: '未设' }[g.state] ?? g.state
  return `${tag}：${clip(g.objective, 80)}（${roundText(g)}）`
}

registerBundle({
  id: 'goal',
  name: '目标',
  group: 'Agent 核心',
  note: '一个跨轮次活着的完成标准，撑起自动续跑',
  version: '1.0.0',
  defaultEnabled: false, // 默认关：它会改变续跑行为，得人自己开
  rows: [
    {
      id: 'goal',
      kind: 'read',
      label: '当前目标',
      callable: 'dsh_goal_status',
      panel: 'capability-detail',
      action: null,
    },
  ],
  tools: [
    {
      name: 'dsh_goal_create',
      kind: 'text',
      label: '设定目标',
      desc:
        '给这次长期任务定一个完成标准。定了以后每一轮续跑都会看到它，' +
        '不至于跑着跑着跑偏。objective 要写成「什么算做完」，不是「去做什么」——' +
        '「把前 20 章拆完并写出分集大纲」比「处理这本书」有用。',
      params: {
        objective: '必填。完成标准，一句话（目标不设轮数上限）',
      },
      run: async (_ctx, a) => {
        const objective = clip(String(a?.objective ?? '').trim(), 400)
        if (!objective) return bad('objective 必填：什么算做完？')
        const g = save({
          objective,
          // 记下是在哪本里设的，侧栏才不会把它画到别的书上
          projectId: String(_ctx?.projectId || ''),
          state: 'active',
          rounds: 0,
          startedAt: new Date().toISOString(),
          maxRounds: 0,
        })
        append(dataRoot(), 'goal', { event: 'create', objective })
        return ok(`目标已设定：${clip(objective, 60)}`, g)
      },
    },
    {
      name: 'dsh_goal_status',
      kind: 'read',
      label: '看目标进度',
      desc: '看目标是什么、跑到第几轮、还剩几轮。每轮开始前看一眼，别跑偏。',
      params: {},
      run: async () => {
        const g = cfg()
        const started = g.startedAt ? Date.parse(g.startedAt) : NaN
        const when = Number.isFinite(started) ? started : Number(g.startedAt)
        return ok(brief(g) + (Number.isFinite(when) && when > 0 ? `，开始于 ${ago(when)}` : ''), g)
      },
    },
    {
      name: 'dsh_goal_update',
      kind: 'text',
      label: '更新目标状态',
      desc:
        'action=round 记一轮（续跑时自动调，一般不用手动）；' +
        'action=done 表示真做完了（要有依据，别为了结束而结束）；' +
        'action=paused 暂停；action=blocked 卡住了并写明卡在哪；' +
        'action=edit 改完成标准。',
      params: {
        action: 'round | done | paused | blocked | edit',
        note: 'blocked 或 edit 时写清原因/新目标',
      },
      run: async (_ctx, a) => {
        const g = cfg()
        const action = String(a?.action ?? '').trim()
        if (!g.objective) return bad('还没设目标，先 dsh_goal_create')
        // 乐观锁：界面/Agent 拿着旧 revision 来改，说明中间有人改过 —— 拒掉，让它先看一眼。
        const rev = a?.revision
        if (rev !== undefined && rev !== null && rev !== '' && Number(rev) !== g.revision) {
          return bad(`目标已经被改过（现在 revision ${g.revision}，你手里是 ${rev}）。先 dsh_goal_status 看一眼再改`)
        }
        if (action === 'round') {
          const next = save({ rounds: g.rounds + 1 })
          return ok(`第 ${next.rounds} 轮`, next)
        }
        if (action === 'done') {
          const next = save({ state: 'done', blockedHits: 0, blockedReason: '' })
          append(dataRoot(), 'goal', { event: 'done', rounds: g.rounds })
          return ok(`目标完成：${clip(g.objective, 60)}（共 ${g.rounds} 轮）`, next)
        }
        if (action === 'paused') return ok('目标已暂停', save({ state: 'paused', blockedHits: 0 }))
        if (action === 'blocked') {
          const note = clip(String(a?.note ?? '').trim(), 300)
          if (!note) return bad('blocked 要写 note：卡在哪了？否则下次还是不知道')
          // 连续 3 轮同一个阻塞才真判死；换了个说法就先重新计数。
          const hits = note === g.blockedReason ? g.blockedHits + 1 : 1
          append(dataRoot(), 'goal', { event: 'blocked', note, hits })
          if (hits < 3) {
            const next = save({ blockedHits: hits, blockedReason: note, note })
            return ok(
              `已记下卡点（第 ${hits}/3 次）：${note}。还没判死 —— 换个办法再试一轮，连续 3 次同一个卡点才停`,
              next,
            )
          }
          return ok(`连续 3 次卡在同一处，判为卡住：${note}`, save({ state: 'blocked', note, blockedHits: hits, blockedReason: note }))
        }
        if (action === 'edit') {
          const note = clip(String(a?.note ?? '').trim(), 400)
          if (!note) return bad('edit 要写 note：新的完成标准是什么')
          return ok('目标已改', save({ objective: note, state: 'active', rounds: 0, note: '', blockedHits: 0, blockedReason: '' }))
        }
        return bad(`不认识的 action：${action}。只有 round / done / paused / blocked / edit`)
      },
    },
  ],
  // 界面传参的声明（2026-12-08 审计：cap:call 要有参数校验，不能什么形状都往方法里塞）。
  paramSchema: {
    setObjective: { type: 'string' },
    adopt: { type: 'string' },
  },
  api: {
    current: cfg,
    brief,
    /**
     * 设置页用的三个动作。
     *
     * 为什么不能让界面直接 `setConfig({objective})`：setConfig 是原样合并，
     * 改了 objective 却不会把 state 拨回 active、不会清 rounds —— 用户会看到
     * 「新目标，进度 7/40」，然后自动续跑立刻停住（state 还是 done）。所以
     * 这三个动作各自负责把相关字段一起改对。
     */
    setObjective(text) {
      const objective = clip(String(text ?? '').trim(), 400)
      if (!objective) return bad('目标不能为空')
      const g = save({ objective, state: 'active', rounds: 0, note: '' })
      append(dataRoot(), 'goal', { event: 'create', objective })
      return ok(`目标已设定：${clip(objective, 60)}`, g)
    },
    markDone() {
      const g = cfg()
      if (!g.objective) return bad('还没设目标')
      const next = save({ state: 'done' })
      append(dataRoot(), 'goal', { event: 'done', rounds: g.rounds })
      return ok(`目标已完成（共 ${g.rounds} 轮）`, next)
    },
    /** active ↔ paused。done / blocked 也允许重新开（人可能想接着干）。 */
    togglePause() {
      const g = cfg()
      if (!g.objective) return bad('还没设目标')
      const next = save({ state: g.state === 'active' ? 'paused' : 'active' })
      return ok(next.state === 'active' ? '目标已继续' : '目标已暂停', next)
    },
    /** 给 index.js 的续跑判断用：该不该再跑一轮。 */
    shouldContinue() {
      const g = cfg()
      if (!g.objective) return { go: false, why: '没设目标' }
      if (g.state !== 'active') return { go: false, why: `目标是「${g.state}」` }
      return { go: true, why: '' }
    },
    /** 续跑时插进提示词的那一句。 */
    promptLine() {
      const g = cfg()
      if (!g.objective || g.state !== 'active') return ''
      // 不写「第 N/40 轮」：没有 40 这回事了，写上去只会让人以为还会被卡。
      return `【目标】${g.objective}\n【进度】已经跑了 ${g.rounds} 轮。做到哪了、下一步做什么，做完明确说 done。`
    },
    bump() {
      return save({ rounds: cfg().rounds + 1 })
    },
    /**
     * 界面用：清掉目标（2026-12-09 m41470「界面上能建目标」—— 能建就得能删）。
     * 只清 objective 与状态，保留 revision 递增，避免手里旧 revision 的界面偷偷改回来。
     */
    clearGoal() {
      const g = cfg()
      if (!g.objective) return bad('现在没有目标')
      const next = save({ objective: '', state: 'idle', rounds: 0, note: '', blockedHits: 0, blockedReason: '', projectId: '' })
      append(dataRoot(), 'goal', { event: 'clear' })
      return ok('目标已清掉', next)
    },
    /** 界面用：把这本的目标拿过来（老记录没 projectId 时，开项目就认领给当前书）。 */
    adopt(projectId) {
      const g = cfg()
      if (!g.objective) return bad('现在没有目标')
      const pid = String(projectId || '')
      if (!pid) return bad('要给 projectId')
      if (String(g.projectId || '') === pid) return ok('目标已经归这本', g)
      return ok('目标已归到这本', save({ projectId: pid }))
    },
  },
})
