/**
 * ① dsh-base —— 能力骨架。
 *
 * 这个包本身几乎不干活，它的作用是「让其余 12 个包有一个统一的门」：
 *   · 在设置页占一行「能力总览」，把 15 项按分组列出来
 *   · 给 Agent 一个 `dsh_cap_list` 工具，问「现在有哪些能力、开没开」
 *   · 提供 `api.diagnose()`，被 inspector-profile 复用
 *
 * 为什么它必须存在，而不是让每个包自己往设置页塞行：
 *   设置页按 bundle 分组画表（方案 §9.1-1），没有 base 这层，15 个包就是
 *   15 张散表，用户看不出「哪些是一类、哪些没开」。
 *
 * 关于 dataRoot：工具的 ctx 里没有 dataRoot（execTool 只塞 projectId/mode/…），
 *   所以这里直接向 store 要。方向是 dsh-lite → store，store 不反向 import，
 *   不会成环。
 */
import { registerBundle } from '../registry.js'
import * as registry from '../registry.js'
import * as state from '../state.js'
import * as mapping from '../mapping.js'
import { probeAll } from '../probes.js'
import { dataRoot, loadConfig, resolveLlm } from '../../store.js'
import { firstKey } from '../../multi-key.js'
import { listAccountChannels } from '../../account-channels.js'
import { ok, bad } from '../util.js'

/**
 * 体检探针要的那一份「现在的环境」。
 *
 * 为什么现读而不是缓存：模型地址、密钥、渠道登录态都是用户随时会改的，
 * 缓存一份就等于「改完还得重启才准」——那正是我们要消灭的体验。
 *
 * 读不出来不算失败：任何一段读失败就留空，探针会把它标成「跳过」，
 * 比让整个体检崩掉好。
 */
function probeEnv() {
  const root = dataRoot()
  let llm = {}
  try {
    llm = resolveLlm(loadConfig(), '') || {}
  } catch {
    llm = {}
  }
  let channels = []
  try {
    channels = listAccountChannels().map((c) => ({
      id: c.id,
      name: c.label || c.id,
      hasKey: Number(c.accountCount || 0) > 0,
    }))
  } catch {
    channels = []
  }
  const base = String(llm.baseUrl || '').replace(/\/+$/, '')
  // 有 /v1 这类版本段就打 /models（最便宜的只读端点）；否则打根地址。
  const url = base ? (/\/(v\d+|openai|api)$/i.test(base) ? `${base}/models` : base) : ''
  return {
    // 多行/逗号/数组形态的 apiKey 归一成第一把，探针把它拼进 header 时不会带换行
    model: { url, key: firstKey({ apiKey: llm.apiKey }) },
    port: { port: Number(process.env.MANJU_PROBE_PORT) || 0 },
    channels,
    dir: root,
  }
}

/**
 * 清单的来源必须是**注册表**，不是状态文件。
 *
 * 这里踩过一次：最初直接读 `state.readState()` 的 `bundles`，结果全新安装（用户
 * 还没动过任何开关）时状态文件里一条记录都没有，`dsh_cap_list` 会回
 * 「状态文件里一个能力都没有 —— 说明 bundles 没被加载」—— 一句完全错误的诊断，
 * 因为包明明全注册上了，只是「没被改过」。
 *
 * 状态文件只记「用户改了什么」，默认值在 bundle 自己的 `defaultEnabled` 里。
 * 谁要「现在到底开没开」，只能问注册表（`listBundles` 会把两者合并）。
 */
function snapshot(root) {
  return registry.listBundles(root).map((b) => ({
    id: b.id,
    name: b.name,
    group: b.group,
    enabled: b.enabled,
    removed: b.removed,
    tools: b.toolNames,
  }))
}

