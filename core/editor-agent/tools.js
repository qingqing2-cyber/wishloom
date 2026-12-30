/**
 * 剪辑师 Agent —— 工具表。
 *
 * **这张表就是它的岗位职责。**给多了它就会跑去拆镜、出图，最后一章没出完
 * 还想剪成片；给少了它连素材都看不见。所以只留「剪」这一件事需要的。
 *
 * 四档 kind，决定什么时候停下来问人：
 *   read  看一眼，不问
 *   plan  产出或改 EDL（决定书）—— 这一步不花渲染钱，但会影响成片，停下来给人看
 *   gen   真的去剪、去审片 —— 慢且花钱，必须问
 *
 * 跟主 Agent 的关系：**完全独立的一张表**，共用同一份 project.json。
 * 好处是剪辑师碰不到 gen_images / generate_shots 这些，人也就不会
 * 「让它剪个片，结果它把第 3 章重拆了」。
 */

import path from 'node:path'
import fs from 'node:fs/promises'

import { projectPath, readProject, writeProject } from '../store.js'
import { probe } from '../assemble.js'
import { analyzeBeats } from '../media-check.js'
import { keptIds, validateEdl, layoutTimeline, coerceEdl, edlSummary } from '../concat/edl.js'
import { chapterShots, currentVideoRel, defaultEdl, renderFilm } from '../concat/render.js'
import { reviewFilm, saveReview, latestReview, transitionMarks } from '../concat/review.js'
import { trimToVoiceEdl } from '../concat/auto-edit.js'
import { rankPlan, rankSummary } from '../concat/rank.js'
import { edlFromPlan } from '../concat/plan-edl.js'
import { removeDraftWithRecord } from '../jianying/index.js'
import { deleteFilm } from '../film.js'
import { NET_TOOLS } from '../agent/tools-net.js'
import { TIMELINE_TOOLS } from './tools-timeline.js'
import { editRouteOf } from '../edit-route.js'
import { episodePaths } from '../hyperframes/paths.js'
import { generateHyperframes, checkHyperframes, renderHyperframes } from '../hyperframes/generator.js'
// 2026-12-05 用户明确：ffmpeg 直出 mp4 那条路他自己不要了，统一走剪映。
// 原 `import { concatStatus } from '../concat/engine.js'` 已删（engine.js 整文件删除）。

const ok = (summary, extra = {}) => ({ ok: true, summary, ...extra })
const bad = (summary, extra = {}) => ({ ok: false, summary, ...extra })

const clip = (s, n = 240) => {
  const t = String(s ?? '').trim()
  return t.length > n ? `${t.slice(0, n)}…（共 ${t.length} 字）` : t
}

function pickChapter(p, key) {
  const chs = p?.chapters ?? []
  if (!key) return chs.find((c) => c.id === p.editor?.chapterId) || chs[0]
  const k = String(key)
  return chs.find((c) => c.id === k || c.name === k || String(c.name || '').includes(k)) || null
}

/** 这一镜的台词（给剪辑师看「这一镜在说什么」）。 */
function linesText(shot) {
  return (shot?.lines ?? []).map((l) => `${l.who || ''}${l.who ? '：' : ''}${l.text || ''}`).join(' / ')
}

// =================================================================== 读

