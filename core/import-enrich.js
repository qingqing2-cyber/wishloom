/**
 * 导入之后的「补料」：章纲、角色。
 *
 * 为什么是导入之后单独跑一步，而不是建书时顺手做完：
 *   - 章纲是纯本地活（读正文第一段当摘要），秒级，失败也不影响书；
 *   - 角色要调一次模型，慢、要钱、可能失败，不该拴在建书上 ——
 *     建书失败一次人会重来，那才是真的贵。
 * 所以这里是两个独立函数，main 里各给人一个结果，谁坏都不拖累另一个。
 */
import path from 'node:path'
import * as store from './store.js'
import * as manuscript from './manuscript.js'
import * as novelDoc from './novel-doc.js'
import * as novelFs from './novel-fs.js'
import * as promptLoader from './prompt-loader.js'
import * as llm from './llm.js'

/** 摘要取多长：一句话能认人就行，长了章纲列表会变成第二份正文。 */
const DIGEST_CHARS = 110

function firstPara(text) {
  const paras = String(text || '')
    .split(/\r?\n\s*\r?\n/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
  return paras[0] || ''
}

/**
 * 给每一章补一条章纲。
 *
 * 已有同名条目就跳过 —— 人可能已经写过章纲了，重跑一次不该把它冲掉。
 * 摘要是「正文第一段前 110 字」：认得出这一章讲什么，又不是正文的复读。
 */
export function makeChapterOutlines(projectId, { onProgress } = {}) {
  const p = store.readProject(projectId)
  const chapters = Array.isArray(p.chapters) ? p.chapters : []
  if (!chapters.length) return { added: 0, skipped: 0, items: [] }

  const doc = novelDoc.readDoc(projectId)
  const existing = new Set(
    (doc?.outline?.chapter || []).map((x) => String(x.title || '').trim()).filter(Boolean),
  )

  const added = []
  let skipped = 0
  const total = chapters.length
  onProgress?.({ phase: 'import', stage: 'outline', index: 0, total, message: `正在补章纲：0/${total}…` })
  for (const ch of chapters) {
    if (added.length && added.length % 5 === 0) {
      onProgress?.({ phase: 'import', stage: 'outline', index: added.length, total, message: `正在补章纲：${added.length}/${total}…` })
    }
    const title = String(ch.name || '').trim() || String(ch.id || '')
    if (existing.has(title)) {
      skipped++
      continue
    }
    const text = manuscript.readChapterText(projectId, ch.id)
    const head = firstPara(text)
    const digest = head ? head.slice(0, DIGEST_CHARS) : ''
    const item = novelDoc.addEntry(projectId, 'outline', 'chapter', {
      title,
      body: digest ? `${digest}${head.length > DIGEST_CHARS ? '…' : ''}` : '',
    })
    existing.add(title)
    added.push({ id: item.id, title })
  }
  return { added: added.length, skipped, items: added }
}

/** 采样：前几章 + 最后两章。只给「开头怎么立人、结尾怎么收」这两头，比全书均匀抽样更能认出主角。 */
function sampleForCharacters(projectId, { head = 6, each = 2200, maxChars = 18000 } = {}) {
  const p = store.readProject(projectId)
  const chapters = (p.chapters || []).filter((c) => (Number(c.chars) || 0) > 0)
  if (!chapters.length) return { text: '', used: 0 }
  const picks = []
  for (const c of chapters.slice(0, head)) picks.push(c)
  if (chapters.length > head + 2) {
    for (const c of chapters.slice(-2)) if (!picks.includes(c)) picks.push(c)
  }
  const parts = []
  let used = 0
  for (const c of picks) {
    const text = manuscript.readChapterText(projectId, c.id).slice(0, each)
    if (!text.trim()) continue
    const seg = `【${c.name}】\n${text}`
    if (used + seg.length > maxChars) break
    parts.push(seg)
    used += seg.length
  }
  return { text: parts.join('\n\n'), used }
}

const CHAR_FALLBACK = {
  system:
    '你是读稿的人，不是编辑。只做一件事：从正文里认出「反复出现、会推动情节的人」，' +
    '只写正文里看得出来的信息，看不出来就留空字符串。只输出 JSON，不要代码块围栏。',
  user:
    '【正文样本】\n{{sample}}\n\n' +
    '输出 JSON：{"characters":[{"name":"名字（照正文里的写法）","role":"main 或 sub",' +
    '"identity":"身份/来路","personality":"性格","speakingStyle":"说话方式（怎么说话，不是说什么）",' +
    '"goal":"想要什么","fear":"怕什么","arc":"从开头到现在的变化","relations":"跟谁什么关系，一行一条"}]}\n' +
    '最多 12 个人；连名字都没出现过的（只写「那个男人」）不要编，跳过。',
}

/**
 * 从正文抽角色，合并进 project.characters（已有的同名角色不动）。
 *
 * 合并而不是覆盖：导入的书可能已经有人在角色页加过设定，
 * 抽一次就把人写过的东西冲掉，比抽不出来糟得多。
 */
export async function extractCharacters(projectId, { max = 12, onProgress, signal } = {}) {
  const s = sampleForCharacters(projectId)
  if (!s.text.trim()) throw new Error('这本书还没有正文，抽不了角色')

  // 一次请求、没有中间进度：把「现在在等模型」说清楚，界面上配不定态进度条（用户 m34871）。
  onProgress?.({ phase: 'import', stage: 'characters', message: '正在让模型读样本、认角色…（一次请求，通常 20~60 秒）' })
  // 这本书的项目层覆盖（<书>/提示词/promptNovelCharacters.*.json）要能生效：
  // 同类漏设 projectDir 的问题见 B15；这里自己临时设好再还原，不依赖调用方记得 withPromptRoots。
  let spec
  const prevRoots = promptLoader.promptRoots()
  try {
    promptLoader.setPromptRoots({ projectDir: path.join(novelFs.novelRoot(projectId), '提示词') })
  } catch {
    /* 取不到项目目录就沿用当前 projectDir */
  }
  try {
    spec = promptLoader.overlay('promptNovelCharacters', CHAR_FALLBACK, { sample: s.text })
  } finally {
    promptLoader.setPromptRoots({ projectDir: prevRoots.projectDir })
  }
  const r = await llm.chat({
    messages: [
      { role: 'system', content: spec.system },
      { role: 'user', content: spec.user },
    ],
    llm: store.resolveLlm(),
    jsonMode: true,
    signal,
  })

  let parsed = null
  try {
    // 模型偶尔会裹一层代码块或者多说一句，交给统一的取 JSON。
    const raw = String(r?.text || '')
    const a = raw.indexOf('{')
    const b = raw.lastIndexOf('}')
    parsed = a >= 0 && b > a ? JSON.parse(raw.slice(a, b + 1)) : null
  } catch {
    throw new Error('模型这次没按 JSON 回，角色没抽出来；可以再点一次')
  }

  const list = Array.isArray(parsed?.characters) ? parsed.characters : []
  const p = store.readProject(projectId)
  const cur = Array.isArray(p.characters) ? p.characters : []
  const seen = new Set(cur.map((c) => String(c.name || '').trim().toLowerCase()))
  const fresh = []
  for (const it of list.slice(0, max)) {
    const name = String(it?.name || '').trim()
    if (!name || seen.has(name.toLowerCase())) continue
    seen.add(name.toLowerCase())
    fresh.push({
      id: `N${String(Date.now()).slice(-5)}${String(fresh.length + 1).padStart(2, '0')}`,
      name,
      role: /^(sub|次|配)/i.test(String(it.role || '')) ? 'sub' : 'main',
      identity: String(it.identity || ''),
      personality: String(it.personality || ''),
      speakingStyle: String(it.speakingStyle || ''),
      goal: String(it.goal || ''),
      fear: String(it.fear || ''),
      arc: String(it.arc || ''),
      relations: String(it.relations || ''),
    })
  }
  if (!fresh.length) return { added: 0, skipped: list.length, characters: cur }
  const merged = [...cur, ...fresh]
  store.patchProject(projectId, { characters: merged })
  // 磁盘上那套角色卡跟着写一遍，不然界面读的是 project.json、文件夹里却是空的。
  try {
    novelFs.writeCharacters(projectId, merged)
  } catch {
    /* 镜像写失败不影响数据，下次同步会补 */
  }
  return { added: fresh.length, skipped: Math.max(0, list.length - fresh.length), characters: merged }
}