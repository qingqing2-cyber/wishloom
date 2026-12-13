import path from 'node:path'

/** 开发版读取源码图标，打包版读取 resources 中由 electron-builder 复制的图标。 */
export function resolveTrayIconPath({ packaged = false, resourcesPath = '', developmentPath = '' } = {}) {
  return packaged ? path.join(resourcesPath, 'tray-icon.png') : developmentPath
}

/** 创建系统托盘控制器。图标、Electron 类型与窗口动作由主进程注入，便于单测。 */
export function createTrayController({
  Tray,
  Menu,
  iconPath,
  hasIcon = () => true,
  showWindow = () => {},
  requestQuit = () => {},
  onError = () => {},
} = {}) {
  let tray = null

  const ensure = () => {
    if (tray) return tray
    if (typeof Tray !== 'function' || !Menu?.buildFromTemplate || !iconPath || !hasIcon(iconPath)) return null

    let created = null
    try {
      created = new Tray(iconPath)
      created.setToolTip?.('许愿台（后台运行）')
      created.setContextMenu?.(Menu.buildFromTemplate([
        { label: '打开许愿台', click: () => showWindow() },
        { type: 'separator' },
        { label: '退出许愿台', click: () => requestQuit() },
      ]))
      created.on?.('click', () => showWindow())
      created.on?.('double-click', () => showWindow())
      tray = created
      return tray
    } catch (error) {
      try { created?.destroy?.() } catch { /* 部分初始化的托盘由 Electron 回收 */ }
      try { onError(error) } catch { /* 错误记录不影响启动 */ }
      return null
    }
  }

  return {
    ensure,
    destroy() {
      const old = tray
      tray = null
      try { old?.destroy?.() } catch { /* 应用退出时忽略托盘清理错误 */ }
    },
    get available() { return Boolean(tray) },
  }
}

/** 退出流程中放行关闭；正常关闭且托盘已就绪时改为隐藏窗口。 */
export function shouldHideWindowToTray({ quitting = false, trayAvailable = false } = {}) {
  return quitting !== true && trayAvailable === true
}

/** 应用窗口的 close 事件处理；返回 true 表示已拦截关闭并隐藏到托盘。 */
export function hideToTrayOnClose({ event, window, quitting = false, trayAvailable = false } = {}) {
  if (!shouldHideWindowToTray({ quitting, trayAvailable })) return false
  event?.preventDefault?.()
  window?.hide?.()
  return true
}