const READ_TOOLS = [
  {
    name: 'film_engine_status',
    kind: 'read',
    label: '看看剪辑能力有哪些',
    desc:
      '查现在能不能剪片：只有一条路 —— 剪映草稿（写成剪映能打开的草稿文件夹，' +
      '转场/关键帧/调色/花字都在剪映里继续改，最后在剪映里导出）。剪之前先看一眼。',
    params: {},
    run: async (ctx) => {
      const p = readProject(ctx.projectId), ch = pickChapter(p)
      if (editRouteOf(p, ch) === 'hyperframes') {
        const paths = episodePaths(projectPath(ctx.projectId), ch)
        return ok('当前路线：HyperFrames 0.10.46。先生成工程并通过 check，再渲染 MP4。工程：' + paths.projectDir + '；成片目录：' + paths.outputDir, { editRoute: 'hyperframes', ...paths })
      }
      const jy = await import('../jianying/index.js').then((m) => m.availability()).catch(() => ({ ok: false, reason: 'load-failed' }))
      const lines = []
      if (jy.ok) {
        lines.push(`剪映草稿（唯一的一条路）：好了。安装目录 ${jy.appDir}，草稿目录 ${jy.draftRoot}`)
        if (jy.running) lines.push('提醒：剪映正开着，它关闭时会重写草稿索引；新写的草稿要重开剪映才看得到。')
      } else {
        lines.push(`剪映草稿：不可用（${jy.detail || jy.reason}）。去「设置 → 开发者 → 本地服务」把剪映装好再剪。`)
      }
      return ok(lines.join('\n'), { jianying: jy })
    },
  },
  {
    name: 'edit_timeline',
    kind: 'read',
    label: '看这一章有哪些镜可以剪',
    desc: '列出这一章**已经有视频**的镜头：镜号、时长、景别、台词、有没有配音/字幕、素材体检过的毛病。没视频的镜不列（剪不了）。剪之前必须先看这个。',
    params: { chapter: '章节 id 或名字，缺省第一章' },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const ch = pickChapter(p, a.chapter)
      if (!ch) return bad(`找不到这一章：${a.chapter ?? '（第一章）'}`)
      const shots = chapterShots(p, ch.id)
      if (!shots.length) {
        return bad(`「${ch.name}」一镜视频都没有 —— 先把镜头出完再来剪（这一步剪不了空的东西）`)
      }
      const root = projectPath(ctx.projectId)
      const rows = []
      let total = 0
      for (const s of shots) {
        const rel = currentVideoRel(s)
        const abs = path.join(root, rel)
        let secs = Number(s.duration) || 0
        let hasAudio = null
        try {
          const info = await probe(abs)
          secs = Number(info.duration) || secs
          hasAudio = Boolean(info.hasAudio)
        } catch {
          /* 读不到就按记录里的时长算 */
        }
        total += secs
        const flags = [
          secs ? `${secs.toFixed(1)}s` : '时长未知',
          s.shotSize || '景别未填',
          s.audio?.versions?.length ? '有配音' : '无配音',
          hasAudio === false ? '无音轨' : hasAudio ? '有音轨' : '',
          s.subtitle ? '有字幕行' : '',
        ].filter(Boolean)
        rows.push(`${s.id}｜${flags.join('·')}｜${clip(linesText(s), 60) || '（无台词）'}`)
      }
      const lines = [
        `「${ch.name}」共 ${shots.length} 镜可剪，合计 ${total.toFixed(1)}s`,
        ...rows,
      ]
      return ok(lines.join('\n'), {
        chapter: ch.id,
        count: shots.length,
        totalSeconds: Number(total.toFixed(2)),
        shots: rows,
      })
    },
  },
  {
    name: 'read_edits',
    kind: 'read',
    label: '看现有决定书 / 审片结果',
    desc: '读这一章上一次的剪辑决定书（EDL）和最近一次审片结果。接着改之前先看一眼，别从零重排。',
    params: { chapter: '章节 id 或名字' },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const ch = pickChapter(p, a.chapter)
      if (!ch) return bad('找不到这一章')
      const edl = p.edl?.[ch.id] ?? null
      const rev = await latestReview(ctx.projectId, ch.id)
      const parts = []
      if (edl) {
        const shots = chapterShots(p, ch.id)
        const check = validateEdl(edl, shots)
        parts.push(`【上次的决定书】${edlSummary(edl, check)}${check.errs.length ? `（有错：${check.errs.join('；')}）` : ''}`)
        parts.push(
          (edl.shots ?? [])
            .map((d) => `${d.id} ${d.keep === 'cut' ? '砍' : '留'}${d.reason ? `：${clip(d.reason, 40)}` : ''}`)
            .join('\n'),
        )
      } else {
        parts.push('（这一章还没做过决定书）')
      }
      if (rev) {
        parts.push(
          `\n【最近审片】${rev.at?.slice(0, 16)?.replace('T', ' ') || ''} → ${rev.verdict === 'pass' ? '通过' : rev.verdict === 'fix' ? '要修' : '没判成'}${rev.fixShots?.length ? `｜建议重出：${rev.fixShots.join('、')}` : ''}`,
        )
        for (const n of rev.notes ?? []) parts.push(`- ${n}`)
      } else {
        parts.push('\n（还没审过片）')
      }
      return ok(parts.join('\n'), { hasEdl: Boolean(edl), hasReview: Boolean(rev) })
    },
  },
  {
    name: 'media_beats',
    kind: 'read',
    label: '读 BGM 的节拍',
    desc: '扫一条音轨，算出 BPM 和每个节拍的秒数。要卡点剪（音乐重音上切镜）时用它。素材路径相对项目目录。',
    params: {
      file: '音频文件相对项目目录的路径（如 films/bgm.mp3）',
      bpm: '已知 BPM 就直接给，不给就自动算',
    },
    run: async (ctx, a) => {
      const rel = String(a.file ?? '').trim()
      if (!rel) return bad('要给一个音频文件路径')
      const abs = path.join(projectPath(ctx.projectId), rel)
      const r = await analyzeBeats(abs, { bpm: Number(a.bpm) || undefined })
      return ok(`BPM ${r.bpm ?? '?'}｜${r.beats?.length ?? 0} 个节拍｜第一个在 ${r.beats?.[0]?.toFixed(2) ?? '?'}s`, {
        bpm: r.bpm,
        beats: (r.beats ?? []).slice(0, 200),
      })
    },
  },
  /* 项目清单类 —— 用户 m37418：剪辑师也得能看清/收拾项目里的东西，
     不然「这一章有几镜、导过几份草稿」它只能靠猜。 */
  {
    name: 'list_chapters',
    kind: 'read',
    label: '看章节与镜头数',
    desc: '列出这个项目的每一章：章号、章名、有几镜、多少秒、有没有出过视频。剪之前先看清在哪一章。',
    params: {},
    run: async (ctx) => {
      const p = await readProject(ctx.projectId)
      const chs = p.chapters || []
      if (!chs.length) return ok('这个项目还没有章节')
      const rows = chs.map((c) => {
        const shots = chapterShots(p, c.id)
        const out = shots.filter((s) => String(s.video || '').trim()).length
        const sec = shots.reduce((n, s) => n + (Number(s.seconds) || 0), 0)
        return `${c.id}「${c.name || '未命名'}」${shots.length} 镜 · ${sec.toFixed(1)}s · 已出片 ${out} 镜`
      })
      return ok(rows.join('\n'), { chapters: chs.map((c) => ({ id: c.id, name: c.name })) })
    },
  },
  {
    name: 'list_drafts',
    kind: 'read',
    label: '看剪映草稿',
    desc: '列出这个项目导出过哪些剪映草稿（名字、章节、时长、镜数、文件夹路径）。要删哪份先在这里拿 dir。',
    params: {},
    run: async (ctx) => {
      const p = await readProject(ctx.projectId)
      const list = p.jianyingDrafts || []
      if (!list.length) return ok('还没导出过剪映草稿')
      return ok(
        `剪映草稿 ${list.length} 份：\n` +
          list.map((d) => `${d.name || '（没名字）'} · ${d.chapterId || ''} · ${Number(d.seconds || 0).toFixed(1)}s\n  ${d.dir || ''}`).join('\n'),
        { drafts: list },
      )
    },
  },
]

// =================================================================== 决定书

