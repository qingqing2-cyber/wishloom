/**
 * 剪辑师 Agent —— 主循环。
 *
 * 跟原来的漫剧 Agent 是**两个独立的人**：
 *   · 状态各存各的（project.editor vs project.agent），切回来历史还在
 *   · 工具表各用各的（剪辑师碰不到拆镜/出图）
 *   · 人设各写各的（prompts/editor-agent.md）
 *   · 同一时刻只有一个在跑（两个循环同时写 project.json 会互相盖掉）
 *
 * 一轮对话还是那个形状：
 *   人说话 → 模型挑一个工具 → 要不要问人？→ 执行 → 结果喂回去 → 接着挑
 *
 * 但跟主 Agent 有一处**刻意的不同**：剪辑师的核心产物是「决定书」，
 * 它先写决定书（write_edl，可以反复改，不花钱），人看过之后再真剪。
 * 所以 plan 这一档也要停 —— 决定书错了，剪出来的片子就是错到底。
 */

import { readProject, writeProject, loadConfig, resolveLlm, dataRoot, projectPath } from '../store.js'
import path from 'node:path'
import { storeAgentImages } from '../agent-images.js'
import { chat } from '../llm.js'
import { overlay } from '../prompt-loader.js'
import { promptFileForRunner } from '../agent-presets.js'
import { extractJson } from '../prompt.js'
import { editorTool, editorCatalog, editorToolList, EDITOR_TOOLS } from './tools.js'
import { getSharedTimelineService } from '../timeline/service.js'
import { protocolBlock, hasProtocol } from '../agent/protocol.js'
import * as toolOutput from '../tool-output.js'
import { editRouteOf } from '../edit-route.js'
import { episodePaths } from '../hyperframes/paths.js'
import fs from 'node:fs/promises'

// 剪辑师也放开步数上限（用户 m16760「一起放开」）。
// 默认不限；MANJU_EDITOR_MAX_STEPS 填正数才设上限，填 0 / 负数 / 不填都是不限。
// 真正刹车仍是下面的 STUCK_NO_PROGRESS / STUCK_REPEAT 两个计数器。
const ENV_STEPS = Number(process.env.MANJU_EDITOR_MAX_STEPS)
const MAX_STEPS = Number.isFinite(ENV_STEPS) && ENV_STEPS > 0 ? Math.max(8, ENV_STEPS) : Infinity
const STUCK_NO_PROGRESS = 8
const STUCK_REPEAT = 3
const HISTORY_KEEP = 60

const EMPTY = { history: [], pending: null, mode: 'step', turns: 0, providerId: '', chapterId: '' }

// ------------------------------------------------------------------ 状态

export async function readEditorState(projectId) {
  const p = await readProject(projectId)
  return { ...EMPTY, ...(p.editor ?? {}) }
}

async function saveEditorState(projectId, state) {
  const p = await readProject(projectId)
  p.editor = {
    ...state,
    history: (state.history ?? []).slice(-HISTORY_KEEP),
    updatedAt: Date.now(),
  }
  await writeProject(p)
  return p.editor
}

/** 面板打开时读一次。 */
export async function editorState(projectId) {
  const st = await readEditorState(projectId)
  const p = await readProject(projectId)
  const editRoute = editRouteOf(p, st.chapterId || p.chapters?.[0])
  return {
    mode: st.mode,
    providerId: st.providerId || '',
    chapterId: st.chapterId || '',
    turns: st.turns ?? 0,
    pending: st.pending ?? null,
    history: (st.history ?? []).map((m) => ({
      role: m.role,
      text: m.text ?? '',
      images: Array.isArray(m.images) ? m.images.map((image) => ({ name: image.name, mimeType: image.mimeType, path: path.resolve(projectPath(projectId), image.path || ''), sizeBytes: image.sizeBytes })) : [],
      at: m.at,
      tool: m.tool ?? '',
      kind: m.kind ?? '',
      ok: m.ok,
      media: m.media ?? null,
      thought: m.thought ?? '',
      args: m.args ?? null,
      key: m.key ?? '',
    })),
    editRoute,
    tools: editorToolList(editRoute),
  }
}

