/** 章节 ID 是身份，数组下标才是阅读顺序。纯数据助手，不访问文件。 */
export const CHAPTER_ORDER_NOTE = '章节顺序以列表位置为准；ID 是稳定标识，不是章节顺序，插入章节后无需重排 ID。'

/** 在删章/替换前保留见过的最大编号；老项目由现存卡片迁移。 */
export function reserveChapterIds(project, ...previous) {
  let max = 0
  for (const p of [project, ...previous]) {
    const saved = Number(p?.chapterIdHighWater)
    if (Number.isSafeInteger(saved) && saved >= 0) max = Math.max(max, saved)
    for (const c of p?.chapters || []) {
      const match = /^C(\d+)$/.exec(String(c?.id || ''))
      const n = match ? Number(match[1]) : 0
      if (Number.isSafeInteger(n)) max = Math.max(max, n)
    }
  }
  project.chapterIdHighWater = max
  return max
}

export function allocateChapterId(project) {
  const n = reserveChapterIds(project) + 1
  if (!Number.isSafeInteger(n)) throw new Error('章节 ID 编号已超出整数范围')
  project.chapterIdHighWater = n
  return `C${String(n).padStart(2, '0')}`
}

export function chapterPosition(chapters, id) {
  const index = chapters.findIndex((c) => c.id === id)
  if (index < 0) return null
  return {
    id, name: chapters[index].name, position: index + 1,
    previousId: chapters[index - 1]?.id || null,
    previousName: chapters[index - 1]?.name || null,
    nextId: chapters[index + 1]?.id || null,
    nextName: chapters[index + 1]?.name || null,
  }
}

export function assertChapterName(chapter, expectedName) {
  if (typeof expectedName !== 'string' || !expectedName.trim()) {
    throw new Error('删章缺少 expectedName：先列章节，传入要删除的当前完整章名进行核对')
  }
  if (chapter.name !== expectedName) {
    throw new Error(`章名不匹配：${chapter.id} 当前是「${chapter.name}」，期望「${expectedName}」。请重新列章节核对，本次未删除。`)
  }
}