const PLAN_TOOLS = [
  {
    name: 'write_edl',
    kind: 'plan',
    label: '写下剪辑决定书',
    desc:
      '把你的剪辑决定写下来（留哪些镜、各取哪一段、多长、什么转场、为什么）。' +
      '**这一步不剪片子、不花渲染钱**，但成片完全由它决定，所以写完要给人看。' +
      '不写这一条、直接剪，等于全留原样硬切。' +
      '写之前先 edit_timeline 看清有哪些镜、各多长 —— 没看就写的时长必然是瞎报，会被校验挡住。',
    params: {
      chapter: '章节 id 或名字',
      shots: '数组。每条：{id:"C01-S07", keep:"keep"|"cut", in?:秒, out?:秒, speed?:倍速, transition?:"cut"|"fade"|"dip", reason:"为什么"}',
      targetSeconds: '目标时长（秒），不填就按内容决定',
      notes: '整体思路一句话',
    },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const ch = pickChapter(p, a.chapter)
      if (!ch) return bad('找不到这一章')

      const edl = coerceEdl({ shots: a.shots, targetSeconds: a.targetSeconds, notes: a.notes }, ch.id)
      if (!edl) return bad('shots 要给数组，每条至少 {id, keep}')

      const shots = chapterShots(p, ch.id)
      if (!shots.length) return bad('这一章没有可剪的镜（都没有视频）')

      const check = validateEdl(edl, shots)
      if (!check.ok) {
        // 校验不过不落盘：把错误原样回给它，让它自己改。
        // 模型改自己的错，比人替它猜准得多。
        return bad(`决定书没通过校验，改一下再交：\n- ${check.errs.join('\n- ')}`, {
          errors: check.errs,
          current: edl,
        })
      }

      p.edl = p.edl && typeof p.edl === 'object' ? p.edl : {}
      p.edl[ch.id] = edl
      await writeProject(p)

      const warn = check.warns.length ? `\n要注意：\n- ${check.warns.join('\n- ')}` : ''
      return ok(`「${ch.name}」决定书写好了：${edlSummary(edl, check)}${warn}`, {
        summary: edlSummary(edl, check),
        warns: check.warns,
        kept: keptIds(edl),
      })
    },
  },
  {
    name: 'preview_edl',
    kind: 'read',
    label: '先算一遍看看（不剪）',
    desc: '拿现有决定书算一遍：成片多长、每一镜从第几秒到第几秒、哪里转场。不建项目、不渲染、不花钱。剪之前想看排得对不对就用它。',
    params: { chapter: '章节 id 或名字' },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const ch = pickChapter(p, a.chapter)
      if (!ch) return bad('找不到这一章')
      const shots = chapterShots(p, ch.id)
      const edl = p.edl?.[ch.id] ?? defaultEdl(shots, ch.id)
      const check = validateEdl(edl, shots)
      if (!check.ok) return bad(`决定书有错，算不出来：\n- ${check.errs.join('\n- ')}`)
      const tl = layoutTimeline(check.kept, 0.4)
      const rows = tl.map(
        (t) =>
          `${t.id}  ${t.start.toFixed(2)}–${t.end.toFixed(2)}s（${t.seconds.toFixed(2)}s${t.speed !== 1 ? ` ${t.speed}×` : ''}${t.transition !== 'cut' ? ` ${t.transition}` : ''}）`,
      )
      const secsFromBgm = check.totalSeconds
      return ok(
        [
          `成片 ${secsFromBgm.toFixed(1)}s｜${tl.length} 镜${check.cut ? `｜砍掉 ${check.cut} 镜` : ''}`,
          ...rows,
          check.warns.length ? `\n要注意：\n- ${check.warns.join('\n- ')}` : '',
        ]
          .filter(Boolean)
          .join('\n'),
        { totalSeconds: Number(secsFromBgm.toFixed(2)), shots: rows },
      )
    },
  },
  /* 改一镜的时长 —— 剪辑最常需要的那一个落库动作（用户 m37418：剪辑师也要能改项目里的东西）。
     为什么单独一个工具而不是让它走 maker：剪到一半发现「这镜 4 秒太长，3 秒正好」是剪辑判断，
     不该把人踢回制作 Agent 改。 */
  {
    name: 'set_shot_duration',
    kind: 'plan',
    label: '改一镜的时长',
    desc:
      '把某一镜的时长改成指定秒数（写进 project.json，之后的决定书按新时长算）。' +
      '改之前先 edit_timeline 看清现在多长；只改时长，不动图、不动视频、不动台词。',
    params: { shotId: '镜号，如 C02-S03', seconds: '新时长（秒，0.5–30）' },
    run: async (ctx, a) => {
      const id = String(a.shotId || '').trim()
      const sec = Number(a.seconds)
      if (!id) return bad('要给 shotId')
      if (!Number.isFinite(sec) || sec < 0.5 || sec > 30) return bad('seconds 要在 0.5–30 之间')
      const p = await readProject(ctx.projectId)
      let hit = null
      for (const ch of p.chapters || []) {
        const s = (ch.shots || []).find((x) => x.id === id)
        if (s) {
          hit = { ch, s }
          break
        }
      }
      if (!hit) return bad(`找不到镜头 ${id}`)
      const before = Number(hit.s.seconds) || 0
      hit.s.seconds = Number(sec.toFixed(2))
      await writeProject(p)
      return ok(`${id} 的时长：${before}s → ${hit.s.seconds}s`, { shotId: id, before, after: hit.s.seconds })
    },
  },
]

// =================================================================== 动手