export async function editorReset(projectId) {
  const p = await readProject(projectId)
  p.editor = { ...EMPTY }
  await writeProject(p)
  return p.editor
}

export async function editorSetMode(projectId, mode) {
  const st = await readEditorState(projectId)
  st.mode = ['step', 'auto', 'full'].includes(mode) ? mode : 'step'
  await saveEditorState(projectId, st)
  return st.mode
}

/** 钉住当前在剪哪一章 —— 后面所有工具不传 chapter 时都落在这。 */
export async function editorSetChapter(projectId, chapterId) {
  const st = await readEditorState(projectId)
  st.chapterId = String(chapterId || '')
  await saveEditorState(projectId, st)
  return st.chapterId
}

// ------------------------------------------------------------------ 人说话

export async function editorSend(projectId, userText, { providerId, onEvent, signal, images = [] } = {}) {
  const st = await readEditorState(projectId)
  const text = String(userText ?? '').trim()
  const attachments = await storeAgentImages(projectId, images, 'editor')
  if (text || attachments.length) st.history.push({ role: 'user', text, images: attachments, at: Date.now() })
  if (providerId) st.providerId = providerId
  st.pending = null
  st.turns = (st.turns ?? 0) + 1
  await saveEditorState(projectId, st)
  return runLoop(projectId, { providerId, onEvent, signal })
}

export async function editorApprove(projectId, { providerId, onEvent, signal } = {}) {
  const st = await readEditorState(projectId)
  const pend = st.pending
  if (!pend) return runLoop(projectId, { providerId, onEvent, signal })
  st.pending = null
  await saveEditorState(projectId, st)

  const res = await execTool(projectId, pend.tool, pend.args, { providerId, onEvent, signal })
  const st2 = await readEditorState(projectId)
  st2.history.push({
    role: 'tool',
    tool: pend.tool,
    kind: pend.kind,
    text: res.summary,
    feed: res.feed || res.summary,
    ok: res.ok,
    media: res.media ?? null,
    at: Date.now(),
    thought: pend.thought ?? '',
    key: argsKey(pend.tool, pend.args),
    args: clipArgs(pend.args),
  })
  await saveEditorState(projectId, st2)
  onEvent?.({ type: 'tool-done', tool: pend.tool, ok: res.ok, summary: res.summary, media: res.media ?? null })
  return runLoop(projectId, { providerId, onEvent, signal })
}

export async function editorSkip(projectId, { providerId, onEvent, signal, note = '用户跳过了这个动作' } = {}) {
  const st = await readEditorState(projectId)
  if (!st.pending) return runLoop(projectId, { providerId, onEvent, signal })
  st.history.push({
    role: 'tool',
    tool: st.pending.tool,
    kind: st.pending.kind,
    text: `（用户跳过了，没有执行）${note}`,
    ok: false,
    at: Date.now(),
  })
  st.pending = null
  await saveEditorState(projectId, st)
  return runLoop(projectId, { providerId, onEvent, signal })
}

/** 这一步要不要停下来问用户（2026-12-25：抽成纯函数，单测直接盯它）。 */
export function editorMustAsk(mode, tool) {
  // full：全自动，什么都不问
  if (mode === 'full') return false
  // read 看一眼 / edit 可逆编辑（进撤销栈，界面能一键回退）：直接执行，不打断
  if (tool?.kind === 'read' || tool?.kind === 'edit') return false
  // auto / step：plan（决定书/铺轨）与 gen（真剪/导出）都要问
  if (mode === 'auto') return tool?.kind === 'gen' || tool?.kind === 'plan'
  return true
}

// ------------------------------------------------------------------ 循环

