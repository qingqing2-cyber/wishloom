/**
 * ⑬ approval —— 多拦一道，但不重复弹。
 *
 * 现状（core/agent/index.js:428-429）：
 *   full  → 不问
 *   auto  → 只有 kind==='gen' 才问
 *   ask   → 除 read 外都问
 * 这个三档是「按工具种类」的粗筛。真正需要人点头的往往是**具体某个工具
 * 在某类参数下**：比如 run_command 里带 `rm -rf`、write_file 覆盖已存在的
 * 章节、delete_file 删项目目录。粗筛拦不住这些，因为 run_command 在 auto
 * 档根本不会问。
 *
 * 所以这里只做「补拦」：
 *   1. 不接管三档判断，只在 mustAsk 之外追加；
 *   2. 已经要问的不再问一次（否则用户点两次同样的确认）；
 *   3. 参数里命中危险片段才问 —— 同一个工具平时随便跑，带 rm 时才停。
 *
 * 拦不拦得住：preTool 返回 {block:true} 是硬拦（hooks.js 里 v.block 直接中断），
 * 返回 {ask:true, reason} 是交给上层弹确认。这里默认都用 ask，只有在
 * 「配置里明确 deny」时才 block —— 硬拦必须是人自己写下的规则，不能是猜的。
 */
import { registerBundle } from '../registry.js'
import { bundleConfig } from '../registry.js'
import { dataRoot, loadConfig } from '../../store.js'
import { patchBundle } from '../state.js'
import { ok, bad } from '../util.js'
import { describeLevel, subagentAutoApproveEnabled } from '../../agent/policy.js'

/** 默认的危险片段：只在参数文本里出现才触发，不做工具级全拦。 */
const RISKY = [
  { re: /\brm\s+-rf?\b/i, why: '要递归删除文件' },
  { re: /\bdel\s+\/[sfq]\b/i, why: '要强制删除文件' },
  { re: /\bformat\s+[a-z]:/i, why: '要格式化磁盘' },
  { re: /Remove-Item\s+.*-Recurse/i, why: '要递归删除（PowerShell）' },
  { re: /\bmkfs\b/i, why: '要重建文件系统' },
  { re: /\bgit\s+push\s+.*--force/i, why: '要强推，会覆盖远端历史' },
  { re: /\bnpm\s+publish\b/i, why: '要发布到 npm' },
  { re: /\bshutdown\b|\breboot\b/i, why: '要关机/重启' },
  { re: /:\(\)\s*\{.*\}\s*;\s*:/, why: '看起来是 fork 炸弹' },
]

function config() {
  const c = bundleConfig(dataRoot(), 'approval')
  return {
    enabled: c?.enabled !== false,
    risky: c?.risky !== false, // 默认开：危险片段拦截
    // 审批档位。'inherit' = 跟项目自己的档位（step/auto/never），这是默认；
    // 设成具体档位就全局覆盖 —— 用户说「这个项目一路做完别问我」时用得上，
    // 但他改的是「这台机器现在怎么问」，所以存全局、不存项目。
    level: String(c?.level ?? 'inherit'),
    extra: Array.isArray(c?.extra) ? c.extra.map(String) : [], // 额外要问的工具名
    deny: Array.isArray(c?.deny) ? c.deny.map(String) : [], // 硬拦（人写的）
  }
}

/** 把参数拍平成一段可搜文本。只看值，不看键名（键名是我们自己的，没危险）。 */
function flatten(v, depth = 0) {
  if (depth > 4 || v == null) return ''
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  if (Array.isArray(v)) return v.map((x) => flatten(x, depth + 1)).join(' ')
  if (typeof v === 'object') return Object.values(v).map((x) => flatten(x, depth + 1)).join(' ')
  return ''
}

