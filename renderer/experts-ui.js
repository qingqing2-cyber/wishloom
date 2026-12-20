/**
 * 设置 → 专家包（2026-12-19）。短剧 / 小说两个设置抽屉共用这一份实现：
 *   mode = 'drama' → 只列装到短剧模式的专家包；mode = 'novel' → 只列小说模式的。
 * 两个模式互不相通（后端 core/experts/index.js 按 mode 过滤 + 拒绝跨模式选用）。
 *
 * 页面行为：选哪个就用哪个，不选（取消使用）就回到普通预设；可装 zip / 文件夹、可删。
 * 改动后派发 window 事件 'manju:experts-changed'，右栏「谁在干活」下拉与快捷话术据此重画。
 */
const MODE_LABEL = { drama: '短剧', novel: '小说' }

export function bindExpertsCat(ctx) {
  const { api, el, toast, friendly } = ctx
  const mode = ctx.mode === 'novel' ? 'novel' : 'drama'
  const mount = typeof ctx.mount === 'function' ? ctx.mount : () => null
  const label = MODE_LABEL[mode]
  let bound = false
  let busy = false
  let cache = { active: '', items: [] }

  const fail = (e) => (typeof friendly === 'function' ? friendly(e) : String(e?.message || e))

  function emitChanged() {
    try { window.dispatchEvent(new CustomEvent('manju:experts-changed', { detail: { mode } })) } catch { /* 老环境没有 CustomEvent 也不影响本页 */ }
  }

  function body() {
    const box = mount()
    if (!box) return null
    if (!bound) {
      bound = true
      box.innerHTML = ''
      box.appendChild(el('div', 'hint', '正在读专家包…'))
    }
    return box
  }

  function actionBtn(text, cls, onClick) {
    const b = el('button', `btn mini${cls ? ' ' + cls : ''}`, text)
    b.type = 'button'
    b.onclick = async () => {
      if (busy) return
      busy = true
      try { await onClick(b) } catch (e) { toast(`操作失败：${fail(e)}`, 'error') } finally { busy = false }
    }
    return b
  }

  function paint() {
    const box = body()
    if (!box) return
    box.innerHTML = ''
    const head = el('div', 'row')
    head.style.cssText = 'gap:8px;flex-wrap:wrap;margin:0 0 10px'
    head.appendChild(actionBtn('从 zip 安装…', '', async () => {
      const r = await api.expertInstallZip(mode)
      if (!r?.ok) return toast(`装不上：${friendly?.(r?.error) || r?.error || '未知错误'}`, 'error')
      if (r.data?.canceled) return
      toast(`已装到${label}模式：${r.data?.installed?.name || r.data?.installed?.id || '专家包'}`)
      await refresh()
      emitChanged()
    }))
    head.appendChild(actionBtn('从文件夹安装…', 'ghost', async () => {
      const r = await api.expertInstallDir(mode)
      if (!r?.ok) return toast(`装不上：${friendly?.(r?.error) || r?.error || '未知错误'}`, 'error')
      if (r.data?.canceled) return
      toast(`已装到${label}模式：${r.data?.installed?.name || r.data?.installed?.id || '专家包'}`)
      await refresh()
      emitChanged()
    }))
    head.appendChild(actionBtn('刷新', 'ghost', async () => { await refresh() }))
    box.appendChild(head)

    const items = cache.items || []
    const activeId = cache.active || ''
    const cur = items.find((x) => x.id === activeId)
    const st = el('div', 'hint', cur
      ? `当前${label}模式在用：${cur.name}（专家包）。不用了就点它卡片上的「取消使用」，回到下面的 Agent 预设。`
      : `当前${label}模式没有使用专家包 —— 右栏「谁在干活」里选的是 Agent 预设。装上专家包后点「使用这个」才会生效。`)
    st.style.cssText = 'margin:0 0 10px'
    box.appendChild(st)

    if (!items.length) {
      const empty = el('div', 'hint', `还没有装到${label}模式的专家包。点上面「从 zip 安装…」或「从文件夹安装…」（WorkBuddy 专家包：带 .codebuddy-plugin/plugin.json 的文件夹或 zip）。`)
      empty.style.cssText = 'padding:12px 0'
      box.appendChild(empty)
      return
    }

    for (const it of items) {
      const on = it.id === activeId
      const card = el('div', `preset-card${on ? ' active' : ''}`)
      card.style.cssText = 'margin-bottom:12px'

      const h = el('div', 'pc-head')
      if (it.avatarAbs) {
        const img = document.createElement('img')
        img.src = api.mediaUrl ? api.mediaUrl(it.avatarAbs) : ''
        img.alt = ''
        img.style.cssText = 'width:26px;height:26px;border-radius:50%;object-fit:cover;margin-right:6px;vertical-align:middle'
        img.onerror = () => { img.style.display = 'none' }
        h.appendChild(img)
      }
      h.appendChild(el('span', 'pc-name', it.name || it.id))
      h.appendChild(el('span', 'pc-runner', it.expertType === 'team' ? `专家团 · ${it.memberCount} 人` : '专家'))
      if (it.version) h.appendChild(el('span', 'pc-badge', `v${it.version}`))
      if (on) h.appendChild(el('span', 'pc-badge on', '在用'))
      card.appendChild(h)

      if (it.profession) {
        const p = el('div', 'pc-desc', it.profession)
        p.style.cssText = 'opacity:.85'
        card.appendChild(p)
      }
      if (it.description) card.appendChild(el('div', 'pc-desc', it.description))

      if (it.expertType === 'team' && Array.isArray(it.members) && it.members.length) {
        const ms = el('div', 'hint', `成员：${it.members.map((m) => `${m.name || m.id}（${m.id}）`).join('、')}`)
        ms.style.cssText = 'margin:6px 0 0'
        card.appendChild(ms)
      }
      if (Array.isArray(it.quickPrompts) && it.quickPrompts.length) {
        const qp = el('div', 'hint', `快捷话术：${it.quickPrompts.slice(0, 3).map((x) => `「${x}」`).join(' ')}`)
        qp.style.cssText = 'margin:6px 0 0'
        card.appendChild(qp)
      }
      if (it.skillCount > 0) {
        const sk = el('div', 'hint', `自带技能 ${it.skillCount} 个（选中后 Agent 可用 read_skill 读取）`)
        sk.style.cssText = 'margin:6px 0 0'
        card.appendChild(sk)
      }

      const bar = el('div', 'row pc-actions')
      bar.style.cssText = 'gap:8px;margin-top:8px'
      if (on) {
        bar.appendChild(actionBtn('取消使用（改用预设）', 'ghost', async () => {
          const r = await api.expertSetActive(mode, '')
          if (!r?.ok) return toast(`取消失败：${friendly?.(r?.error) || r?.error}`, 'error')
          toast(`已取消使用「${it.name}」，${label}模式回到 Agent 预设`)
          await refresh()
          emitChanged()
        }))
      } else {
        bar.appendChild(actionBtn('使用这个', 'primary', async () => {
          const r = await api.expertSetActive(mode, it.id)
          if (!r?.ok) return toast(`选不上：${friendly?.(r?.error) || r?.error}`, 'error')
          toast(`${label}模式已切换为专家包「${it.name}」，下一轮对话生效`)
          await refresh()
          emitChanged()
        }))
      }
      bar.appendChild(actionBtn('删掉', 'ghost danger', async () => {
        const ok = typeof ctx.confirm === 'function'
          ? await ctx.confirm(`删掉专家包「${it.name}」？`, `只删装在 ${label} 模式里的这个包（${it.id}），项目里的内容不受影响。`)
          : window.confirm(`删掉专家包「${it.name}」？`)
        if (!ok) return
        const r = await api.expertRemove(it.id)
        if (!r?.ok) return toast(`删不掉：${friendly?.(r?.error) || r?.error}`, 'error')
        toast(`已删掉「${it.name}」`)
        await refresh()
        emitChanged()
      }))
      card.appendChild(bar)
      box.appendChild(card)
    }
  }

  async function refresh() {
    try {
      const r = await api.expertList(mode)
      if (!r?.ok) throw new Error(r?.error || '读取失败')
      cache = { active: r.data?.active || '', items: r.data?.items || [] }
    } catch (e) {
      const box = body()
      if (box) { box.innerHTML = ''; box.appendChild(el('div', 'hint', `读不出专家包：${fail(e)}`)) }
      return
    }
    paint()
  }

  return {
    async open() {
      body()
      await refresh()
    },
    async refresh() { await refresh() },
  }
}
