/**
 * 把章纲条目解析回章节卡 ID。
 *
 * 章纲文件有自己的 CH... 文档 ID；章节蓝图则按 C... 章节 ID 存。优先用
 * front matter 里的 chapter 关联，其次精确标题，最后用唯一的章节序号兜底。
 * 章节序号兜底用于标题被扩展了卷纲/剧情标签的旧书，例如：
 * 「第一千零二十五章 签了就是（卷四·剧情5·清算）」→ C1258。
 */
const normalize = (value) => String(value ?? '').normalize('NFKC').replace(/\s+/g, '')

function chapterMarker(value) {
  return normalize(value).match(/^第[0-9零〇一二两三四五六七八九十百千万亿]+章/)?.[0] || ''
}

export function chapterIdForOutline(entry, chapters) {
  const list = Array.isArray(chapters) ? chapters : []
  const direct = String(entry?.chapter ?? '').trim()
  if (direct && list.some((chapter) => String(chapter?.id ?? '') === direct)) return direct

  const title = normalize(entry?.title)
  if (!title) return ''

  const exact = list.filter((chapter) => normalize(chapter?.name) === title)
  if (exact.length === 1) return String(exact[0].id)

  const marker = chapterMarker(title)
  if (marker) {
    const sameChapter = list.filter((chapter) => chapterMarker(chapter?.name) === marker)
    if (sameChapter.length === 1) return String(sameChapter[0].id)
  }

  // 最后只接受唯一的标题前缀匹配；重复标题时保留未匹配状态，不猜章节。
  const prefix = list.filter((chapter) => {
    const name = normalize(chapter?.name)
    return name && title.startsWith(name)
  })
  return prefix.length === 1 ? String(prefix[0].id) : ''
}