registerBundle({
  id: 'approval',
  name: '审批补强',
  group: 'Agent 核心',
  note: '在原有三档之外，按参数内容补拦危险操作',
  version: '1.0.0',
  defaultEnabled: true,
  rows: [
    {
      id: 'approval',
      kind: 'ui',
      label: '审批规则',
      callable: null,
      panel: 'capability-detail',
      action: null,
    },
  ],
  tools: [],
  hooks: {
    /**
     * preTool(tool, args, ctx) —— 同步。
     * 返回 undefined 表示不管；返回对象按 hooks.js 的约定处理。
     */
    preTool(tool, args, ctx) {
      const c = config()
      if (!c.enabled) return undefined
      const name = String(tool?.name ?? '')
      if (!name) return undefined

      // 人明确写了硬拦：这个工具不许跑
      if (c.deny.includes(name)) {
        return { block: true, reason: `「${name}」被审批规则硬拦了（设置 → 插件 → 审批补强 → deny）` }
      }

      // 显式要求子任务自动批准，是一次授权升级；模型只靠自己输出 autoApprove:true
      // 不能绕过审批 —— 必须在启动该子任务前让人确认一次。
      // 2026-12-19：设置 agent.subagentAutoApprove 默认开（用户要求「子任务默认自动放行」）。
      // 设置开着时不再为这一步追加确认（默认行为已由用户本人打开）；设置关着时仍然要问。
      if (name === 'dsh_subagent_spawn' && args?.autoApprove === true) {
        let autoOn = true
        try { autoOn = subagentAutoApproveEnabled(loadConfig()) } catch { /* 读不到按默认开 */ }
        if (!autoOn) {
          return {
            ask: true,
            reason: '这次派活要求子任务自动批准后续写入/生成，需要你明确确认',
            review: '批准后，子任务遇到的后续待确认动作会自动放行；请确认任务范围和目标项目。',
          }
        }
      }

      // 人指定了「这个工具每次都要问」——但已经在问的不要重复
      if (c.extra.includes(name)) {
        const already = ctx?.mustAsk === true
        if (!already) return { ask: true, reason: `「${name}」被设为每次确认` }
        return undefined
      }

      if (!c.risky) return undefined

      const text = flatten(args)
      for (const r of RISKY) {
        if (!r.re.test(text)) continue
        // 已经是 gen / ask 档会问的，别再叠一层
        if (ctx?.mustAsk === true) return undefined
        return {
          ask: true,
          reason: `参数里有危险操作：${r.why}`,
          review: `工具 ${name} 的参数命中「${r.why}」，建议人工看一眼再放行`,
        }
      }
      return undefined
    },
  },
  // 界面传参的声明（2026-12-08 审计：cap:call 要有参数校验）。
  // setLevel 只声明类型、不声明 enum：这个方法的设计是「不传或乱传都往后循环一格」
  // （测试 P3-7 钉住的正是这个），在入口用 enum 拦死会把既有行为改坏。
  paramSchema: {
    setLevel: { type: 'string' },
    setEnabled: { type: 'boolean' },
    setRisky: { type: 'boolean' },
    setLists: { type: 'object' },
  },
  api: {
    /** 设置页详情面板：显示当前规则和最近一次触发。 */
    detail() {
      const c = config()
      return {
        ok: true,
        enabled: c.enabled,
        risky: c.risky,
        level: c.level,
        levelText: c.level === 'inherit' ? '跟项目（默认）' : describeLevel(c.level),
        levels: ['inherit', 'step', 'auto', 'never'],
        extra: c.extra,
        deny: c.deny,
        rules: RISKY.map((r) => ({ pattern: String(r.re), why: r.why })),
      }
    },
    /** 主循环每轮读一次：不是 'inherit' 就覆盖项目档位。 */
    level() {
      return config().level
    },
    /**
     * 切档位。四档循环：inherit → step → auto → never → inherit。
     *
     * 为什么默认是 inherit 而不是 step：档位本来存在项目里（st.mode），
     * 这里再存一份就必须有个「我不作主」的状态，否则用户改过一个项目，
     * 其余项目会被悄悄一起改掉。
     */
    setLevel(next) {
      // 顺序必须和设置页那个按钮一致（inherit → step → auto → never），
      // 否则「点一下」在界面和 API 上会走到不同的下一档。
      const order = ['inherit', 'step', 'auto', 'never']
      const want = String(next ?? '').trim()
      const cur = config().level
      const val = order.includes(want) ? want : order[(order.indexOf(cur) + 1) % order.length]
      patchBundle(dataRoot(), 'approval', { config: { ...bundleConfig(dataRoot(), 'approval'), level: val } })
      return ok(val === 'inherit' ? '审批档位：跟项目（默认）' : `审批档位：${describeLevel(val)}`, { level: val })
    },
    /** 工具：让 Agent 自己问「现在什么规则」。 */
    status() {
      const c = config()
      return ok(
        c.enabled ? `审批补强开着：${RISKY.length} 条危险片段规则` + (c.extra.length ? `，${c.extra.length} 个工具每次问` : '') : '审批补强关着',
        c,
      )
    },
    /**
     * 设置页那两个开关。
     *
     * 为什么只能走 patchBundle 而不是 setBundleConfig：后者是全量替换，
     * 界面只认识 enabled / risky 两个字段，一保存就会把用户手写的 extra / deny
     * 清空 —— 那是他自己写下的规则，被一次「点开关」抹掉是最难受的。
     */
    setEnabled(v) {
      const next = patchBundle(dataRoot(), 'approval', { config: { ...bundleConfig(dataRoot(), 'approval'), enabled: !!v } })
      return ok(v ? '审批补强已开：危险片段会先问一句' : '审批补强已关：只按原来的三档走', { enabled: !!v, state: next })
    },
    setRisky(v) {
      const next = patchBundle(dataRoot(), 'approval', { config: { ...bundleConfig(dataRoot(), 'approval'), risky: !!v } })
      return ok(v ? '危险片段拦截已开' : '危险片段拦截已关：只按 extra / deny 走', { risky: !!v, state: next })
    },
    /** 改「每次都要问」和「硬拦」两个名单。整表替换，界面传什么就是什么。 */
    setLists({ extra, deny } = {}) {
      const cur = bundleConfig(dataRoot(), 'approval')
      const clean = (a) => (Array.isArray(a) ? a.map((s) => String(s).trim()).filter(Boolean) : undefined)
      const patch = { ...cur }
      const ex = clean(extra)
      const dn = clean(deny)
      if (ex) patch.extra = ex
      if (dn) patch.deny = dn
      if (!ex && !dn) return bad('没有要改的名单')
      patchBundle(dataRoot(), 'approval', { config: patch })
      return ok(`名单已存：${patch.extra?.length ?? 0} 个每次问，${patch.deny?.length ?? 0} 个硬拦`)
    },
  },
})