registerBundle({
  id: 'base',
  name: '能力总览',
  group: '基础能力',
  note: '其余能力的统一入口：看清单、启停、诊断',
  version: '1.0.0',
  removable: false, // 卸了它，设置页就没有分组头了
  defaultEnabled: true,
  rows: [
    {
      id: 'cap-list',
      kind: 'read',
      label: '能力清单',
      callable: 'dsh_cap_list',
      panel: 'capability-list',
      module: null,
    },
  ],
  tools: [
    {
      name: 'dsh_cap_list',
      kind: 'read',
      label: '列出所有能力',
      desc:
        '列出本软件内置的 15 项能力：id、名字、分组、开没开、给了哪些工具。' +
        '不确定「我现在能用什么」时先调它，别凭印象猜工具名。' +
        '想看某一项的细节就传 id。',
      params: { id: '可选。传了就返回这一项的详细状态与配置' },
      run: async (_ctx, a) => {
        const root = dataRoot()
        const id = String(a?.id ?? '').trim()
        if (id) {
          const row = registry.listBundles(root).find((x) => x.id === id)
          if (!row) return bad(`没有这个能力包：${id}。要清单就传空 id。`)
          const b = state.bundleState(state.readState(root), id)
          return ok(`能力 · ${row.name}`, {
            id,
            name: row.name,
            group: row.group,
            enabled: row.enabled,
            removed: row.removed,
            tools: row.toolNames,
            config: b.config,
            hint: '启停在 设置 → 插件 → 能力 里点开关',
          })
        }
        const rows = snapshot(root)
        if (!rows.length) {
          return bad('注册表里一个能力包都没有 —— 说明 bundles 没被加载，先看启动日志')
        }
        const live = rows.filter((r) => r.enabled && !r.removed)
        return ok(`${live.length}/${rows.length} 项开着`, {
          bundles: rows.map((r) => {
            const m = mapping.entry(r.id) || {}
            return { ...r, dshNames: m['dsh'] ?? [], level: m.level ?? '?', badge: mapping.badge(r.id) }
          }),
          gaps: mapping.gaps().map((x) => ({ id: x.id, name: x.name, gap: x.gap })),
          hint: '要某一项的细节就传 id，比如 dsh_cap_list({id:"session-search"})',
        })
      },
    },
    {
      name: 'dsh_cap_probe',
      kind: 'read',
      label: '体检探针（模型 / 端口 / 密钥 / 磁盘）',
      desc:
        '真的去查现在还能不能跑：模型地址通不通、密钥对不对、本地端口有没有人听、磁盘写不写得进去。' +
        '原来那个「体检」只是汇总步数和失败数，回答不了「现在还能不能跑」。' +
        '用户说「怎么又不动了」「是不是断网了」时先调它，别猜。' +
        '四项都过会说「四项全过」；没配置的项会标「跳过」，那不是故障。',
      params: {},
      run: async () => {
        const r = await probeAll(probeEnv())
        return ok(r.summary, {
          ok: r.ok,
          at: r.at,
          checks: r.checks.map((c) => ({ id: c.id, label: c.label, ok: c.ok, skipped: !!c.skipped, why: c.why })),
        })
      },
    },
  ],
  api: {
    /** 给 inspector-profile 用的总览数字，不算工具，不进模型上下文。 */
    diagnose() {
      const root = dataRoot()
      const rows = registry.listBundles(root)
      const ids = rows.map((b) => b.id)
      return {
        total: rows.length,
        on: rows.filter((b) => b.enabled && !b.removed).length,
        removed: rows.filter((b) => b.removed).length,
        // 和 DSH 的差距：设置页要能说清「还差哪几项」，不能只给一个数字。
        gaps: mapping.gaps().map((x) => ({ id: x.id, name: x.name, risk: x.risk, status: x.status })),
        unmapped: mapping.unmapped(ids),
        orphans: mapping.orphans(ids),
      }
    },
    /**
     * 设置页点「跑体检探针」时走这里。
     *
     * 只在人点的时候跑：四项探针最长要 8 秒（模型 4s + 端口 1.2s），
     * 挂在详情面板每次打开都跑，会让「点详情」变成一件不敢点的事。
     */
    async probe() {
      const r = await probeAll(probeEnv())
      return ok(r.summary, r)
    },
  },
})
