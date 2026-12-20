/**
 * flow/bridge.js —— 能力总闸
 *
 * 把本轮融合进来的 7 类能力（阶段 checkpoint / 任务中心、跨集身份资产库、
 * review-and-repair、Skill 包、图池择优、情绪配音、风格参数、轨迹/gen-log）
 * 收成一个入口：flowCall(action, payload)。main.js 只挂一个 flow:call IPC，
 * preload 只暴露一个 flowCall，以后加能力只改这里，不再动主进程/桥接层。
 *
 * 硬规矩（用户 m02584）：
 *   · 这里全部是本地纯数据/文件操作，零模型、零网络、零余额消耗。
 *   · 导入、择优、风格与配音参数会写项目 JSON；不启动媒体生成。
 *   · 会花钱的 mcp_call 不在这里，仍在 agent/tools.js 里标 gen 停等点头。
 *
 * 每类能力为什么在这：见各模块头部注释与 core/flow/*.test.mjs。
 */
import * as tc from './task-center.js'
import * as tr from './trace.js'
import * as gl from './gen-log.js'
import * as rr from './review-repair.js'
import * as idn from '../assets/identity.js'
import * as sp from '../skills-pack.js'
import * as pool from './candidate-pool.js'
import * as st from './style-extract.js'
import * as ev from './emotion-voice.js'
import { projectShots, projectChapters, mergeIdentityProject, mergeGenLogProject, verifiedCandidate, pickProjectImages } from './project-data.js'

/**
 * 读项目只为了数产物，读不到就当空项目 —— 任务中心不能因为项目还没建好就报错。
 * store.js 走动态 import：flow/bridge 在 Agent 加载链上，静态 import 会把整个
 * store 提前拉起来（它依赖 electron 的 app 路径）。
 */
async function safeReadProject(projectId) {
  const id = String(projectId || '').trim()
  if (!id) return null
  try {
    const store = await import('../store.js')
    return store.readProject(id)
  } catch {
    return null
  }
}

/**
 * 能力清单：设置页 / 反向 MCP server / 测试都读这一份，别各写一套。
 *
 * `group` 决定界面怎么摆（用户 2026-11-15 的反馈：「任务中心这些东西不应该在能力清单里」）：
 *   - `task-center`：阶段断点的内部记账。**生成链已经自动在记**，用户不用手点，
 *     能力清单默认折起来、只在任务中心里露出来。
 *   - `ability`：真正需要人手动跑一次的本地动作，能力清单只列这些。
 *
 * 保留全部 38 项是因为反向 MCP server 和 Agent 的 flow_stage 工具都靠这张表，
 * 删掉会让 Agent 少掉能力；只是界面不再把它们混在一起摆给人看。
 */