const GEN_TOOLS = [
  // ↓ 2026-12-06 加的三个：按配音收镜 / 打分 / 采纳建议。
  // 注意：它们物理上排在 GEN_TOOLS 里（紧挨着 render_film），但**行为由 kind 决定** ——
  // auto_trim_by_voice、adopt_plan 是 plan（改决定书，要停下给人看），
  // score_plan 是 read（纯计算）。别照数组名判断停不停。
  {
    name: 'auto_trim_by_voice',
    kind: 'plan',
    label: '按配音自动收镜',
    desc:
      '逐镜量配音的长度，把「话已经说完之后的静音尾巴」收掉，直接写成决定书。' +
      '**不渲染、不花钱**，但要花几秒 ffmpeg 静音检测（每镜一次）。' +
      '只收尾巴、不动开头：配音在草稿里是从每镜第 0 秒落轨的，剪开头会声画不同步。' +
      '没有配音的镜一律保留。收完记得 preview_edl 看一眼，或者接着 score_plan 打分。',
    params: {
      chapter: '章节 id 或名字',
      tailPad: '配音结束后再多留几秒（默认 0.3）',
      minSave: '至少能省这么多秒才动这一镜（默认 0.15，太小会把气口剪碎）',
    },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const ch = pickChapter(p, a.chapter)
      if (!ch) return bad('找不到这一章')
      const shots = chapterShots(p, ch.id)
      if (!shots.length) return bad('这一章还没有出好的视频，收不了')

      const { edl, report } = await trimToVoiceEdl(ctx.projectId, ch.id, {
        tailPad: Number.isFinite(Number(a.tailPad)) ? Number(a.tailPad) : undefined,
        minSave: Number.isFinite(Number(a.minSave)) ? Number(a.minSave) : undefined,
        onProgress: (e) => ctx.onProgress?.(e),
      })

      const check = validateEdl(edl, shots)
      if (!check.ok) return bad(`收镜结果没通过校验：\n- ${check.errs.join('\n- ')}`, { errors: check.errs })

      p.edl = p.edl && typeof p.edl === 'object' ? p.edl : {}
      p.edl[ch.id] = edl
      await writeProject(p)

      if (!report.trimmed) {
        return ok(
          `「${ch.name}」${report.total} 镜里没有可收的：配音都顶到镜尾，或者这几镜还没有配音。决定书没动。`,
          { trimmed: 0, before: report.before, after: report.after },
        )
      }
      const lines = report.rows
        .filter((r) => Number(r.saved) > 0)
        .slice(0, 8)
        .map((r) => `${r.id} ${r.src}s→${r.out}s（配音 ${r.speechEnd}s 说完）`)
      return ok(
        `「${ch.name}」收了 ${report.trimmed}/${report.total} 镜：${report.before}s → ${report.after}s（省 ${report.saved}s）\n` +
          lines.join('\n') +
          (check.warns.length ? `\n要注意：\n- ${check.warns.join('\n- ')}` : ''),
        { trimmed: report.trimmed, before: report.before, after: report.after, saved: report.saved },
      )
    },
  },
  {
    name: 'score_plan',
    kind: 'read',
    label: '给决定书打个分',
    desc:
      '按五个维度（开头抓不抓人 / 叙事连不连贯 / 有没有内容 / 节奏有没有起伏 / 平台适配）' +
      '给决定书打分，外加几条硬性否决（第一镜就删、最后一镜就删、总长太短、把台词剪断…）。' +
      '**只看不写**。默认打当前决定书，也能打某一份剪辑建议（给 planId）。分数低就别急着导草稿。',
    params: {
      chapter: '章节 id 或名字',
      planId: '可选。打某一份剪辑建议（editPlans 里的 id），不给就打当前决定书',
    },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const ch = pickChapter(p, a.chapter)
      if (!ch) return bad('找不到这一章')
      const shots = chapterShots(p, ch.id)

      let plan = null
      if (a.planId) {
        plan = (p.editPlans ?? []).find((x) => String(x.id) === String(a.planId))
        if (!plan) return bad(`找不到剪辑建议 ${a.planId}`)
      } else {
        const edl = p.edl?.[ch.id]
        if (!edl) return bad('这一章还没有决定书。先 write_edl 或 auto_trim_by_voice。')
        // 决定书 → 评分器认识的形状（decisions）。
        // keep 的判定看「out 有没有比原镜短」：短了就是 trim，否则整镜留。
        plan = {
          id: `EDL-${ch.id}`,
          chapterId: ch.id,
          decisions: (edl.shots ?? []).map((s) => {
            const srcDur = Number((shots.find((x) => String(x.id) === String(s.id)) || {}).duration) || 0
            const out = Number(s.out) || 0
            return {
              id: s.id,
              keep: s.keep === 'cut' ? 'cut' : (out > 0 && out < srcDur - 0.01 ? 'trim' : 'full'),
              seconds: out,
              transition: s.transition || 'cut',
              reason: s.reason || '',
            }
          }),
        }
      }

      const r = rankPlan(plan, { shots, chapter: ch, project: p })
      return ok(`${ch.name}｜${rankSummary(r)}`, { score: r })
    },
  },
  {
    name: 'adopt_plan',
    kind: 'plan',
    label: '采纳一份剪辑建议（变成决定书）',
    desc:
      '把 editPlans 里的某份建议转成决定书（等同界面上的「按这份剪」）。' +
      '不传 planId 就采纳这一章最新的一份。转完会先校验，过了才落盘。' +
      '采纳前建议先 score_plan 看一眼分数 —— 分数低说明这份建议本身有问题。',
    params: {
      chapter: '章节 id 或名字',
      planId: '可选。采纳哪一份，不给就用最新一份',
    },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const ch = pickChapter(p, a.chapter)
      if (!ch) return bad('找不到这一章')
      const shots = chapterShots(p, ch.id)
      if (!shots.length) return bad('这一章还没有出好的视频，采纳了也剪不出东西')

      const plans = (p.editPlans ?? []).filter((x) => String(x.chapterId) === String(ch.id))
      if (!plans.length) return bad('这一章还没有剪辑建议。先让人在「剪辑建议」里跑一遍，或者用 auto_trim_by_voice。')
      const plan = a.planId
        ? plans.find((x) => String(x.id) === String(a.planId))
        : plans[plans.length - 1]
      if (!plan) return bad(`找不到剪辑建议 ${a.planId}（这一章有：${plans.map((x) => x.id).join('、')}）`)

      const { edl, kept, seconds } = edlFromPlan(plan, shots)
      const check = validateEdl(edl, shots)
      if (!check.ok) return bad(`这份建议转成决定书后没通过校验：\n- ${check.errs.join('\n- ')}`, { errors: check.errs })

      p.edl = p.edl && typeof p.edl === 'object' ? p.edl : {}
      p.edl[ch.id] = edl
      await writeProject(p)

      const sc = plan.score ? `\n评分：${plan.score.grade} ${plan.score.total}${plan.score.pass ? '' : '（有硬问题）'}` : ''
      return ok(
        `采纳了 ${plan.id}：「${ch.name}」留 ${kept} 镜，约 ${seconds}s。决定书已落盘，可以 preview_edl 或直接 render_film。${sc}` +
          (check.warns.length ? `\n要注意：\n- ${check.warns.join('\n- ')}` : ''),
        { planId: plan.id, kept, seconds },
      )
    },
  },
  {
    name: 'render_film',
    kind: 'gen',
    label: '按决定书剪片（默认导剪映草稿）',
    desc:
      '把决定书变成能编辑的片子。只有一条路：**导剪映草稿** —— 写成一个剪映能直接双击打开的草稿文件夹，' +
      '视频轨/音频轨/字幕轨都已排好，转场、关键帧、调色、花字、贴纸都留给剪映里继续改，' +
      '最后在剪映里导出。不烧字幕不渲染，几秒就写完，不花钱。' +
      '剪之前最好先 preview_edl 看一眼时长对不对。',
    params: {
      chapter: '章节 id 或名字',
      withVoice: '要不要把配音排进音频轨，默认 true',
      withSubtitles: '要不要把台词排进字幕轨，默认 true',
      subtitleMode: "字幕切法：sentence（默认，按标点逐句一条）/ phrase（一镜一条，老行为）",
      transition: "相邻镜之间的转场：叠化（默认）/ 推近 / 闪黑 / 滑动 / 翻页 / 硬切（不加）",
      fadeSeconds: '转场时长秒，默认 0.4',
      inAnim: '每个镜头的入场动画，如 渐显 / 放大，默认不加',
      effect: '整章铺一层特效，如 星光，默认不加',
      filter: '整章套一个滤镜，如 清新，默认不加',
      sticker: '整章铺一个贴纸，默认不加',
      motion: "每个镜头加运镜关键帧：zoom-in / zoom-out / pan-left / pan-right / pan-up / pan-down / punch-in，默认不加",
      motionAmount: '运镜幅度，默认 0.12（即放大 12%），上限 0.5',
      speedRamp: '整章统一变速，如 1.2（快一点）或 0.8（慢一点），默认不动',
    },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const ch = pickChapter(p, a.chapter)
      if (!ch) return bad('找不到这一章')
      const shots = chapterShots(p, ch.id)
      if (!shots.length) return bad('这一章还没有出好的视频，剪不了')

      const tr = String(a.transition || '').trim()
      const edl =
        p.edl?.[ch.id] ??
        defaultEdl(shots, ch.id, {
          transition: tr === '硬切' ? 'cut' : 'fade',
          fadeSeconds: Number(a.fadeSeconds) || 0.4,
        })
      const extras = {}
      if (tr) extras.transition = tr === '硬切' ? '' : tr
      if (a.inAnim) extras.inAnim = String(a.inAnim)
      if (a.effect) extras.effect = String(a.effect)
      if (a.filter) extras.filter = String(a.filter)
      if (a.sticker) extras.sticker = String(a.sticker)
      if (a.motion) {
        extras.motion = a.motionAmount
          ? { type: String(a.motion), amount: Number(a.motionAmount) }
          : String(a.motion)
      }
      if (a.speedRamp) extras.speedRamp = { from: Number(a.speedRamp), to: Number(a.speedRamp) }

      const r = await renderFilm(ctx.projectId, ch.id, {
        edl,
        withVoice: a.withVoice !== false,
        withSubtitles: a.withSubtitles !== false,
        subtitleMode: a.subtitleMode === 'phrase' ? 'phrase' : 'sentence',
        extras,
        onProgress: (e) => ctx.onProgress?.(e),
      })

      const warn = r.warned?.length ? `\n要告诉你：\n- ${r.warned.join('\n- ')}` : ''
      return ok(
        `剪映草稿写好了：「${r.name}」｜${Number(r.seconds || 0).toFixed(1)}s｜${r.placed} 镜` +
          `｜轨道 视频${r.tracks?.video ?? 0}/配音${r.tracks?.voice ?? 0}/字幕${r.tracks?.text ?? 0}${warn}` +
          `\n下一步：打开剪映在「草稿」里双击它，改完直接导出。`,
        { dir: r.dir, name: r.name, seconds: r.seconds, backend: r.backend, tracks: r.tracks, warned: r.warned },
      )
    },
  },
  {
    name: 'preview_film',
    kind: 'plan',
    label: '先看这份草稿会写成什么样（不落盘）',
    desc:
      '**剪之前先看**：不写任何文件，只算一遍「如果现在导剪映草稿，会是什么样」——' +
      '多少镜进得去、哪些镜没视频会掉、配音轨/字幕轨各有几段、字幕会被切成哪几句（逐条时间+文字）、' +
      '成片多长、画幅多大。改完决定书之后用它确认，比导出来再发现问题便宜。' +
      '它跟 preview_edl 的区别：preview_edl 只看 EDL 算时长；这个会把剪映草稿真的在内存里排一遍。',
    params: {
      chapter: '章节 id 或名字',
      withVoice: '要不要算配音轨，默认 true',
      withSubtitles: '要不要算字幕轨，默认 true',
      subtitleMode: "字幕切法：sentence（默认，按标点逐句一条）/ phrase（一镜一条）",
      transition: "相邻镜转场：叠化（默认）/ 推近 / 闪黑 / 滑动 / 翻页 / 硬切",
      fadeSeconds: '转场时长秒，默认 0.4',
      motion: '每个镜头加运镜关键帧：zoom-in / zoom-out / pan-left / pan-right / pan-up / pan-down / punch-in',
      motionAmount: '运镜幅度，默认 0.12，上限 0.5',
      speedRamp: '整章统一变速，如 1.2 / 0.8',
    },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const ch = pickChapter(p, a.chapter)
      if (!ch) return bad('找不到这一章')
      const shots = chapterShots(p, ch.id)
      const edl = p.edl?.[ch.id] ?? defaultEdl(shots, ch.id)
      const check = validateEdl(edl, shots)
      if (!check.ok) return bad(`决定书有错，预览不了：\n- ${check.errs.join('\n- ')}`)

      const extras = {}
      const tr = String(a.transition ?? '').trim()
      if (tr) extras.transition = tr === '硬切' ? '' : tr
      if (a.motion) {
        extras.motion = a.motionAmount
          ? { type: String(a.motion), amount: Number(a.motionAmount) }
          : String(a.motion)
      }
      if (a.speedRamp) extras.speedRamp = { from: Number(a.speedRamp), to: Number(a.speedRamp) }

      const { previewDraft } = await import('../jianying/index.js')
      let r
      try {
        r = await previewDraft(ctx.projectId, ch.id, {
          edl: check.kept ? edl : null,
          withVoice: a.withVoice !== false,
          withSubtitles: a.withSubtitles !== false,
          subtitleMode: a.subtitleMode === 'phrase' ? 'phrase' : 'sentence',
          extras,
          onProgress: (e) => ctx.onProgress?.(e),
        })
      } catch (e) {
        return bad(`预览失败：${String(e?.message || e).slice(0, 300)}`)
      }

      const cueRows = (r.cues ?? []).map(
        (c, i) => `  ${i + 1}. ${c.start.toFixed(2)}–${c.end.toFixed(2)}s  ${clip(c.text, 40)}`,
      )
      const notes = r.notes?.length ? `\n要注意：\n- ${r.notes.join('\n- ')}` : ''
      const warn = r.warned?.length ? `\n- ${r.warned.join('\n- ')}` : ''
      return ok(
        [
          `这份草稿会是这样（还没写盘）：`,
          `${Number(r.seconds || 0).toFixed(1)}s｜${r.shots} 镜｜${r.size?.width}×${r.size?.height} @${r.fps}fps`,
          `轨道：视频 ${r.tracks?.video ?? 0}／配音 ${r.tracks?.voice ?? 0}／字幕 ${r.tracks?.text ?? 0}`,
          r.missing?.length ? `掉出去的镜（没视频）：${r.missing.join('、')}` : '',
          r.cues?.length ? `字幕 ${r.cues.length} 条：\n${cueRows.join('\n')}` : '字幕轨是空的',
          notes,
          warn,
        ]
          .filter(Boolean)
          .join('\n'),
        {
          seconds: r.seconds,
          shots: r.shots,
          size: r.size,
          fps: r.fps,
          tracks: r.tracks,
          missing: r.missing ?? [],
          cues: r.cues ?? [],
        },
      )
    },
  },
  {
    name: 'read_draft',
    kind: 'read',
    label: '把剪映草稿读回来（看人在剪映里改了什么）',
    desc:
      '导完草稿、人在剪映里剪过之后，用它把草稿读回成时间线，并跟项目里现有的决定书比一遍，' +
      '说清「哪几镜被挪了/删了/加长了/换了顺序」。**只有读了才知道人改了什么** —— 不读就重导，' +
      '会把人手工剪的东西冲掉。' +
      'save=true 才把读回的结果写回项目决定书（下次导草稿按新的来）；默认只报不改。',
    params: {
      chapter: '章节 id 或名字',
      dir: '草稿目录。不给就用这一章最近导的那份',
      save: 'true 就把读回的剪辑结果写回项目决定书，默认 false（只看不改）',
    },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const ch = pickChapter(p, a.chapter)
      if (!ch) return bad('找不到这一章')

      const dirs = (p.jianyingDrafts ?? []).filter((d) => d.chapterId === ch.id)
      const dir = String(a.dir ?? '').trim() || dirs.at(-1)?.dir || ''
      if (!dir) return bad('这一章还没导过剪映草稿，没有可读的东西。先 render_film 导一份。')

      const { readDraft } = await import('../jianying/index.js')
      let r
      try {
        r = await readDraft(ctx.projectId, ch.id, dir, { save: a.save === true || a.save === 'true' })
      } catch (e) {
        return bad(`读不了这份草稿：${String(e?.message || e).slice(0, 300)}`)
      }

      const diff = (r.diff ?? []).map((d) => `  - ${d}`)
      const head = diff.length ? `剪映里动过 ${diff.length} 处：` : '剪映里没改动，跟项目里的决定书一致。'
      const saved = r.saved ? '\n已写回项目决定书，下次导草稿按这个来。' : ''
      const warn = r.check?.warns?.length ? `\n要注意：\n- ${r.check.warns.join('\n- ')}` : ''
      const un = r.unmatched?.length ? `\n有 ${r.unmatched.length} 段对不上镜头（可能是剪映里新加的素材）` : ''
      return ok([head, ...diff, `${r.summary ?? ''}${un}${saved}${warn}`].filter(Boolean).join('\n'), {
        dir: r.dir,
        name: r.name,
        diffCount: (r.diff ?? []).length,
        // 注意别用 summary 这个键：ok(summary, extra) 是 { ...extra } 在后，
        // 会把上面拼好的那段人话覆盖掉，工具面板里就只剩一句「24.4s｜视频5/文字9」。
        timeline: r.summary,
        saved: r.saved,
      })
    },
  },
  {
    name: 'relink_draft',
    kind: 'gen',
    label: '草稿素材丢了，把路径接回去',
    desc:
      '剪映打开草稿满屏红框「媒体丢失」时用它。按文件名在项目目录里重新找到素材、改草稿里的路径，' +
      '**时间线一个字节不碰** —— 那是人剪的。' +
      'dryRun=true 只报「能接上几个、接不上几个」不动文件；默认直接改（改前留 .bak）。',
    params: {
      chapter: '章节 id 或名字',
      dir: '草稿目录。不给就用这一章最近导的那份',
      dryRun: 'true 只报告不改，默认 false',
    },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const ch = pickChapter(p, a.chapter)
      if (!ch) return bad('找不到这一章')

      const dirs = (p.jianyingDrafts ?? []).filter((d) => d.chapterId === ch.id)
      const dir = String(a.dir ?? '').trim() || dirs.at(-1)?.dir || ''
      if (!dir) return bad('这一章还没导过剪映草稿，没有可修的。')

      const { relinkDraft } = await import('../jianying/index.js')
      let r
      try {
        r = await relinkDraft(ctx.projectId, dir, { dryRun: a.dryRun === true || a.dryRun === 'true' })
      } catch (e) {
        return bad(`修不了：${String(e?.message || e).slice(0, 300)}`)
      }

      if (!r.changed && !r.missing?.length && !r.ambiguous?.length) {
        return ok('素材路径都是好的，不用修。', { changed: 0 })
      }
      const verb = r.dryRun ? '能接上' : '已接上'
      const rows = [
        r.changed ? `${verb} ${r.changed} 个素材。` : '',
        r.dryRun ? '（这只是预演，文件没动；去掉 dryRun 才真改）' : '',
        r.missing?.length ? `接不上（项目里找不到同名文件）：${r.missing.join('、')}` : '',
        r.ambiguous?.length ? `有歧义（同名文件不止一个，得手工指定）：${r.ambiguous.join('、')}` : '',
      ].filter(Boolean)
      return ok(rows.join('\n'), {
        changed: r.changed,
        dryRun: r.dryRun,
        missing: r.missing ?? [],
        ambiguous: r.ambiguous ?? [],
      })
    },
  },
  {
    name: 'review_film',
    kind: 'gen',
    label: '审片（剪完自己看一眼）',
    desc:
      '拿最近一条成片做两层体检：① 客观（黑场/冻结/静音/爆音，不花钱）② 主观（交界前后抽帧拼图，送视觉模型判有没有剪错、有没有糊、字幕压没压脸）。' +
      '**主观那层要花一次视觉调用。**判不过会告诉你该重出哪几镜。',
    params: {
      chapter: '章节 id 或名字',
      file: '可选，指定某个成片文件（相对项目目录）。不给就用这一章最近一条',
    },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const ch = pickChapter(p, a.chapter)
      if (!ch) return bad('找不到这一章')
      const root = projectPath(ctx.projectId)
      const films = (p.films ?? []).filter((f) => f.chapterId === ch.id)
      const rel = String(a.file ?? '').trim() || films.at(-1)?.file || ''
      if (!rel) {
        // 导的是剪映草稿，就没有 mp4 可审。不能说「没出过成片」——那句话会把人带到错的方向。
        const drafts = (p.jianyingDrafts ?? []).filter((d) => d.chapterId === ch.id)
        if (drafts.length) {
          const d = drafts.at(-1)
          return bad(
            `这一章导的是剪映草稿「${d.name || ''}」（${Math.round(d.seconds || 0)}s），还没有 mp4 可审。` +
              `先在剪映里打开它导出 mp4，再把文件放回这一章的 films/ 目录（或者用 file 参数直接指给它）。`,
          )
        }
        return bad('这一章还没有可审的成片：先用 render_film 导一份剪映草稿，在剪映里导出 mp4 后再审。')
      }
      const abs = path.join(root, rel)

      const shots = chapterShots(p, ch.id)
      const edl = p.edl?.[ch.id] ?? defaultEdl(shots, ch.id)
      const check = validateEdl(edl, shots)
      const tl = check.ok ? layoutTimeline(check.kept, 0.4) : transitionMarks([])

      const rev = await reviewFilm(ctx.projectId, ch.id, abs, {
        timeline: tl,
        onProgress: (e) => ctx.onProgress?.(e),
      })
      await saveReview(ctx.projectId, ch.id, abs, rev)

      const head = { pass: '通过', fix: '要修', unknown: '没判成' }[rev.verdict] ?? rev.verdict
      const fix = rev.fixShots?.length ? `\n建议重出这几镜：${rev.fixShots.join('、')}` : ''
      const notes = rev.notes?.length ? `\n- ${rev.notes.join('\n- ')}` : ''
      const skip = rev.subjective?.skipped ? `\n（主观那层没跑：${rev.subjective.skipped}）` : ''
      return ok(`${head}${fix}${notes}${skip}`, {
        verdict: rev.verdict,
        fixShots: rev.fixShots ?? [],
        notes: rev.notes ?? [],
      })
    },
  },
  /* 收拾项目：删草稿 / 删成片记录（用户 m37418）。都是掉了回不来的，删之前跟人确认。 */
  {
    name: 'delete_draft',
    kind: 'gen',
    label: '删剪映草稿',
    desc: '删掉一份剪映草稿（草稿文件夹整个删掉）。**删之前先跟用户确认是哪一份**；原视频、分镜、配音都不动。dir 从 list_drafts 拿。',
    params: { dir: '草稿文件夹完整路径' },
    run: async (ctx, a) => {
      const dir = String(a.dir || '').trim()
      if (!dir) return bad('要给 dir（先 list_drafts）')
      try {
        const r = await removeDraftWithRecord(ctx.projectId, dir)
        return ok(`草稿删了（还剩 ${r?.left ?? '?'} 份）`, r)
      } catch (e) {
        return bad(`删不了：${e?.message || e}`)
      }
    },
  },
  {
    name: 'delete_film',
    kind: 'gen',
    label: '删成片记录',
    desc: '删掉一条成片记录（连带磁盘上的 mp4）。按 file 精确删或按 index（0 开始）。删之前跟人确认。',
    params: { file: '成片的 file 字段（优先）', index: '或者第几条（0 开始）' },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId)
      const list = p.films || []
      let idx = a.index !== undefined && a.index !== '' && Number.isInteger(Number(a.index)) ? Number(a.index) : -1
      const file = String(a.file || '').trim()
      if (file) idx = list.findIndex((f) => String(f.file || '') === file)
      if (idx < 0) return bad(file ? `没有这条成片：${file}` : '要给 file 或 index')
      try {
        const r = await deleteFilm(ctx.projectId, idx)
        return ok(`成片删了（还剩 ${r.left} 条）`, r)
      } catch (e) {
        return bad(`删不了：${e?.message || e}`)
      }
    },
  },
]