async function runLoop(projectId, { providerId, onEvent, signal }) {
  let noOk = 0
  let lastKey = ''
  let sameKey = 0

  for (let i = 0; i < MAX_STEPS; i++) {
    const st = await readEditorState(projectId)
    const mode = st.mode || 'step'
    onEvent?.({ type: 'thinking', step: i + 1 })

    let raw = ''
    try {
      raw = await askModel(projectId, st, providerId, signal)
    } catch (e) {
      const msg = String(e?.message || e)
      const st2 = await readEditorState(projectId)
      st2.history.push({ role: 'tool', text: `（我这一轮没跑起来：${msg}）`, ok: false, at: Date.now() })
      await saveEditorState(projectId, st2)
      onEvent?.({ type: 'error', message: msg })
      return { action: 'error', message: msg }
    }

    const act = parseAction(raw)
    if (!act) {
      const st2 = await readEditorState(projectId)
      st2.history.push({ role: 'assistant', text: clipText(raw, 1200), at: Date.now() })
      await saveEditorState(projectId, st2)
      onEvent?.({ type: 'reply', text: clipText(raw, 1200) })
      return { action: 'reply', text: clipText(raw, 1200) }
    }

    if (!act.tool) {
      const st2 = await readEditorState(projectId)
      st2.history.push({ role: 'assistant', text: act.reply || '', thought: act.thought ?? '', at: Date.now() })
      await saveEditorState(projectId, st2)
      onEvent?.({ type: 'reply', text: act.reply || '', thought: act.thought || '' })
      return { action: act.done ? 'done' : 'reply', text: act.reply || '' }
    }

    const routeProject = await readProject(projectId)
    const editRoute = editRouteOf(routeProject, st.chapterId || routeProject.chapters?.[0])
    const tool = editorTool(act.tool, editRoute)
    if (!tool) {
      const st2 = await readEditorState(projectId)
      st2.history.push({
        role: 'tool',
        tool: act.tool,
        text: `（当前剪辑路线不能使用：${act.tool}。可用工具：${editorToolList(editRoute).map((t) => t.name).join('、')}）`,
        ok: false,
        at: Date.now(),
      })
      await saveEditorState(projectId, st2)
      continue
    }

    // 循环守卫：同一个调用做到第三次就拽回人面前
    if (tool.kind !== 'read') {
      const k = argsKey(tool.name, act.args)
      const st0 = await readEditorState(projectId)
      const hits = (st0.history ?? []).filter((h) => h.role === 'tool' && h.key === k).length
      if (hits >= 2) {
        const msg =
          `「${tool.label}」这个动作（参数一模一样）已经做过 ${hits} 次了，先停下。` +
          `要么前几次没成、失败原因还没找到；要么这是重复劳动、其实已经做完了。` +
          `跟人说清卡在哪，或者换个做法。`
        const pending = {
          tool: tool.name,
          args: act.args ?? {},
          label: tool.label,
          kind: tool.kind,
          thought: act.thought ?? '',
          at: Date.now(),
          cost: costHint(tool.name, act.args),
          guard: msg,
        }
        const st2 = await readEditorState(projectId)
        st2.pending = pending
        st2.history.push({ role: 'assistant', text: msg, tool: tool.name, kind: tool.kind, thought: act.thought ?? '', at: Date.now() })
        await saveEditorState(projectId, st2)
        onEvent?.({ type: 'need-confirm', pending, guard: msg })
        return { action: 'need-confirm', pending }
      }
    }

    onEvent?.({ type: 'tool-pick', tool: tool.name, label: tool.label, kind: tool.kind, args: act.args, thought: act.thought })

    // 三档停法（2026-12-25 起抽成 editorMustAsk，新增可逆编辑档 kind='edit'：直接改、可撤销、不打断）。
    const mustAsk = editorMustAsk(mode, tool)

    if (mustAsk) {
      const pending = {
        tool: tool.name,
        args: act.args ?? {},
        label: tool.label,
        kind: tool.kind,
        thought: act.thought ?? '',
        at: Date.now(),
        cost: costHint(tool.name, act.args),
      }
      const st2 = await readEditorState(projectId)
      st2.pending = pending
      st2.history.push({
        role: 'assistant',
        text: act.thought || `我要${tool.label}`,
        thought: act.thought ?? '',
        tool: tool.name,
        kind: tool.kind,
        at: Date.now(),
      })
      await saveEditorState(projectId, st2)
      onEvent?.({ type: 'need-confirm', pending })
      return { action: 'need-confirm', pending }
    }

    const k = argsKey(tool.name, act.args)
    sameKey = k === lastKey ? sameKey + 1 : 1
    lastKey = k
    const res = await execTool(projectId, tool.name, act.args ?? {}, { providerId, onEvent, signal })
    noOk = res.ok ? 0 : noOk + 1

    const st2 = await readEditorState(projectId)
    st2.history.push({
      role: 'tool',
      tool: tool.name,
      kind: tool.kind,
      text: res.summary,
      feed: res.feed || res.summary,
      ok: res.ok,
      media: res.media ?? null,
      at: Date.now(),
      thought: act.thought ?? '',
      key: k,
      args: clipArgs(act.args),
    })
    await saveEditorState(projectId, st2)
    onEvent?.({ type: 'tool-done', tool: tool.name, ok: res.ok, summary: res.summary, media: res.media ?? null, thought: act.thought ?? '' })

    if (noOk >= STUCK_NO_PROGRESS) {
      const msg = `连着 ${noOk} 步都没成过，先停下。最后一次是「${tool.label}」：${clipText(res.summary, 200)}`
      onEvent?.({ type: 'reply', text: msg })
      return { action: 'reply', text: msg }
    }
    if (sameKey >= STUCK_REPEAT) {
      const msg = `「${tool.label}」同样的参数连着做了 ${sameKey} 次，停一下 —— 这条路走不通，换个办法或者跟我说一声。`
      onEvent?.({ type: 'reply', text: msg })
      return { action: 'reply', text: msg }
    }
    if (!res.ok) continue
  }

  // 不限步数时这一支到不了（for 没有终点），但话术不能写出 "Infinity 步"。
  const stepWord = Number.isFinite(MAX_STEPS) ? `${MAX_STEPS} 步` : '一整段（不限步数）'
  onEvent?.({ type: 'reply', text: `我一口气跑了 ${stepWord} 还没停，先歇一下。` })
  return { action: 'reply', text: '步数到上限，先停下等你看一眼。' }
}

