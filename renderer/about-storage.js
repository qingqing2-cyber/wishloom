function unwrap(response) {
  if (!response || response.ok === false) throw new Error(response?.error || '操作失败')
  return response.data
}

function $(selector) {
  return document.querySelector(selector)
}

function formatPaths(paths) {
  return `数据目录：${paths?.dataRoot || '—'}\n项目目录：${paths?.projectsRoot || '—'}\n配置文件：${paths?.configFile || '—'}\n备份目录：${paths?.backupDir || '—'}`
}

function formatBytes(value) {
  const bytes = Number(value) || 0
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function resultWarnings(result) {
  const warnings = Array.isArray(result?.warnings) ? result.warnings.map(String) : []
  for (const item of Array.isArray(result?.missingSources) ? result.missingSources : []) {
    if (typeof item === 'string') warnings.push(`来源缺失：${item}`)
    else warnings.push(`来源缺失：${item?.path || item?.key || '未知路径'}${item?.reason ? `（${item.reason}）` : ''}`)
  }
  return [...new Set(warnings)]
}

/** Shared directory controls used by the Drama and Novel About pages. */
export function bindAboutStorage({ api, toast, confirmPath, onPathsUpdated = null }) {
  const pathControlSelectors = [
    '#btn-about-change-data',
    '#btn-about-change-projects',
    '#btn-about-change-config',
  ]
  const pathControls = new Set(pathControlSelectors.map($).filter(Boolean))
  const controls = [
    ...pathControlSelectors,
    '#btn-about-change-backup',
    '#btn-about-backup',
  ].map($).filter(Boolean)
  const status = $('#about-storage-status')
  let busy = false
  let cached = null

  const setStatus = (text, kind = '') => {
    if (status) {
      status.textContent = text
      status.dataset.kind = kind
    }
  }
  const setBusy = (value) => {
    busy = value
    for (const button of controls) {
      const environmentLocked = Boolean(cached?.environmentOverride && pathControls.has(button))
      button.disabled = Boolean(value || environmentLocked)
    }
  }

  async function refreshPaths() {
    const data = unwrap(await api.getPaths())
    cached = data
    const values = {
      '#about-dataroot': data.dataRoot,
      '#about-projroot': data.projectsRoot,
      '#about-cfgfile': data.configFile,
      '#about-backupdir': data.backupDir,
    }
    for (const [selector, value] of Object.entries(values)) {
      const node = $(selector)
      if (node) {
        node.textContent = value || '—'
        node.title = value || ''
      }
    }
    const pre = $('#about-paths')
    if (pre && !pre.hidden) pre.textContent = formatPaths(data)
    onPathsUpdated?.(data)
    setBusy(busy)
    if (data.environmentOverride) {
      setStatus('MANJU_STUDIO_HOME 环境变量正在覆盖路径；移除该变量后才能迁移。', 'error')
    }
    return data
  }

  const runPathMigration = async (kind, label, choose) => {
    if (busy) return
    let restarting = false
    setBusy(true)
    try {
      const paths = cached || await refreshPaths()
      if (paths.environmentOverride) throw new Error('MANJU_STUDIO_HOME 环境变量正在覆盖路径；移除该变量后再修改')
      const picked = unwrap(await choose(paths))
      if (!picked || picked.canceled) return
      const target = picked.dir || picked.path
      if (!target) return
      const confirmed = await confirmPath({
        title: `迁移${label}并重启？`,
        body: `将把当前内容复制到：\n${target}\n\n目标位置必须为空或不存在。复制完成并校验后，软件会切换到新路径并重启。原位置的文件会保留，不会删除。`,
        okText: '迁移并重启',
      })
      if (!confirmed) return
      setBusy(true)
      setStatus(`正在复制并校验${label}…`)
      const result = unwrap(await api.storageMigrate(kind, target))
      if (!result.changed) {
        setStatus(`${label}路径没有变化。`)
        return
      }
      restarting = true
      const warnings = resultWarnings(result)
      setStatus(`${label}迁移完成，即将重启软件。${warnings.length ? `\n提示：${warnings.join('；')}` : ''}`, warnings.length ? 'warn' : '')
      toast(warnings.length ? `${label}迁移完成，有来源未找到：${warnings.join('；')}` : `${label}迁移完成，软件即将重启`, warnings.length ? 'warn' : '')
      // 主进程已经安排重启，窗口关闭或刷新也不会丢掉这个步骤。
    } catch (error) {
      setStatus(error?.message || String(error), 'error')
      toast(`路径迁移失败：${error?.message || error}`, 'error')
    } finally {
      if (!restarting) setBusy(false)
    }
  }

  const bindPicker = (selector, kind, label) => {
    const button = $(selector)
    if (!button) return
    button.onclick = () => runPathMigration(kind, label, async (paths) => {
      if (kind === 'configFile') return api.storagePickConfigFile({ defaultPath: paths.configFile })
      return api.storagePickDirectory({ title: `选择新的${label}`, defaultPath: paths[kind] })
    })
  }

  bindPicker('#btn-about-change-data', 'dataRoot', '数据目录')
  bindPicker('#btn-about-change-projects', 'projectsRoot', '项目目录')
  bindPicker('#btn-about-change-config', 'configFile', '配置文件')

  const backupPathButton = $('#btn-about-change-backup')
  if (backupPathButton) {
    backupPathButton.onclick = async () => {
      if (busy) return
      setBusy(true)
      try {
        const paths = cached || await refreshPaths()
        const picked = unwrap(await api.storagePickDirectory({ title: '选择手动备份目录', defaultPath: paths.backupDir }))
        if (!picked || picked.canceled || !picked.dir) return
        const confirmed = await confirmPath({
          title: '保存备份目录？',
          body: `后续手动整库备份将写入：\n${picked.dir}\n\n已有备份不会移动。`,
          okText: '保存路径',
        })
        if (!confirmed) return
        setBusy(true)
        unwrap(await api.storageSetBackupDir(picked.dir))
        await refreshPaths()
        setStatus(`备份目录已设为：${picked.dir}`)
        toast('备份目录已保存')
      } catch (error) {
        setStatus(error?.message || String(error), 'error')
        toast(`保存备份目录失败：${error?.message || error}`, 'error')
      } finally {
        setBusy(false)
      }
    }
  }

  const backupButton = $('#btn-about-backup')
  if (backupButton) {
    backupButton.onclick = async () => {
      if (busy) return
      setBusy(true)
      try {
        const paths = cached || await refreshPaths()
        const confirmed = await confirmPath({
          title: '现在备份全部数据？',
          body: `备份将包含数据目录、项目目录、配置文件和登记在外部的项目目录，保存到：\n${paths.backupDir}\n\n此操作只在你点击后执行，不会自动定期备份。`,
          okText: '立即备份',
        })
        if (!confirmed) return
        setBusy(true)
        setStatus('正在备份并校验数据，请稍候…')
        const result = unwrap(await api.storageBackup())
        const warnings = resultWarnings(result)
        setStatus(`备份完成：${result.path}（${result.files} 个文件，${formatBytes(result.bytes)}）${warnings.length ? `\n提示：${warnings.join('；')}` : ''}`, warnings.length ? 'warn' : '')
        toast(warnings.length ? `整库备份完成，但有来源缺失：${warnings.join('；')}` : '整库备份完成', warnings.length ? 'warn' : '')
      } catch (error) {
        setStatus(error?.message || String(error), 'error')
        toast(`备份失败：${error?.message || error}`, 'error')
      } finally {
        setBusy(false)
      }
    }
  }

  refreshPaths().catch((error) => setStatus(error?.message || String(error), 'error'))
}