const HYPERFRAMES_TOOLS = [
  {
    name: 'generate_hyperframes', kind: 'plan', label: '生成 HyperFrames 工程',
    desc: '只在当前剪辑路线为 hyperframes 时可用。复用现有 edit_tool.py 的 parse_cut_list，生成 HTML 工程、复制视频/配音/音效素材，随后执行 hyperframes@0.10.46 check --json。若 check 失败，返回第一条 error 原文。',
    params: { chapter: '章节 id 或名字' },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId), ch = pickChapter(p, a.chapter)
      if (!ch) return bad('找不到这一章')
      if (editRouteOf(p, ch) !== 'hyperframes') return bad('本章当前是剪映草稿路线，HyperFrames 工具不可用')
      try {
        const root = projectPath(ctx.projectId)
        const built = await generateHyperframes(root, ch, { width: Number(p.videoWidth) || (p.aspectRatio === '16:9' ? 1920 : 1080), height: Number(p.videoHeight) || (p.aspectRatio === '16:9' ? 1080 : 1920), onProgress: (e) => ctx.onProgress?.(e), signal: ctx.signal })
        const check = await checkHyperframes(root, ch, { onProgress: (e) => ctx.onProgress?.(e), signal: ctx.signal })
        if (!check.ok) return bad('HyperFrames check 失败：' + String(check.errors?.[0] || '未知错误'), { firstError: check.errors?.[0] || '', check, projectDir: built.projectDir })
        return ok('HyperFrames 工程已生成并通过 check：' + built.projectDir, { projectDir: built.projectDir, cutList: built.cutList, outputDir: built.outputDir, width: built.width, height: built.height, duration: built.duration })
      } catch (e) { return bad('HyperFrames 工程生成失败：' + String(e?.message || e).split(/\r?\n/)[0], { code: e?.code || '' }) }
    },
  },
  {
    name: 'render_hyperframes', kind: 'gen', label: '渲染 HyperFrames MP4',
    desc: '执行 hyperframes@0.10.46 check --json，只有通过后才 render。通过后输出到 剧集/<EP>/制作成果/成片/EPxxx_hyperframes_<quality>.mp4，剪映草稿目录完全独立。缺少 npx、Chrome 或 check 失败时把具体错误原文交回导演。',
    params: { chapter: '章节 id 或名字', quality: 'draft 或 delivery，默认 draft', fps: '默认使用剪辑单帧率' },
    run: async (ctx, a) => {
      const p = await readProject(ctx.projectId), ch = pickChapter(p, a.chapter)
      if (!ch) return bad('找不到这一章')
      if (editRouteOf(p, ch) !== 'hyperframes') return bad('本章当前是剪映草稿路线，HyperFrames 工具不可用')
      const root = projectPath(ctx.projectId), paths = episodePaths(root, ch), quality = a.quality === 'delivery' ? 'delivery' : 'draft'
      try {
        try { await fs.access(path.join(paths.projectDir, 'index.html')) } catch { await generateHyperframes(root, ch, { width: Number(p.videoWidth) || (p.aspectRatio === '16:9' ? 1920 : 1080), height: Number(p.videoHeight) || (p.aspectRatio === '16:9' ? 1080 : 1920), onProgress: (e) => ctx.onProgress?.(e), signal: ctx.signal }) }
        const check = await checkHyperframes(root, ch, { onProgress: (e) => ctx.onProgress?.(e), signal: ctx.signal })
        if (!check.ok) return bad('HyperFrames check 失败：' + String(check.firstError || check.errors?.[0] || '未知错误'), { firstError: check.firstError || check.errors?.[0] || '', code: check.code || '', check })
        const result = await renderHyperframes(root, ch, { quality, fps: Number(a.fps) || 0, onProgress: (e) => ctx.onProgress?.(e), signal: ctx.signal })
        const relative = path.relative(root, result.out).split(path.sep).join('/')
        p.films = Array.isArray(p.films) ? p.films : []
        p.films.push({ file: relative, backend: 'hyperframes', chapterId: ch.id, seconds: Number(result.duration) || 0, shots: Number(result.parsed?.cuts?.length) || 0, at: new Date().toISOString() })
        await writeProject(p)
        return ok('HyperFrames ' + quality + ' 成片已完成：' + result.out, { ...result, file: relative })
      } catch (e) { return bad('HyperFrames 渲染失败：' + String(e?.message || e).split(/\r?\n/)[0], { code: e?.code || '' }) }
    },
  },
]

