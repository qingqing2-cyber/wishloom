/**
 * 中栏三态视图协调器（2026-12-25）
 *
 * 单一真相：state.viewMode = 'assets' | 'board' | 'editor'。
 * 画布（board）与剪辑工作台（studio）的显隐都从它派生 —— 不存在两个独立布尔，
 * 也就不会出现「两个同时显示」或「全隐藏」。
 *
 * 行为约定（用户拍板）：
 *   - 点「剪辑台」进工作台时记下进入前是哪个视图（state.lastPanesView）；
 *   - 再点一下（或工作台「返回」）回到进入前的视图，不是固定回资产库；
 *   - 进/出工作台会调 studio.open()/studio.hide()（暂停预览、恢复状态由 studio 自己管）；
 *   - 画布渲染失败自动退回资产库并返回 { ok:false, error }（界面 toast 由调用方决定）。
 *
 * 纯逻辑、不碰 DOM —— 可以在 node 里单测（tests/edit-studio-shell.test.mjs）。
 */

export function createViewController({ state, board, studio, hooks = {} } = {}) {
  const norm = (v) => (v === 'board' || v === 'editor' ? v : 'assets')
  const get = () => norm(state?.viewMode)

  const applyAll = () => {
    try { board?.applyMode?.() } catch { /* 画布挂了别拖死工作台切换 */ }
    try { studio?.applyMode?.() } catch { /* 同上 */ }
  }

  async function setViewMode(next) {
    const target = norm(next)
    const prev = get()
    if (target === prev) {
      applyAll()
      return { ok: true, changed: false, mode: target }
    }

    // 进工作台前记住来自资产库还是画布（只记非 editor 的视图）
    if (target === 'editor' && prev !== 'editor') {
      state.lastPanesView = prev === 'board' ? 'board' : 'assets'
    }
    if (prev === 'assets' && target !== 'assets') {
      try { hooks.saveAssetsScroll?.() } catch { /* 滚动保存失败不挡切换 */ }
    }
    if (prev === 'editor' && target !== 'editor') {
      try { studio?.hide?.() } catch { /* 暂停失败不挡切换 */ }
    }

    state.viewMode = target
    applyAll()

    if (target === 'board') {
      try {
        await board?.render?.()
      } catch (e) {
        state.viewMode = 'assets'
        state.lastPanesView = 'assets'
        applyAll()
        try { hooks.restoreAssetsScroll?.() } catch { /* ignore */ }
        return { ok: false, error: String(e?.message || e), mode: 'assets' }
      }
    } else if (target === 'editor') {
      try {
        await studio?.open?.()
      } catch (e) {
        const back = state.lastPanesView === 'board' ? 'board' : 'assets'
        state.viewMode = back
        applyAll()
        return { ok: false, error: String(e?.message || e), mode: back }
      }
    } else {
      try { hooks.restoreAssetsScroll?.() } catch { /* ignore */ }
    }

    return { ok: true, changed: true, mode: target }
  }

  /** 点「剪辑台」按钮：不在工作台就进；已在工作台就回进入前那个视图。 */
  const toggleStudio = () => {
    if (get() === 'editor') {
      return setViewMode(state.lastPanesView === 'board' ? 'board' : 'assets')
    }
    return setViewMode('editor')
  }

  /** 点「画布」按钮：画布 ↔ 资产库（保持原画布按钮「再点回资产库」的语义）。 */
  const toggleBoard = () => (get() === 'board' ? setViewMode('assets') : setViewMode('board'))

  return { get, setViewMode, toggleStudio, toggleBoard }
}
