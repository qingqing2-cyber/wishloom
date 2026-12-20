/**
 * Agent 的「能不能动手」判定 —— 方案模式与审批共用的唯一一份判据。
 *
 * 为什么要有这个文件：
 *   改之前这套判定散在两处：方案模式在 `bundles/plan-mode.js` 里自己写了一个
 *   `isWrite()`（还带一长串「哪些声明成 read 其实在写盘」的例外），审批在主循环里
 *   写了一个三元表达式。两份判据迟早会漂 —— 加一个新工具，改了这边忘了那边，
 *   方案模式就漏拦。现在只有这一份，谁要用谁来读。
 *
 * 为什么按 kind 判而不是按名字前缀：
 *   真实工具表里 `patch_chapter` / `set_shot_ref` / `plant_thread` / `memory_save`
 *   都不是 write 开头，有的甚至声明成 read。按名字判一定漏，按声明的 kind 判才稳。
 */

/** 方案模式下必须放行的三个：进出方案模式的工具，以及只写一句进度的 set_progress。 */
export const PLAN_PASS = new Set(['dsh_plan_enter', 'dsh_plan_exit', 'set_progress'])

/**
 * 会跑任意命令的工具名（`shell` 是 `run_command` 的别名，A11）。
 * 它们 kind 都是 'write'，半自动档（auto）也要停下来问 —— 自动执行任意命令风险太高。
 */
export const SHELL_TOOLS = new Set(['shell', 'run_command'])

/**
 * 这个工具会不会改东西。
 *
 * 判据只有三条：
 *   ① kind 是 text / gen / write —— 改字段、跑生成、写文件、跑命令，都算动手；
 *   ② 声明成 read 但其实在写盘的少数几个（记忆文件）。
 * 其余（read）当只读。
 *
 * 2026-12-18（A11）：以前漏了 kind==='write'，导致 `shell`/`run_command`/`write_file`
 * 这些声明的写工具绕过路径沙箱与方案模式隐藏。
 */
export function isWriteTool(tool) {
  const name = String(tool?.name ?? '')
  if (!name) return false
  if (PLAN_PASS.has(name)) return false
  const kind = String(tool?.kind ?? '')
  if (kind === 'gen' || kind === 'text' || kind === 'write') return true
  return /^(memory_save|memory_update|memory_forget)$/.test(name)
}

/**
 * 审批档位。
 *
 *   never —— 全自动，一路做到底（人明确说「不用问我」时才用）
 *   auto  —— 只有花钱出片的（gen）才停
 *   step  —— 除只读外都停（默认，一镜一镜看）
 *
 * 'full' 是旧名字，等价于 never：状态文件里已经存着 full 的项目不能被当成
 * 「未知档位」降级成默认值 —— 那会让一个「全自动」的项目突然开始每步弹窗。
 */
export const APPROVAL_LEVELS = ['never', 'auto', 'step']

export function normalizeLevel(level) {
  const v = String(level ?? '').trim()
  if (v === 'full') return 'never'
  return APPROVAL_LEVELS.includes(v) ? v : 'step'
}

/** 这一步要不要停下来问人。 */
export function shouldAsk(level, tool) {
  const lv = normalizeLevel(level)
  if (lv === 'never') return false
  const kind = String(tool?.kind ?? '')
  const name = String(tool?.name ?? '')
  // 半自动：出片（花钱）和跑命令（shell/run_command，任意代码执行）都要停。
  if (lv === 'auto') return kind === 'gen' || SHELL_TOOLS.has(name)
  return kind !== 'read'
}

/** 发给模型的执行约束；与 shouldAsk 使用同一档位，避免界面全自动、模型仍逐章问。 */
export function approvalPromptLine(level) {
  const lv = normalizeLevel(level)
  const scope = '只在用户已明确交代的任务范围内执行；自动执行不扩大任务范围，也不改变共写档位或候选/落库设置。'
  const exceptions = '缺少不可推断的关键资料、遇到实际阻塞或需要改变用户已定方向时，具体说明卡点；软件额外审批和循环守卫照常处理。'
  if (lv === 'never') {
    return `【当前执行模式：全自动】\n${scope}\n已交代的任务应连续推进到完成，不要为同一任务反复问「要继续吗」「是否开始」「是否执行下一步」，也不要只给计划就结束。每章、每批完成后记进度并继续下一项；阶段汇报用 progress 或工具调用的 thought，不用等待用户回复的收尾问题。原有人设中「每一步让作者看一眼」「一章写完停下来」是逐步模式的规则，此档位下按本条执行。任务完成再汇报结果。\n${exceptions}`
  }
  if (lv === 'auto') {
    return `【当前执行模式：半自动】\n${scope}\n只读与文字修改连续执行，不要每章、每批重复询问；出图、出视频等生成动作交给软件审批，提交工具调用即可，不用先在回复里再问一遍。\n${exceptions}`
  }
  return `【当前执行模式：每步问我】\n${scope}\n只读可以连续进行；文字修改与生成动作提交工具调用，由软件显示待确认卡片，等用户点头后执行，不要在卡片之外重复问同一个动作。\n${exceptions}`
}

/** 给界面/日志用的一句话。 */
export function describeLevel(level) {
  const lv = normalizeLevel(level)
  if (lv === 'never') return '全自动：不再问，一路做到底'
  if (lv === 'auto') return '半自动：出片（花钱）和跑命令才停'
  return '逐步：除了只读，每步都停'
}

/**
 * 子任务内部待确认动作是否默认自动放行（2026-12-19，用户要求「子任务默认自动放行」）。
 * 设置键：config.agent.subagentAutoApprove；缺省（老配置没有这个键）按开处理。
 * 关掉（false）就回到老规矩：子任务遇到待确认动作停下来交回主对话，由人点头。
 * 注意：这只管子任务内部的动作；「派活」这个动作本身还受上面的审批档位管。
 */
export function subagentAutoApproveEnabled(cfg) {
  return cfg?.agent?.subagentAutoApprove !== false
}