export const EDITOR_TOOLS = [...READ_TOOLS, ...PLAN_TOOLS, ...GEN_TOOLS, ...HYPERFRAMES_TOOLS, ...NET_TOOLS, ...TIMELINE_TOOLS]
const JIANYING_ONLY_TOOLS = new Set(['render_film', 'preview_film', 'read_draft', 'relink_draft', 'list_drafts', 'delete_draft'])
// 内嵌剪辑台路线只留 timeline_* + 少量只读上下文（章节/读数/节拍），
// 连 write_edl / review_film / 删成片这些线外工具也不给，避免 Agent 走岔。
const TIMELINE_ROUTE_EXTRA = new Set(['list_chapters', 'read_edits', 'media_beats'])

const BY_NAME = new Map(EDITOR_TOOLS.map((t) => [t.name, t]))

export function editorTool(name, editRoute = 'jianying') {
  const tool = BY_NAME.get(String(name)) || null
  if (!tool) return null
  if (editRoute === 'hyperframes' && JIANYING_ONLY_TOOLS.has(tool.name)) return null
  if (editRoute === 'timeline' && !tool.name.startsWith('timeline_') && !TIMELINE_ROUTE_EXTRA.has(tool.name)) return null
  if (editRoute !== 'hyperframes' && HYPERFRAMES_TOOLS.some((item) => item.name === tool.name)) return null
  return tool
}

/** 给界面用：只要名字和标签。 */
export function editorToolList(editRoute = 'jianying') {
  return EDITOR_TOOLS.filter((t) => editorTool(t.name, editRoute)).map((t) => ({ name: t.name, kind: t.kind, label: t.label }))
}

/** 写成给模型看的说明书。只写 name/kind/desc/params —— run 是代码，模型不需要看。 */
export function editorCatalog(editRoute = 'jianying') {
  return EDITOR_TOOLS.filter((t) => editorTool(t.name, editRoute)).map((t) => {
    const ps = Object.entries(t.params || {})
      .map(([k, v]) => `    - ${k}：${v}`)
      .join('\n')
    return `- ${t.name}（${t.kind}）${t.label}\n  ${t.desc}${ps ? `\n  参数：\n${ps}` : '\n  参数：无'}`
  }).join('\n\n')
}