export const FLOW_ACTIONS = [
  // ---- 任务中心内部记账（自动执行，界面收起）
  { action: 'taskCenter', label: '看阶段进度', kind: 'read', group: 'task-center', desc: '看这一部戏 11 个阶段做到哪、断点在哪、历次记录' },
  { action: 'stagePlan', label: '看剩下哪几个阶段', kind: 'read', group: 'task-center', desc: '从某一阶段起，后面还有哪些阶段要跑' },
  { action: 'beginRun', label: '开一条制作记录', kind: 'local-write', group: 'task-center', desc: '建一个阶段级断点（写本地 .tasks）' },
  { action: 'completeStage', label: '记一个阶段做完', kind: 'local-write', group: 'task-center', desc: '自动记账，重复记不会重复算' },
  { action: 'failStage', label: '记一个阶段失败', kind: 'local-write', group: 'task-center', desc: '断点挂起，之后可以接着续' },
  { action: 'resumeRun', label: '从断点接着做', kind: 'local-write', group: 'task-center', desc: '已做完的阶段跳过，不重复花额度' },
  { action: 'skipStage', label: '跳过一个阶段', kind: 'local-write', group: 'task-center', desc: '标记跳过，不算进进度分母' },
  { action: 'cancelRun', label: '取消这条记录', kind: 'local-write', group: 'task-center', desc: '留痕取消' },
  { action: 'clearFinished', label: '清掉做完的记录', kind: 'local-write', group: 'task-center', desc: '清理历史记录' },

  // ---- 真正给人手动跑的本地动作
  { action: 'describe', label: '能力清单', kind: 'read', group: 'ability', category: '概览', desc: '列出全部能力与 11 个制作阶段' },
  { action: 'reviewShots', label: '审分镜表', kind: 'read', group: 'ability', category: '出图前检查', desc: '出图前自检：空画面/时长/台词超时，安全修补不调模型' },
  { action: 'lintShots', label: '只审不补', kind: 'read', group: 'ability', category: '出图前检查', desc: '光查问题、不动任何字段' },
  { action: 'lintScript', label: '审剧本', kind: 'read', group: 'ability', category: '出图前检查', desc: '章节空/过短检查' },
  { action: 'identityLibrary', label: '跨集身份库', kind: 'read', group: 'ability', category: '角色一致性', desc: '合并角色/场景/道具/声线，报跨集冲突' },
  { action: 'findVariants', label: '查身份变体', kind: 'read', group: 'ability', category: '角色一致性', desc: '按名字查每集造型/seed 变体' },
  { action: 'exportLibrary', label: '导出身份库', kind: 'read', group: 'ability', category: '角色一致性', desc: '导出 JSON 容器' },
  { action: 'importLibrary', label: '导入身份库', kind: 'local-write', group: 'ability', category: '角色一致性', desc: '校验并合并到当前项目的身份库与角色卡', paramHint: '{"text":"身份库 JSON 文本"}；apply:false 可先预览' },
  { action: 'genLog', label: '生成账', kind: 'read', group: 'ability', category: '生成账与轨迹', desc: '收拢 prompt/seed/参数，供复现与重跑' },
  { action: 'rerunParams', label: '重跑参数', kind: 'read', group: 'ability', category: '生成账与轨迹', desc: '判断一条生成记录能否原样复现' },
  { action: 'exportGenLog', label: '导出生成账', kind: 'read', group: 'ability', category: '生成账与轨迹', desc: '导出 JSON' },
  { action: 'importGenLog', label: '导入生成账', kind: 'local-write', group: 'ability', category: '生成账与轨迹', desc: '校验并合并到当前项目，重复记录不再导入', paramHint: '{"text":"生成账 JSON 文本"}；apply:false 可先预览' },
  { action: 'traces', label: 'Agent 轨迹', kind: 'read', group: 'ability', category: '生成账与轨迹', desc: '按天读 jsonl + 摘要' },
  { action: 'recordAgentTurn', label: '记一步轨迹', kind: 'local-write', group: 'ability', category: '生成账与轨迹', desc: '主进程/Agent 调用后落盘（脱敏）' },
  { action: 'skills', label: '已装 Skill', kind: 'read', group: 'ability', category: 'Skill 扩展', desc: '列出 skills/ 下全部 skill' },
  { action: 'exportSkillPack', label: '导出 Skill 包', kind: 'read', group: 'ability', category: 'Skill 扩展', desc: '打包成 .mjsp JSON 容器' },
  { action: 'inspectSkillPack', label: '检查 Skill 包', kind: 'read', group: 'ability', category: 'Skill 扩展', desc: '校验包结构与路径穿越（不写盘）' },
  { action: 'importSkillPack', label: '导入 Skill 包', kind: 'local-write', group: 'ability', category: 'Skill 扩展', desc: '装进 skills/（默认不覆盖同名）' },
  { action: 'candidatePlan', label: '图池计划', kind: 'read', group: 'ability', category: '多图择优', desc: '出图前定候选数，多角色镜多给位' },
  { action: 'pickBest', label: '图池择优', kind: 'local-write', group: 'ability', category: '多图择优', desc: '检查已有图片文件，按文件信息和提示词评分，并切换到选中的版本', paramHint: '留空处理当前项目；shotId 指定一镜；apply:false 只预览；不补生成' },
  { action: 'scoreCandidate', label: '单图打分', kind: 'read', group: 'ability', category: '多图择优', desc: '给一张候选图打分' },
  { action: 'styleParams', label: '风格参数', kind: 'read', group: 'ability', category: '统一画风', desc: '参考图文案→全片统一风格参数与提示词' },
  { action: 'mergeStyle', label: '合并风格', kind: 'read', group: 'ability', category: '统一画风', desc: '两套风格参数高优先级合并' },
  { action: 'fromReferenceText', label: '反推风格', kind: 'read', group: 'ability', category: '统一画风', desc: '从 reverse-prompt 文本粗抽风格字段' },
  { action: 'applyStyle', label: '套用风格', kind: 'local-write', group: 'ability', category: '统一画风', desc: '把风格提示写进项目（只写 JSON，不调模型）' },
  { action: 'emotionTrack', label: '情绪配音轨', kind: 'local-write', group: 'ability', category: '配音', desc: '按真实台词生成情绪参数并套用到配音，之后在配音页生成声音', paramHint: '留空套用到当前项目；chapterId 或 shotId 限定范围；apply:false 只预览' },
  { action: 'voiceParams', label: '单句配音参数', kind: 'read', group: 'ability', category: '配音', desc: '一句话的 rate/pitch/音量/停顿' },
  { action: 'parseLineEmotion', label: '识别台词情绪', kind: 'read', group: 'ability', category: '配音', desc: '从台词与舞台提示判情绪' },
  { action: 'mcpServerInfo', label: '反向 MCP 用法', kind: 'read', group: 'ability', category: '概览', desc: '如何把本软件作为只读 MCP server 挂给外部 Agent' },
  // ---- 本地 ComyFlash 引擎：真跑模型，不出网、不花钱，但慢（Agent 用 gen 档停等）
  { action: 'comyflashTones', label: '看引擎有哪些 Tone', kind: 'read', group: 'ability', category: '本地引擎', desc: '列出本机 ComyFlash 引擎注册的全部 Tone 与模型就绪状态（只读，不跑模型）' },
  { action: 'comyflashImage', label: '引擎出一张图', kind: 'gen', group: 'ability', category: '本地引擎', desc: '直接调引擎文生图（t21 MOSS），落盘到引擎输出目录并返回路径；不写项目、不出网' },
  { action: 'comyflashVideo', label: '引擎出一段视频', kind: 'gen', group: 'ability', category: '本地引擎', desc: '直接调引擎图生视频（t22 Wan2.2 无声 / t23 LTX-2.3 带音轨），需要首帧图路径；不写项目、不出网' },
]

