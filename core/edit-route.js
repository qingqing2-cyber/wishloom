/** Pure route rules shared by the renderer and the editor agent. */

/** 三条剪辑路线：剪映草稿 / HyperFrames / 内嵌剪辑台（TimelineDoc）。 */
export const EDIT_ROUTES = Object.freeze([
  { id: 'jianying', label: '剪映草稿' },
  { id: 'hyperframes', label: 'HyperFrames' },
  { id: 'timeline', label: '内嵌剪辑台' },
])

export function normalizeEditRoute(value) {
  return value === 'hyperframes' || value === 'timeline' ? value : 'jianying'
}

export function editRouteLabel(value) {
  const id = normalizeEditRoute(value)
  return EDIT_ROUTES.find((r) => r.id === id)?.label || '剪映草稿'
}

export function editRouteOf(project, chapter) {
  const ch = typeof chapter === 'string'
    ? project?.chapters?.find((c) => c.id === chapter)
    : chapter
  return normalizeEditRoute(ch?.editRoute ?? project?.editRoute)
}