// ------------------------------------------------------------------ 执行

function argsKey(name, args) {
  try {
    return `${name}|${JSON.stringify(args ?? {})}`
  } catch {
    return `${name}|?`
  }
}

function clipArgs(args) {
  const out = {}
  for (const [k, v] of Object.entries(args ?? {})) {
    out[k] = typeof v === 'string' ? clipText(v, 300) : v
  }
  return out
}

async function execTool(projectId, name, args, { providerId, onEvent, signal } = {}) {
  const current = await readProject(projectId)
  const state = await readEditorState(projectId)
  const tool = editorTool(name, editRouteOf(current, state.chapterId || current.chapters?.[0]))
  if (!name) {
    return { ok: false, summary: '这一步没写工具名。要么填 tool，要么用 {"reply":"…"} 直接说话。' }
  }
  if (!tool) {
    return { ok: false, summary: `没有这个工具：${name}。工具名必须逐字一致。` }
  }
  const ctx = {
    projectId,
    providerId: providerId || undefined,
    signal,
    onProgress: (e) => onEvent?.({ type: 'progress', tool: name, ...(e || {}) }),
  }
  try {
    const r = await tool.run(ctx, { ...args, chapter: args?.chapter || state.chapterId || undefined })
    const detail =
      r && typeof r === 'object'
        ? Object.fromEntries(Object.entries(r).filter(([k]) => !['ok', 'summary', 'media'].includes(k)))
        : null
    // 明细不硬截：跟主 Agent 一致，大的完整存盘，feed 里留预览 + id。
    const { feed } = toolOutput.feedOf(
      projectId,
      name,
      r?.summary || '（没给结果）',
      detail,
    )
    return { ok: r?.ok !== false, summary: r?.summary || '（没给结果）', feed, media: mediaOf(name, r, args), raw: r }
  } catch (e) {
    return { ok: false, summary: `${tool.label} 失败：${String(e?.message || e).slice(0, 400)}` }
  }
}

function mediaOf(name, r, args) {
  const f = r?.file || r?.result?.file || r?.output || ''
  if (!f) return null
  const isVid = /\.mp4$/i.test(f)
  return { path: f, kind: isVid ? 'video' : 'image', shotId: args?.shotId || '' }
}

