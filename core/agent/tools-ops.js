/**
 * 「操作」这一套工具：项目、角色、章节、设置、本地服务、导出、跨项目。
 *
 * 为什么单独一个文件：
 *   这批工具**两个模式都要有**（制作 Agent 与写作 Agent 都得能建项目、加角色、
 *   改设置），但它跟「写卡里的字」（READ/WRITE 那两张表）是两回事 ——
 *   那两张表动的是项目内容，这张表动的是**这个软件本身**。
 *   混在 WRITE_TOOLS 里会让「改一句话」和「删一个项目」在模型眼里同级。
 *
 * 与维护者的关系：
 *   维护者的表里也有这批（维护者要能建项目、改设置）。
 *   但维护者**多**一张 filesystem / 插件正文 / 预设的表（tools-fs.js），
 *   那张表制作与写作 Agent 一个都看不到。
 *
 * 安全边界（用户 m03544 定的）：
 *   · 「预设」不在这张表里 —— 它只在维护者那张表里，且只能改非通用预设。
 *   · 删除类一律 kind='write'，step 模式会停下等人点头。
 */
import path from 'node:path'
import { BrowserWindow } from 'electron'
import {
  loadConfig,
  patchConfig,
  resetConfig,
  listProjects,
  readProject,
  writeProject,
  patchProject,
  createProject,
  trashProject,
  projectFile,
  projectsRoot,
  getProjectRoot,
} from '../store.js'
import { normalizeCharacter, normalizeProject } from '../cards.js'
import { deleteCharacters, deleteChapters } from '../project-flow.js'
import { exportManuscript, addChapter } from '../manuscript.js'
import { writeCharacters } from '../novel-fs.js'
import { assertChapterName, CHAPTER_ORDER_NOTE } from '../chapter-identity.js'
import { listServices, startService, stopService, startAll, stopAll } from '../local-services.js'

const ok = (summary, extra = {}) => ({ ok: true, summary, ...extra })
const bad = (summary, extra = {}) => ({ ok: false, summary, ...extra })