/** 能力清单界面只列这些：真正需要人手动点一次的动作。 */
export const FLOW_ABILITY_ACTIONS = FLOW_ACTIONS.filter((a) => a.group !== 'task-center')

/** 任务中心内部记账动作（生成链自动执行，界面折起）。 */
export const FLOW_TASK_CENTER_ACTIONS = FLOW_ACTIONS.filter((a) => a.group === 'task-center')

/**
 * 分类顺序：界面照这个顺序摆面板，不按对象键序随机排。
 *
 * 顺序按「日常用到的频率」排，概览放最后（它是查清单本身，不是干活）。
 */
export const FLOW_ABILITY_CATEGORIES = [
  '出图前检查',
  '角色一致性',
  '多图择优',
  '统一画风',
  '配音',
  '生成账与轨迹',
  'Skill 扩展',
  '本地引擎',
  '概览',
]

async function projectOf(pid) {
  if (!pid) throw new Error('要先给项目 id')
  const { readProject } = await import('../store.js')
  return await readProject(pid)
}

/**
 * flowCall(action, payload) —— 唯一分发口。返回纯数据；出错抛 Error，
 * 由 main.js 的 handle() 统一包成 {ok:false,error}。
 * 同步/异步混用一律 await（await 一个同步值也无害）。
 */