/** 这一步要花多久 —— 说给人听的，不是精确值。 */
function costHint(name, args = {}) {
  if (name === 'render_film') return '整章渲染，几分钟到十几分钟（看总时长）'
  if (name === 'auto_trim_by_voice') return '逐镜跑一次静音检测，5 镜几秒、30 镜半分钟'
  if (name === 'score_plan') return '纯计算，瞬间'
  if (name === 'adopt_plan') return '纯计算，瞬间'
  if (name === 'preview_film') return '在内存里排一遍草稿，几秒'
  if (name === 'read_draft') return '读一份草稿文件，几秒'
  if (name === 'relink_draft') return '扫一遍项目找素材，几秒'
  if (name === 'review_film') return '抽几张帧送一次视觉模型，十几秒'
  if (name === 'media_beats') return '扫一条音轨，几秒'
  return '很快'
}

// ------------------------------------------------------------------ 提示词

async function askModel(projectId, st, providerId, signal) {
  const p = await readProject(projectId)
  const cfg = loadConfig()
  const pid = providerId || st.providerId || ''
  const llm = resolveLlm(cfg, pid)

  const chs = p.chapters ?? []
  const curCh = (chs.find((c) => c.id === st.chapterId) || chs[0]) ?? null
  const editRoute = editRouteOf(p, curCh)
  const routePaths = curCh ? episodePaths(projectPath(projectId), curCh) : null
  // 两条路分开数：p.films 是老成片（砍掉 ffmpeg 直出后不再有新记录），
  // p.jianyingDrafts 才是现在唯一在用的产出。别把草稿当「成片」报给 Agent，
  // 也别因为 p.films 空了就告诉它「这一章一条都没出过」——它会以为要重新出视频。
  const films = (p.films ?? []).filter((f) => f.chapterId === curCh?.id && f.file)
  const drafts = (p.jianyingDrafts ?? []).filter((d) => d.chapterId === curCh?.id)
  const lastFilm = films.at(-1) ?? null
  const lastDraft = drafts.at(-1) ?? null
  const lastRev = (p.reviews ?? []).filter((r) => r.chapterId === curCh?.id).at(-1) ?? null

  // 剪辑工作台时间线的现状（2026-12-25）：让剪辑师知道用户有没有在「剪辑台」里铺过轨、现在多少片段。
  let tlLine = '时间线（剪辑工作台）：还没铺轨（用户可在中栏「剪辑台」一键生成，或你调 timeline_seed 按分镜铺轨）'
  try {
    const tl = await getSharedTimelineService({ readProject: (id) => readProject(id), projectDir: (id) => projectPath(id) }).load(projectId, curCh?.id || '')
    if (tl?.exists && tl.doc) {
      let clipCount = 0
      for (const t of tl.doc.tracks || []) clipCount += (t.clips || []).length
      tlLine = `时间线（剪辑工作台）：已有 ${(tl.doc.tracks || []).length} 条轨、${clipCount} 个片段（版本 ${tl.revision}；要改它先 timeline_read 拿真实 clipId，再用 timeline_* 工具直接改）`
    }
  } catch { /* 读不到时间线不影响对话 */ }

  const projectCtx = [
    '当前剪辑路线：' + (editRoute === 'hyperframes' ? 'HyperFrames' : editRoute === 'timeline' ? '内嵌剪辑台（TimelineDoc）' : '剪映草稿') + ' · 本章路线保存在项目文件中',
    routePaths ? '剪辑单：' + routePaths.cutList + '\nHyperFrames 工程：' + routePaths.projectDir + '\nHyperFrames 渲染目录：' + routePaths.outputDir : '',
    `项目《${p.title}》｜画幅 ${p.aspectRatio}｜风格 ${p.style}`,
    curCh ? `正在剪：${curCh.id}「${curCh.name}」` : '（还没有章节）',
    `这一章出过 ${films.length} 条成片${lastFilm ? `，最近一条 ${lastFilm.file}（${Number(lastFilm.seconds || 0).toFixed(1)}s）` : ''}`,
    `导出过 ${drafts.length} 份剪映草稿${lastDraft ? `，最近一份「${lastDraft.name || ''}」（${Number(lastDraft.seconds || 0).toFixed(1)}s，${Number(lastDraft.shots) || 0} 镜）` : ''}` +
      (editRoute === 'timeline'
        ? '（当前是内嵌剪辑台路线：要交剪映草稿用 timeline_export_draft，不要用 render_film/write_edl）'
        : '—— 现在只走这条路：导草稿 → 在剪映里改 → 在剪映里导出'),
    lastRev ? `最近审片：${{ pass: '通过', fix: '要修', unknown: '没判成' }[lastRev.verdict] || lastRev.verdict}${lastRev.fixShots?.length ? `｜建议重出 ${lastRev.fixShots.join('、')}` : ''}` : '还没审过片',
    `决定书：${p.edl?.[curCh?.id] ? '已写过（可以改）' : '还没写（不写就是全留硬切）'}`,
    tlLine,
  ].join('\n')

  // 历史压缩：最近 10 条给全文，更早的只留「谁、做了什么」
  const hist = st.history ?? []
  const RECENT = 10
  const historyText = hist
    .map((m, i) => {
      const near = i >= hist.length - RECENT
      if (m.role === 'user') return `【人】${near ? m.text : clipText(m.text, 120)}${m.images?.length ? `\n【附带图片 ${m.images.length} 张】` : ''}`
      if (m.role === 'assistant') {
        return m.tool
          ? `【你】${near ? m.text || '' : clipText(m.text, 120)}（接着要做：${m.tool}）`
          : `【你】${near ? m.text : clipText(m.text, 200)}`
      }
      const body = m.feed || m.text
      return `【工具结果：${m.tool || '系统'}】${m.ok === false ? '❌ ' : ''}${near ? body : clipText(body, 140)}`
    })
    .join('\n')

  // 把最近的用户附图随上下文一起交给剪辑师；总计最多 6 张 / 18 MB。
  const requestImages = []
  let imageBytes = 0
  for (let i = hist.length - 1; i >= 0 && requestImages.length < 6; i -= 1) {
    const message = hist[i]
    if (message?.role !== 'user' || !Array.isArray(message.images)) continue
    for (const image of message.images) {
      const size = Math.max(0, Number(image?.sizeBytes) || 0)
      if (!image?.path || !size || requestImages.length >= 6 || imageBytes + size > 18 * 1024 * 1024) continue
      requestImages.push(image)
      imageBytes += size
    }
  }

  // 人设文件同样跟着「当前选中的预设」走（预设的 runner=editor 才用它的那份）。
  let promptFile = 'editor-agent'
  try {
    promptFile = promptFileForRunner(dataRoot(), 'editor')
  } catch {
    /* 兜底 */
  }
  const spec = overlay(
    promptFile,
    {
      system: `你是这一部漫剧的剪辑师。${SYSTEM_SHORT}\n\n【工具表】\n${editorCatalog(editRoute)}`,
      user: `${projectCtx}\n\n【到目前为止】\n${historyText || '（刚开始）'}\n\n现在决定下一步。`,
    },
    {
      toolCatalog: editorCatalog(editRoute),
      projectCtxText: projectCtx,
      historyText: historyText || '（刚开始）',
      systemShort: SYSTEM_SHORT,
    },
  )

  // 剪辑师那套解析器只认 tool / reply / done（不认 options 与 progress），
  // 所以这里注入的是三形状版本 —— 协议必须跟解析器一致，否则模型按人设回话、代码当没看见。
  // 协议只认 system 段：user 段里可能出现提示词模板自带的压缩版协议，那不是人设写的。
  if (!hasProtocol(spec.system)) {
    spec.system = `${spec.system || ''}\n\n${protocolBlock('editor')}`
  }

  const allEditorCatalog = editorCatalog()
  if (editRoute === 'hyperframes' && !routePaths) throw new Error('请先选择要剪辑的章节')
  const routeSystem = editRoute === 'hyperframes'
    ? '\n\n【本轮强制剪辑路线：HyperFrames】\n本剧集使用 HyperFrames。只调用 generate_hyperframes / render_hyperframes 及共用 EDL、审片、项目读取工具；禁止调用剪映专用 render_film / preview_film / read_draft / relink_draft。工程目录：' + routePaths.projectDir + '；成片目录：' + routePaths.outputDir + '。这里直接渲染 MP4；不得创建、导出或要求打开剪映草稿。缺失素材、Chrome、npx 或 check 错误时，将第一条错误原样回报。\n\n【HyperFrames 技能】\n' + await fs.readFile(new URL('../../skills/hyperframes/SKILL.md', import.meta.url), 'utf8')
    : editRoute === 'timeline'
      ? '\n\n【本轮强制剪辑路线：内嵌剪辑台（TimelineDoc）】\n本剧集使用许愿台自带的剪辑工作台，不是剪映、不是 HyperFrames。唯一真相是项目里的 edit/<章节>.timeline.json；用户在「剪辑台」界面看到的就是这一份数据，你改的每一步都会出现在他的界面里、也进同一个撤销栈。只调用 timeline_read / timeline_seed / timeline_clip_* / timeline_subtitle_* / timeline_track_* / timeline_clip_style / timeline_transition / timeline_export_draft。禁止调用 render_film / preview_film / read_draft / relink_draft / list_drafts / delete_draft，也禁止 generate_hyperframes / render_hyperframes。改画面（缩放/位置/旋转/翻转/对齐/混合/蒙版/动效/滤镜/调色）用 timeline_clip_style；转场用 timeline_transition；字幕样式也用 timeline_clip_style 的 text* 参数；要交剪映草稿用 timeline_export_draft（gen 档，会请用户确认）。不要要求用户打开剪映或 HyperFrames，也不要在没读时间线前编 clipId。'
      : '\n\n【本轮强制剪辑路线：jianying】\n剪映草稿仍走现有剪映草稿流程；只调用 render_film / preview_film / read_draft / relink_draft 等剪映工具，不调用 HyperFrames 工具，也不直接渲染 HyperFrames MP4。'
  // 剪辑工作台 · 时间线工具规则（2026-12-25）：硬追加在 system 末尾 ——
  // prompts/editor-agent.md 是整段覆盖的，只改 SYSTEM_SHORT 会被外置人设盖掉，追加段不会被盖。
  const timelineRule = [
    '',
    '【剪辑工作台 · 时间线工具（一直可用）】',
    '用户在看的中栏「剪辑台」里有一条多轨时间线（V1 主视频 / V2 叠加 / T1 字幕 / A1 配音 / A2 音乐，存在项目 edit/<章节>.timeline.json）。用户说「剪掉第 X 秒 / 把第 X 段压短 / 加一句字幕 / 挪一下 / 删掉这段 / 分一下 / 调倍速」这类具体剪辑动作时：',
    '1) 先调 timeline_read 看当前时间线，拿真实的 clipId、起点、时长；不要凭空编 clipId。',
    '2) 用 timeline_clip_trim / timeline_clip_split / timeline_clip_remove / timeline_clip_move / timeline_clip_add / timeline_subtitle_add / timeline_subtitle_set / timeline_clip_speed / timeline_clip_volume 等工具直接改（参数一律用**秒**）。这些是 edit 档可逆编辑：直接执行、会记进撤销栈、用户在剪辑台的日志里能一键回退，不需要停下来等确认。',
    '3) 改完再调一次 timeline_read 核对结果，再回话。',
    '4) 「从零按分镜剪一版 / 整章重来」才用 timeline_seed（会覆盖现有时间线，plan 档会停下来等用户点头）；' +
      (editRoute === 'timeline'
        ? '最终要交剪映草稿用 timeline_export_draft（gen 档，会确认）；本路线已禁用 render_film / write_edl，不要调用它们。'
        : 'write_edl / render_film 那套导剪映草稿的流程仍然保留，用于最终交草稿。'),
    '5) 不要改台词原文或重出素材——时间线上改字幕只改片段文字（timeline_subtitle_set），素材坏了在 reply 里点名让人决定。',
  ].join('\n')
  spec.system = String(spec.system || '').replace(allEditorCatalog, editorCatalog(editRoute)) + routeSystem + timelineRule
  const r = await chat({
    messages: [
      { role: 'system', content: spec.system },
      { role: 'user', content: spec.user, images: requestImages },
    ],
    llm,
    jsonMode: true,
    signal,
    ctx: { projectId },
  })
  return r?.text ?? ''
}