const clip = (s, n = 240) => {
  const t = String(s ?? '').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

/** 项目目录（用来给导出、跑命令当默认 cwd）。 */
function dirOf(id) {
  try {
    return path.dirname(projectFile(id))
  } catch {
    return projectsRoot()
  }
}

/** 名字/id 都能找到角色 —— 跟 tools.js 里 findChar 是同一套判据，但不 import 它（会循环依赖）。 */
function findChar(p, key) {
  const k = String(key ?? '').trim()
  if (!k) return null
  const list = Array.isArray(p?.characters) ? p.characters : []
  return (
    list.find((c) => String(c.id) === k) ||
    list.find((c) => String(c.name) === k) ||
    list.find((c) => Array.isArray(c.aliases) && c.aliases.some((a) => String(a) === k)) ||
    null
  )
}

/** 密钥类字段在回读时打码 —— 模型不需要看见真 key，看见了还会写进上下文。 */
const SECRET_KEY = /key|token|secret|pass|auth/i
/**
 * 从 patch 里摘掉「看起来是 read_settings 打码值」的字段。
 *
 * read_settings 会把 key 显示成 `sk-***（已填，共 25 位）`。模型很容易
 * 读到什么就写回什么，那样真 key 会被这串打码文本顶掉 —— 而且用户
 * 下次打开设置页只会看到一个坏掉的 key，根本不知道发生过什么。
 * 判据取得很窄：只有「带 ***（已填」这个签名才算，正常 key 不会被误杀。
 */
const MASK_SIG = /\*\*\*（已填/

function scrubMasked(obj, depth = 0, hit = []) {
  if (depth > 6 || obj === null || typeof obj !== 'object') return hit
  for (const [k, val] of Object.entries(obj)) {
    if (typeof val === 'string' && MASK_SIG.test(val)) {
      delete obj[k]
      hit.push(k)
    } else if (val && typeof val === 'object') {
      scrubMasked(val, depth + 1, hit)
    }
  }
  return hit
}

function mask(v, depth = 0) {
  if (depth > 6 || v === null || typeof v !== 'object') return v
  if (Array.isArray(v)) return v.map((x) => mask(x, depth + 1))
  const out = {}
  for (const [k, val] of Object.entries(v)) {
    if (SECRET_KEY.test(k) && typeof val === 'string' && val) {
      out[k] = `${val.slice(0, 3)}***（已填，共 ${val.length} 位）`
    } else {
      out[k] = mask(val, depth + 1)
    }
  }
  return out
}

/**
 * 把界面切到某个项目。
 *
 * 没有专门的 IPC 可用（这条路径是从 core 出发的），所以直接照 main.js 里
 * handle('main:focus') 的做法发同一条推送 —— 渲染端的 onFocusTarget 会
 * openProject() 并定位。窗口都关了就当没事（不算失败）。
 */
function focusProject(id, target = {}) {
  let sent = 0
  try {
    for (const w of BrowserWindow.getAllWindows()) {
      if (w.isDestroyed()) continue
      try {
        w.webContents.send('main:focusTarget', { projectId: id, ...target })
        sent += 1
      } catch {
        /* 这一个没了，其余照发 */
      }
    }
  } catch {
    /* electron 不可用（比如探针里跑的假 app） */
  }
  return sent
}

export const OPS_TOOLS = [
  {
    name: 'list_projects',
    kind: 'read',
    label: '列出所有项目',
    desc: '把这个软件里登记过的全部项目列出来（短剧 + 小说），带 id、标题、模式、根目录、最后更新时间。要操作别的项目、或者用户问「我一共有几本书」时先用它。',
    params: { mode: '只看某一类：drama / novel，不填就是全部' },
    run: async (ctx, a) => {
      try {
        const want = String(a?.mode ?? '').trim()
        const all = listProjects()
        const list = (want ? all.filter((p) => p.mode === want) : all).map((p) => ({
          id: p.id,
          title: p.title,
          mode: p.mode,
          stage: p.stage,
          chapters: p.chapterCount,
          shots: p.shotCount,
          root: p.root || '（书库默认目录）',
          rootAlive: p.rootAlive !== false,
          updatedAt: p.updatedAt,
        }))
        if (!list.length) return bad('一个项目都没有。')
        const cur = ctx?.projectId ? `\n当前打开的是：${ctx.projectId}` : ''
        return ok(`共 ${list.length} 个项目${cur}`, { projects: list })
      } catch (e) {
        return bad(`列不出来：${e?.message || e}`)
      }
    },
  },
  {
    name: 'create_project',
    kind: 'write',
    label: '新建项目',
    desc: '新建一本书。mode=drama 是短剧（有分镜、出图出片），mode=novel 是小说（只有正文与大纲）。root 是这本书的文件夹；**不要填书库根本身或它的上级**，软件会拒（那样删这本书会连带删掉别的书）。不填 root 就用书库默认目录。建完返回 id，之后用 open_project 让界面切过去。',
    params: {
      title: '书名/剧名',
      mode: 'drama 或 novel，默认 drama',
      root: '这本书放哪个文件夹（绝对路径），不填走默认',
      duration: '每集目标时长（秒），默认 120',
      aspectRatio: '画幅，默认 16:9',
      style: '画风键，默认 cel',
      idea: '一句话想法，会写进项目里当初始设定',
      chapters: '先建几章，默认 1（建完再逐章补，不用给章节对象）',
    },
    run: async (ctx, a) => {
      const title = String(a?.title ?? '').trim()
      if (!title) return bad('要给 title（书名）')
      try {
        const p = createProject({
          title,
          mode: String(a?.mode ?? 'drama').trim() === 'novel' ? 'novel' : 'drama',
          root: String(a?.root ?? '').trim(),
          duration: Number(a?.duration) || 120,
          aspectRatio: String(a?.aspectRatio ?? '16:9').trim() || '16:9',
          style: String(a?.style ?? 'cel').trim() || 'cel',
          idea: String(a?.idea ?? ''),
        })
        // createProject 的 chapters 是章节对象数组，不是数量 —— 想要几章就建完再补。
        // 多补的章不删：万一补到一半失败，至少书是能打开的。
        const want = Math.max(1, Math.min(200, Number(a?.chapters) || 1))
        const added = []
        for (let i = 1; i < want; i += 1) {
          try {
            const ch = await addChapter(p.id, { name: '' })
            added.push(ch.id)
          } catch { break }
        }
        return ok(
          `已建「${p.title}」（${p.id}，${p.mode === 'novel' ? '小说' : '短剧'}，${1 + added.length} 章）`,
          { projectId: p.id, root: getProjectRoot(p.id) || '（默认目录）' }
        )
      } catch (e) {
        return bad(`建不了：${e?.message || e}`)
      }
    },
  },
  {
    name: 'open_project',
    kind: 'write',
    label: '切到另一个项目',
    desc: '把界面切到指定的项目（id 或标题都行）。切完你这一轮还在原项目里跑 —— 需要在新项目里干活时，让用户再发一句。只是「让界面过去」，不改任何数据。',
    params: { project: '项目 id 或标题' },
    run: async (ctx, a) => {
      const key = String(a?.project ?? '').trim()
      if (!key) return bad('要给 project（id 或标题）')
      const all = listProjects()
      const hit = all.find((p) => p.id === key) || all.find((p) => p.title === key)
      if (!hit) {
        const near = all.filter((p) => p.title.includes(key) || p.id.includes(key)).map((p) => `${p.id}（${p.title}）`)
        return bad(`没有这个项目：${key}${near.length ? `。是不是：${near.join(' / ')}` : ''}`)
      }
      const n = focusProject(hit.id)
      return ok(`已切到「${hit.title}」（${hit.id}）${n ? '' : '，但界面没在跑（窗口都关了）'}`, { projectId: hit.id })
    },
  },
  {
    name: 'update_project',
    kind: 'write',
    label: '改项目元信息',
    desc: '改项目的顶层字段：title（书名）、author、aspectRatio、style、duration、idea、stage、mode。深合并，只写你给的那几个键。**改 mode 会让另一套工具表接管**，非必要别动。',
    params: { project: '项目 id，不填就是当前项目', patch: '要改的字段对象' },
    run: async (ctx, a) => {
      const id = String(a?.project ?? a?.id ?? '').trim() || ctx?.projectId
      if (!id) return bad('没有项目 id')
      // 容错：模型经常忘了包一层 patch，直接把字段摊在顶层。
      // 顶层除了 project/id 之外还有别的键，就当 patch 用 —— 报「要给 patch 对象」
      // 只会让它下一轮把同样的参数再发一次。
      let patch = a?.patch
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        const rest = { ...(a || {}) }
        delete rest.project
        delete rest.id
        patch = Object.keys(rest).length ? rest : null
      }
      if (!patch) return bad('要给 patch 对象（或者把要改的字段直接写在参数里）')
      try {
        const p = await patchProject(id, patch)
        return ok(`已改「${p.title}」：${Object.keys(patch).join('、')}`)
      } catch (e) {
        return bad(`改不了：${e?.message || e}`)
      }
    },
  },
  {
    name: 'delete_project',
    kind: 'write',
    label: '把项目挪进回收站',
    desc: '把一个项目挪进书架的回收站（还能还原，不是真删）。软件会拒绝两种危险情况：这个「项目」其实是书库根本身；或者它那个文件夹里还躺着别的书。**动手前先跟用户确认删的是哪一本**。',
    params: { project: '项目 id 或标题', confirm: '必须写 true，表示你确实要删' },
    run: async (ctx, a) => {
      if (a?.confirm !== true) return bad('要删项目必须传 confirm: true —— 先跟用户确认过再传。')
      const key = String(a?.project ?? '').trim()
      if (!key) return bad('要给 project（id 或标题）')
      const all = listProjects()
      const hit = all.find((p) => p.id === key) || all.find((p) => p.title === key)
      if (!hit) return bad(`没有这个项目：${key}`)
      if (hit.id === ctx?.projectId) return bad('不能删你正在干活的那个项目 —— 让用户先切到别的项目再删。')
      try {
        const r = trashProject(hit.id)
        if (!r?.ok) return bad(`挪不进回收站：${r?.error || '未知原因'}`)
        return ok(`已把「${hit.title}」（${hit.id}）挪进回收站，需要时能从书架左栏的回收站还原`)
      } catch (e) {
        return bad(`删不了：${e?.message || e}`)
      }
    },
  },
  {
    name: 'read_other_project',
    kind: 'read',
    label: '读另一个项目',
    desc: '读**别的**项目的内容（跨项目）。默认只给摘要（标题、模式、章节、角色名、镜头数）；要具体某一章/某个角色的卡就填 what。用来「参考一下我那本书里怎么写的」。',
    params: { project: '项目 id 或标题', what: 'chapter:<章id> 读那一章正文；character:<名字> 读那张角色卡；不填给摘要' },
    run: async (ctx, a) => {
      const key = String(a?.project ?? a?.id ?? a?.title ?? '').trim()
      if (!key) return bad('要给 project（id 或标题）')
      const all = listProjects()
      const hit = all.find((p) => p.id === key) || all.find((p) => p.title === key)
      if (!hit) return bad(`没有这个项目：${key}`)
      try {
        const p = await readProject(hit.id)
        const what = String(a?.what ?? '').trim()
        if (what.startsWith('chapter:')) {
          const cid = what.slice(8).trim()
          const ch = (p.chapters ?? []).find((c) => c.id === cid || c.name === cid)
          if (!ch) return bad(`「${hit.title}」里没有这一章：${cid}`)
          const text = await exportManuscript(hit.id).catch(() => null)
          const one = text?.chapters?.find((c) => c.id === ch.id)
          return ok(`「${hit.title}」的《${ch.name}》`, { chapter: { id: ch.id, name: ch.name, text: clip(one?.text || ch.text || '', 6000) } })
        }
        if (what.startsWith('character:')) {
          const cname = what.slice(10).trim()
          const c = findChar(p, cname)
          if (!c) return bad(`「${hit.title}」里没有这个角色：${cname}`)
          return ok(`「${hit.title}」的角色「${c.name}」`, { character: c })
        }
        return ok(`「${p.title}」（${p.id}，${p.mode === 'novel' ? '小说' : '短剧'}）`, {
          overview: {
            title: p.title,
            mode: p.mode,
            stage: p.stage,
            chapters: (p.chapters ?? []).map((c) => `${c.id} ${c.name}`),
            characters: (p.characters ?? []).map((c) => `${c.id} ${c.name}`),
            shots: (p.shots ?? []).length,
            root: getProjectRoot(p.id) || '（默认目录）',
          },
        })
      } catch (e) {
        return bad(`读不了：${e?.message || e}`)
      }
    },
  },
  {
    name: 'patch_other_project',
    kind: 'write',
    label: '改另一个项目',
    desc: '跨项目写：改**别的**项目的顶层字段（title / stage / idea 之类）。只能改元信息，不能替它写正文或分镜 —— 那种活要在那个项目里干。动手前跟用户说清改哪本、改什么。',
    params: { project: '项目 id 或标题', patch: '要改的字段对象' },
    run: async (ctx, a) => {
      const key = String(a?.project ?? a?.id ?? '').trim()
      if (!key) return bad('要给 project（id 或标题）')
      let patch = a?.patch
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        const rest = { ...(a || {}) }
        delete rest.project
        delete rest.id
        // title 是合法的 patch 字段，不能当标识符删掉
        patch = Object.keys(rest).length ? rest : null
      }
      if (!patch) return bad('要给 patch 对象（或者把要改的字段直接写在参数里）')
      const all = listProjects()
      const hit = all.find((p) => p.id === key) || all.find((p) => p.title === key)
      if (!hit) return bad(`没有这个项目：${key}`)
      const banned = Object.keys(patch).filter((k) => ['shots', 'characters', 'chapters'].includes(k))
      if (banned.length) return bad(`跨项目不能改 ${banned.join('、')} —— 那些是那个项目的正文结构，要在它自己的项目里改。`)
      try {
        const p = await patchProject(hit.id, patch)
        return ok(`已改「${p.title}」：${Object.keys(patch).join('、')}`)
      } catch (e) {
        return bad(`改不了：${e?.message || e}`)
      }
    },
  },
  {
    name: 'new_chapter',
    kind: 'text',
    label: '加一章',
    desc: '给项目加一章（短剧的一集 / 小说的一章）。after 填某一章之后插，不填就追加到最后。返回稳定 ID、实际位置和前后章节。' + CHAPTER_ORDER_NOTE,
    params: { name: '章名，不填自动编号', after: '插在哪一章之后（章 id），不填追加', volume: '第几卷，默认 0' },
    run: async (ctx, a) => {
      try {
        const ch = await addChapter(ctx.projectId, {
          name: String(a?.name ?? '').trim(),
          afterId: String(a?.after ?? '').trim(),
          volume: Number(a?.volume) || 0,
        })
        return ok(`加了《${ch.name}》（${ch.id}），实际第 ${ch.position} 位；前章 ${ch.previousId || '无'}，后章 ${ch.nextId || '无'}`, { chapterId: ch.id, chapter: ch, orderNote: CHAPTER_ORDER_NOTE })
      } catch (e) {
        return bad(`加不了：${e?.message || e}`)
      }
    },
  },
  {
    name: 'delete_chapter',
    kind: 'write',
    label: '删一章',
    desc: '删掉一章，连带其分镜与分镜产物；至少留一章。先 list_chapters/list_manuscript 读取当前完整章名，expectedName 必须与实际章名完全一致；ID 不是章序，排序疑问先核对位置。是否询问用户由当前审批模式决定。',
    params: { chapter: '章 id 或完整章名', expectedName: '必填：最新列表中的完整章名，用于删除前核对', confirm: '必须写 true' },
    run: async (ctx, a) => {
      if (a?.confirm !== true) return bad('要删章节必须传 confirm: true；先读取当前章名并传 expectedName 核对。')
      const key = String(a?.chapter ?? '').trim()
      if (!key) return bad('要给 chapter')
      const p = await readProject(ctx.projectId)
      const exactId = (p.chapters ?? []).find((c) => c.id === key)
      const matches = (p.chapters ?? []).filter((c) => c.name === key)
      if (!exactId && matches.length > 1) return bad('章名重复，请列章节后使用明确的 chapter ID。')
      const ch = exactId || matches[0]
      if (!ch) return bad(`没有这一章：${key}`)
      if ((p.chapters ?? []).length <= 1) return bad('只剩一章了，删完就没地方落脚 —— 先加一章再删。')
      try {
        assertChapterName(ch, a?.expectedName)
        const r = await deleteChapters(ctx.projectId, [ch.id], { expectedNames: { [ch.id]: a.expectedName } })
        return ok(`删了《${ch.name}》（连带 ${r.removedShots} 个分镜）`)
      } catch (e) {
        return bad(`删不了：${e?.message || e}`)
      }
    },
  },
  {
    name: 'new_character',
    kind: 'text',
    label: '加一个角色',
    desc: '新建一张角色卡。最少给 name；想让它出图好看就顺手给 faceEn（脸）/ lookEn（体型）/ formDeltaEn（服装），**出图真正吃的是英文那几个字段**。返回分配到的 id（CH01 这种）。',
    params: {
      name: '角色名',
      patch: '可选的其它字段对象（faceEn / lookEn / formDeltaEn / personality / voiceProfile 等）',
    },
    run: async (ctx, a) => {
      const name = String(a?.name ?? '').trim()
      if (!name) return bad('要给 name')
      const patch = a?.patch && typeof a.patch === 'object' && !Array.isArray(a.patch) ? a.patch : {}
      try {
        const p = await readProject(ctx.projectId)
        const list = Array.isArray(p.characters) ? p.characters : []
        if (findChar(p, name)) return bad(`已经有「${name}」了 —— 用 write_character 改它，别新建一张同名的。`)
        const ch = normalizeCharacter({ ...patch, name }, list.length)
        ch.id = ch.id || `CH${String(list.length + 1).padStart(2, '0')}`
        list.push(ch)
        p.characters = list
        await writeProject(normalizeProject(p))
        // 小说模式的角色镜像 角色/<名>/角色卡.md 同步建出来
        if ((ctx?.mode || p.mode) === 'novel') {
          try {
            const p2 = await readProject(ctx.projectId)
            writeCharacters(ctx.projectId, p2.characters ?? [])
          } catch (e) {
            console.error('[new_character] 同步角色镜像失败', e?.message || e)
          }
        }
        return ok(`加了角色「${ch.name}」（${ch.id}）`, { characterId: ch.id })
      } catch (e) {
        return bad(`加不了：${e?.message || e}`)
      }
    },
  },
  {
    name: 'delete_character',
    kind: 'write',
    label: '删角色',
    desc: '删掉角色卡。可以一次删多个（逗号分隔）。同名多形态时，只有当这个名字一张卡都不剩，才会把分镜上的引用一起清掉。删之前跟用户确认。',
    params: { characters: '角色名或 id，多个用逗号分隔', confirm: '必须写 true' },
    run: async (ctx, a) => {
      if (a?.confirm !== true) return bad('要删角色必须传 confirm: true —— 先跟用户确认删的是谁。')
      const raw = String(a?.characters ?? a?.character ?? '').trim()
      if (!raw) return bad('要给 characters')
      const p = await readProject(ctx.projectId)
      const ids = []
      const miss = []
      for (const one of raw.split(/[,，、\s]+/).filter(Boolean)) {
        const c = findChar(p, one)
        if (c) ids.push(c.id)
        else miss.push(one)
      }
      if (!ids.length) return bad(`一个都没找到：${miss.join('、')}`)
      try {
        const r = await deleteCharacters(ctx.projectId, ids)
        // 小说模式：镜像目录里被删角色的 角色/<名>/角色卡.md 一并清掉
        if ((ctx?.mode || p.mode) === 'novel') {
          try {
            const p2 = await readProject(ctx.projectId)
            writeCharacters(ctx.projectId, p2.characters ?? [])
          } catch (e) {
            console.error('[delete_character] 同步角色镜像失败', e?.message || e)
          }
        }
        return ok(`删了 ${r.removed} 张卡：${(r.names || []).join('、')}${miss.length ? `（没找到：${miss.join('、')}）` : ''}`)
      } catch (e) {
        return bad(`删不了：${e?.message || e}`)
      }
    },
  },
  {
    name: 'read_settings',
    kind: 'read',
    label: '读软件设置',
    desc: '读这个软件的配置（模型通道、出图/出视频/配音通道、MCP、画幅、输出目录等）。**密钥类字段会打码**，只能看到「已填、多少位」，拿不到真 key。要查「现在用的是哪个模型」「出图走哪条通道」就用它。',
    params: { group: '只看某一组：llm / image / video / tts / mcp，不填给全部' },
    run: async (ctx, a) => {
      try {
        const cfg = loadConfig()
        const g = String(a?.group ?? '').trim()
        const body = g && cfg[g] !== undefined ? { [g]: cfg[g] } : cfg
        return ok(g ? `设置里的 ${g}` : '全部设置', { settings: mask(body) })
      } catch (e) {
        return bad(`读不了：${e?.message || e}`)
      }
    },
  },
  {
    name: 'write_settings',
    kind: 'write',
    label: '改软件设置',
    desc: '改软件配置（深合并，只动你给的键）。比如把 image.active 换一条通道、改输出目录、开关 MCP。**改 llm 的通道/模型会让下一轮换模型**，非必要别动；要填 API key 就把 key 原样写进去。改完返回改了哪些键。',
    params: { patch: '要合并进配置的对象', reset: '写 true 就恢复出厂设置（会丢掉全部已填的 key），慎用' },
    run: async (ctx, a) => {
      if (a?.reset === true) {
        try {
          resetConfig()
          return ok('已恢复出厂设置（所有已填的 key 都清掉了）')
        } catch (e) {
          return bad(`重置失败：${e?.message || e}`)
        }
      }
      const patch = a?.patch
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return bad('要给 patch 对象')
      // read_settings 里的 key 是打过码的（sk-***（已填，共 25 位））。
      // 模型很可能「读到什么就写回什么」，那样真 key 会被这串打码文本顶掉。
      // 所以凡是长得像打码值的，一律从 patch 里摘掉，不写。
      const scrubbed = scrubMasked(patch)
      if (scrubbed.length) {
        if (!Object.keys(patch).length) {
          return bad(`你给的这些值都是 read_settings 打码后的样子（${scrubbed.join('、')}），写回去会把真 key 冲掉。要换 key 请让用户把新 key 原样给你。`)
        }
      }
      // 顶层键必须是真的设置项 —— 否则打错一个字就悄悄写进配置，
      // 用户下次打开设置页看不到它，它却一直在那儿。
      const known = new Set(Object.keys(loadConfig() || {}))
      const unknown = Object.keys(patch).filter((k) => !known.has(k))
      if (unknown.length) {
        return bad(
          `配置里没有这些键：${unknown.join('、')}。先用 read_settings 看一眼有哪些组（llm / image / video / tts / mcp …），别自己编键名。`
        )
      }
      try {
        patchConfig(patch)
        const note = scrubbed.length ? `（${scrubbed.join('、')} 是打码值，已跳过没写 —— 真 key 还在）` : ''
        return ok(`已改设置：${Object.keys(patch).join('、')}${note}`, { skipped: scrubbed })
      } catch (e) {
        return bad(`改不了：${e?.message || e}`)
      }
    },
  },
  {
    name: 'list_services',
    kind: 'read',
    label: '看本地服务',
    desc: '列出这台机器上的本地模型服务（ComfyUI、Ollama 之类）和它们现在通不通。要出图出片前先用它确认后端活着。',
    params: {},
    run: async () => {
      try {
        const list = await listServices()
        const up = list.filter((s) => s.online).length
        return ok(`${list.length} 个服务，${up} 个在线`, {
          services: list.map((s) => ({
            id: s.id,
            label: s.label,
            port: s.port,
            online: Boolean(s.online),
            starting: Boolean(s.starting),
            cloud: Boolean(s.cloud),
            startable: Boolean(s.startable),
            detail: clip(s.detail, 200),
          })),
        })
      } catch (e) {
        return bad(`列不出来：${e?.message || e}`)
      }
    },
  },
  {
    name: 'service_control',
    kind: 'write',
    label: '启停本地服务',
    desc: '起/停本地模型服务。action=start|stop 要配合 service（服务 id）；start_all / stop_all 一把全起或全停。起服务可能要等几十秒到几分钟，**别在用户没要求的时候自己去拉**。',
    params: {
      action: 'start / stop / start_all / stop_all',
      service: '服务 id（start / stop 时要）',
      waitMs: '等它起来的毫秒数，默认 180000',
    },
    run: async (ctx, a) => {
      const act = String(a?.action ?? '').trim()
      const id = String(a?.service ?? '').trim()
      const waitMs = Number(a?.waitMs) || 180000
      try {
        if (act === 'start_all') {
          await startAll({ waitMs })
          return ok('已把全部本地服务拉起来')
        }
        if (act === 'stop_all') {
          await stopAll()
          return ok('已停掉全部本地服务')
        }
        if (act === 'start' || act === 'stop') {
          if (!id) return bad('要给 service（服务 id）')
          if (act === 'start') {
            await startService(id, { waitMs })
            return ok(`已启动 ${id}`)
          }
          await stopService(id)
          return ok(`已停止 ${id}`)
        }
        return bad(`不认识的 action：${act}（只能 start / stop / start_all / stop_all）`)
      } catch (e) {
        return bad(`${act} 失败：${e?.message || e}`)
      }
    },
  },
  {
    name: 'export_manuscript',
    kind: 'write',
    label: '导出正文',
    desc: '把整本的正文导出成一个 txt 文件（按章拼好，带章名）。落在项目文件夹下的 导出/ 里，返回绝对路径。短剧模式也有用 —— 用户常要「把台词本导出来看看」。',
    params: { name: '文件名（不含扩展名），不填用书名' },
    run: async (ctx, a) => {
      try {
        const p = await readProject(ctx.projectId)
        const data = await exportManuscript(ctx.projectId)
        const dir = path.join(dirOf(ctx.projectId), '导出')
        const fs = await import('node:fs/promises')
        await fs.mkdir(dir, { recursive: true })
        const safe = String(a?.name ?? p.title ?? '正文').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || '正文'
        const file = path.join(dir, `${safe}.txt`)
        const body = (data.chapters || [])
          .map((c) => `\n\n===== ${c.name} =====\n\n${c.text || ''}`)
          .join('')
          .trim()
        await fs.writeFile(file, `${data.title || p.title}\n${body}\n`, 'utf8')
        return ok(`已导出 ${data.chars || 0} 字到 ${file}`, { file, chars: data.chars || 0, chapters: (data.chapters || []).length })
      } catch (e) {
        return bad(`导出失败：${e?.message || e}`)
      }
    },
  },
]