export async function flowCall(action, payload = {}) {
  const p = payload && typeof payload === 'object' ? payload : {}
  const pid = String(p.projectId ?? p.id ?? '').trim()
  switch (action) {
    case 'describe':
      return { actions: FLOW_ACTIONS, stages: tc.STAGES, protocolVersion: '2025-11-25' }

    // ---- 阶段 checkpoint / 任务中心 ----
    case 'taskCenter':
      return {
        runs: tc.listRuns(pid),
        summary: tc.taskCenterSummary(pid),
        // 项目里真实存在的产物（图/视频/配音…）。run 记录可能一条都没有，
        // 但东西已经做出来了 —— 界面两个数并排显示，别让人以为没生效。
        actual: tc.sniffStages(await safeReadProject(pid)),
        stages: tc.STAGES,
      }
    case 'stagePlan':
      return { plan: tc.stagePlan(p.fromStage ?? null) }
    case 'beginRun':
      return { run: tc.beginRun(pid, p.opts ?? {}) }
    case 'completeStage':
      return { run: tc.completeStage(pid, String(p.runId ?? ''), String(p.stage ?? ''), p.opts ?? {}) }
    case 'failStage':
      return { run: tc.failStage(pid, String(p.runId ?? ''), String(p.stage ?? ''), p.opts ?? {}) }
    case 'resumeRun':
      return { ...tc.resumeRun(pid, String(p.runId ?? '')) }
    case 'skipStage':
      return { run: tc.skipStage(pid, String(p.runId ?? ''), String(p.stage ?? ''), p.reason ?? '') }
    case 'cancelRun':
      return { run: tc.cancelRun(pid, String(p.runId ?? '')) }
    case 'clearFinished':
      return { removed: tc.clearFinished(pid) }

    // ---- review-and-repair（出图前自检，不调模型）----
    case 'reviewShots':
      return { ...rr.reviewAndRepair(projectShots(p.shots != null ? null : await projectOf(pid), p), p.opts ?? {}) }
    case 'lintShots':
      return { ...rr.lintShotTable(projectShots(p.shots != null ? null : await projectOf(pid), p), p.opts ?? {}) }
    case 'lintScript':
      return { ...rr.lintScript(projectChapters(p.chapters != null ? null : await projectOf(pid), p)) }

    // ---- 跨集身份资产库 ----
    case 'identityLibrary': {
      const project = await projectOf(pid)
      const library = idn.buildIdentityLibrary(project, { chapters: p.chapters })
      return { library, conflicts: idn.identityConflicts(library) }
    }
    case 'findVariants':
      return { matches: idn.findVariants(p.library ?? idn.buildIdentityLibrary(await projectOf(pid)), p.query ?? '') }
    case 'exportLibrary':
      return { text: idn.exportLibrary(p.library ?? idn.buildIdentityLibrary(await projectOf(pid))) }
    case 'importLibrary': {
      const library = idn.importLibrary(p.text ?? '')
      if (p.apply === false) return { library, written: false }
      const store = await import('../store.js')
      const merged = mergeIdentityProject(await projectOf(pid), library)
      store.writeProject(merged.project)
      return { library: idn.buildIdentityLibrary(merged.project), imported: merged.imported, projectId: pid, written: true }
    }

    // ---- 统一生成日志（可复现 / 重跑）----
    case 'genLog': {
      const log = await gl.collectGenLogById(pid, p.opts ?? {})
      return { log, summary: gl.genLogSummary(log) }
    }
    case 'rerunParams':
      return { ...gl.rerunParams(p.entry ?? {}) }
    case 'exportGenLog': {
      const log = p.log ?? (await gl.collectGenLogById(pid, p.opts ?? {}))
      return { text: gl.exportGenLog(log) }
    }
    case 'importGenLog': {
      const log = gl.importGenLog(p.text ?? '')
      if (p.apply === false) return { log, written: false }
      const store = await import('../store.js')
      const merged = mergeGenLogProject(await projectOf(pid), log)
      store.writeProject(merged.project)
      return { log: merged.log, imported: merged.imported, projectId: pid, written: true }
    }

    // ---- Agent 轨迹 ----
    case 'traces':
      return { rows: tr.readTraces(p.opts ?? {}), summary: tr.traceSummary(p.opts ?? {}) }
    case 'recordAgentTurn':
      return { row: tr.recordAgentTurn(pid, p.debug ?? {}, p.extra ?? {}) }

    // ---- Skill 包 ----
    case 'skills':
      return { installed: await sp.listInstalledSkills() }
    case 'exportSkillPack':
      return { text: await sp.exportSkillPack(p.names ?? null, p.opts ?? {}) }
    case 'inspectSkillPack':
      return { ...sp.inspectSkillPack(p.text ?? '') }
    case 'importSkillPack':
      return { ...sp.importSkillPack(p.text ?? '', p.opts ?? {}) }

    // ---- 图池择优 ----
    case 'candidatePlan': {
      const plans = pool.makeCandidatePlan(projectShots(p.shots != null ? null : await projectOf(pid), p), p.policy ?? {})
      return { plans, summary: pool.poolSummary(plans, p.picks ?? {}) }
    }
    case 'pickBest': {
      if (!pid) return { ...pool.pickBest(p.candidates ?? [], p.shot ?? {}, p.policy ?? {}) }
      const store = await import('../store.js')
      const project = await projectOf(pid)
      const result = pickProjectImages(project, p, store.projectPath(pid))
      if (result.changed) store.writeProject(project)
      return { ...result, projectId: pid, written: result.changed > 0 }
    }
    case 'scoreCandidate': {
      const store = pid ? await import('../store.js') : null
      const candidate = store ? verifiedCandidate(p.candidate, store.projectPath(pid)) : p.candidate
      return { score: pool.scoreCandidate(candidate ?? {}, p.shot ?? {}) }
    }

    // ---- 参考图提风格参数 ----
    case 'styleParams': {
      const params = st.normalizeStyleParams(p.params ?? p.raw ?? {})
      return { params, hint: st.stylePromptHint(params), fields: st.styleFieldList() }
    }
    case 'mergeStyle': {
      const params = st.mergeStyleParams(p.base ?? {}, p.incoming ?? {})
      return { params, hint: st.stylePromptHint(params) }
    }
    case 'fromReferenceText':
      return { params: st.fromReferenceText(p.text ?? '') }
    case 'applyStyle': {
      const store = await import('../store.js')
      const project = await store.readProject(pid)
      const applied = st.applyStyleToProject(project, st.normalizeStyleParams(p.params ?? {}))
      if (!applied.hint && !applied.styleParams.negative) throw new Error('请先填写画风、光线、配色或避免内容等风格参数')
      await store.writeProject(pid, applied.project)
      return { projectId: pid, hint: applied.hint, styleParams: applied.styleParams, written: true }
    }

    // ---- 情绪感知配音 ----
    case 'emotionTrack': {
      const project = pid ? await projectOf(pid) : null
      const track = ev.buildEmotionTrack(projectShots(project, p), p.opts ?? {})
      let appliedLines = 0
      if (project && p.apply !== false) {
        for (const cue of track.cues) {
          const shot = projectShots(project, { shotId: cue.shotId })[0]
          if (!shot) continue
          if (!Array.isArray(shot.lines) || !shot.lines.length) shot.lines = [{ who: cue.speaker, text: cue.text }]
          const line = shot.lines[cue.lineIndex]
          if (!line) continue
          line.emotion = cue.emotion
          line.voiceParams = { text: cue.text, rate: cue.rate, pitch: cue.pitch, volume: cue.volume, pauseAfter: cue.pauseAfter, voiceId: cue.voiceId, emotion: cue.emotion }
          appliedLines += 1
        }
        project.emotionTrack = track
        const store = await import('../store.js')
        store.writeProject(project)
      }
      return { track, summary: ev.trackSummary(track), presets: ev.EMOTION_PRESETS, appliedLines, written: Boolean(project && p.apply !== false) }
    }
    case 'voiceParams':
      return { ...ev.voiceParamsFor(p.line ?? '', p.opts ?? {}) }
    case 'parseLineEmotion':
      return { emotion: ev.parseLineEmotion(p.text ?? '') }

    // ---- 本地 ComyFlash 引擎（真跑模型；不出网、不花钱，但慢）----
    case 'comyflashTones': {
      const cf = await import('../comyflash.js')
      const tones = await cf.toneList()
      return { tones, count: tones.length }
    }
    case 'comyflashImage': {
      const cf = await import('../comyflash.js')
      const store = await import('../store.js')
      const cfg = store.loadConfig()
      const c = cf.comyflashConf({})
      // 顺序要紧：先按 providerId / tone 找到通道，再定 tone ——
      // 反过来会让 c.imageTone 覆盖掉通道自带的 tone，带着 A 通道的参数去求 B 引擎。
      const all = { ...(cfg.image?.providers || {}), ...(cfg.video?.providers || {}) }
      let prov = String(p.providerId || '').trim() ? all[String(p.providerId).trim()] : null
      if (!prov) {
        const want = String(p.tone || c.imageTone || 't21')
        for (const v of Object.values(all)) if (v && v.tone === want) { prov = v; break }
      }
      const tone = String(p.tone || prov?.tone || c.imageTone || 't21')
      const r = await cf.comyflashImage(
        { ...(prov || {}), tone, ...(p.steps ? { steps: p.steps } : {}), ...(p.cfg ? { cfg: p.cfg } : {}) },
        {
          prompt: String(p.prompt ?? ''),
          negative: p.negative,
          width: Number(p.width) || undefined,
          height: Number(p.height) || undefined,
          seed: Number.isFinite(Number(p.seed)) ? Number(p.seed) : undefined,
        },
      )
      return { file: r.meta?.file || '', tone: r.meta?.tone || tone, bytes: r.buffer?.length ?? 0, run: r.meta?.run ?? null }
    }
    case 'comyflashVideo': {
      const cf = await import('../comyflash.js')
      const store = await import('../store.js')
      const nodePath = await import('node:path')
      const cfg = store.loadConfig()
      const c = cf.comyflashConf({})
      const all = { ...(cfg.image?.providers || {}), ...(cfg.video?.providers || {}) }
      // 同上：先找通道再定 tone，否则 c.videoTone（t22）会把通道自带的 t23 覆盖掉，
      // 结果带着 LTX 的 max_shift/i2v_strength 去求 Wan2.2，直接 UNSUPPORTED_CONTROL。
      let prov = String(p.providerId || '').trim() ? all[String(p.providerId).trim()] : null
      if (!prov) {
        const want = String(p.tone || c.videoTone || 't22')
        for (const v of Object.values(all)) if (v && v.tone === want) { prov = v; break }
      }
      const tone = String(p.tone || prov?.tone || c.videoTone || 't22')
      const outPath =
        String(p.outPath || '').trim() ||
        nodePath.join(c.outputRoot, 'videos', `cf-${Date.now()}.mp4`)
      const r = await cf.comyflashVideo(
        { ...(prov || {}), tone },
        {
          prompt: String(p.prompt ?? ''),
          imageFile: p.imageFile,
          outPath,
          duration: p.duration,
          width: Number(p.width) || undefined,
          height: Number(p.height) || undefined,
          seed: Number.isFinite(Number(p.seed)) ? Number(p.seed) : undefined,
        },
      )
      return { file: r.path, seconds: r.seconds, frames: r.frames, size: r.size, run: r.run }
    }

    // ---- 反向 MCP server 用法（只读说明，不含启动动作）----
    case 'mcpServerInfo':
      return {
        readOnly: true,
        protocolVersion: '2025-11-25',
        transport: 'stdio',
        command: 'node mcp-server.mjs [projectId]',
        npm: 'npm run mcp -- [projectId]',
        note: '外部 MCP 客户端（Claude Code / Codex / 任意 stdio 客户端）按此命令挂接；只暴露 kind==="read" 的工具与 manju://server/info 资源，写/生成工具一律不开放。',
      }

    default:
      throw new Error(`不认的能力：${action}（用 describe 看清单）`)
  }
}