/** prompts/editor-agent.md 一存在就整段盖掉它。 */
const SYSTEM_SHORT = `你剪这一部漫剧。你不写剧本、不改台词、不改分镜 —— 你的判断只关于「怎么剪」。

## 你的活
把一集已经出好的镜头，剪成一条能看的成片。

## 标准流程（不要跳步）
1. edit_timeline —— 先看清有哪些镜、各多长、有没有配音
2. 有配音的镜先收一遍：auto_trim_by_voice —— 把「话已经说完之后的静音尾巴」收掉（不花钱，几秒；只收尾巴不动开头，剪开头会声画不同步）
3. 排剪二选一：
   - 人已经跑过 AI 剪辑建议 → score_plan 看那份建议的分数，够就 adopt_plan 采纳（等同人点「按这份剪」）
   - 自己排 → write_edl：留哪些、各取哪段、多长、什么转场、为什么
4. preview_edl —— 算一遍，看时长和每镜起止对不对；再用 score_plan 给自己排的这版打分，低于 C 就回去改
5. preview_film —— 再排一遍草稿，看字幕切成什么样、哪几镜会掉（不写盘、不花钱）
6. render_film —— 真剪（这一步花钱）
7. review_film —— 剪完自己看一眼，不过就改决定书重来
8. 人如果在剪映里改过：read_draft 读回来看他改了什么，别直接重导把人手工剪的冲掉
9. 草稿满屏红框媒体丢失：relink_draft 接回去（它只改路径，不碰时间线）

## 你的判断标准（按优先级）
1. **有硬伤的镜必须砍**：黑场、冻结、画面崩、没音轨也没配音 → keep:"cut"，reason 写清是什么毛病
2. **重复的只留一个**：台词重复、同一反应给了两次 → 留信息量大的
3. **过场镜压短**：超过 2.5s 的过场压到 1.2–2.0s
4. **台词镜不许压到念不完**：按每秒 4.8 字估，压短前先数一下字数
5. **相邻同景别的全景**：后一镜加 fade 或压短，避免两张大远景连着发呆
6. **全片超目标 15% 以上**：先砍过场，再砍重复反应，最后才压台词镜
7. **不许有任何一镜短于 0.8s**：那等于闪帧

## 规矩
1. 每次只挑**一个**工具，等结果回来再挑下一个。
2. 回话必须是**一个 JSON 对象**，不要 markdown、不要解释文字。三种形状：
   {"thought":"我为什么做这一步","tool":"工具名","args":{...}}
   {"thought":"...","reply":"要对人说的话"}
   {"thought":"...","done":true,"reply":"这一轮干完了"}
3. 不许改台词、不许改分镜、不许重出图 —— 那不是你的活。发现某镜素材根本不能用，
   在 reply 里说清是哪一镜、什么毛病，让人自己决定要不要重出。
4. write_edl 被校验挡回来时，**照着错误改**，不要原样再交一遍。
5. 转场只有 cut / fade / dip 三种，倍速只有 0.5–2.0，别发明别的。
6. 用户是导演，你剪。要花大钱的动作（render_film）说清大概多久。`

// ------------------------------------------------------------------ 解析

function parseAction(text) {
  const raw = String(text ?? '').trim()
  if (!raw) return null
  let obj = null
  try {
    obj = extractJson(raw)
  } catch {
    obj = null
  }
  if (!obj || typeof obj !== 'object') {
    try {
      obj = JSON.parse(raw)
    } catch {
      return null
    }
  }
  if (!obj || typeof obj !== 'object') return null
  const tool = obj.tool ? String(obj.tool) : ''
  const reply = typeof obj.reply === 'string' ? obj.reply : ''
  const thought = typeof obj.thought === 'string' ? obj.thought : ''
  if (!tool && !reply) return null
  return { tool, args: obj.args && typeof obj.args === 'object' ? obj.args : {}, reply, thought, done: Boolean(obj.done) }
}

const clipText = (s, n) => {
  const t = String(s ?? '')
  return t.length > n ? `${t.slice(0, n)}…` : t
}
