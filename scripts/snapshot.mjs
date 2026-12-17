/**
 * 手动整库快照入口。与「设置 → 关于 → 立即备份」使用同一实现与备份目录。
 * 启动应用不会调用本脚本；每次手动调用都新建一份，不节流、不删除旧备份。
 * 用法：node scripts/snapshot.mjs [备份目录]
 * 或双击 snapshot.cmd（应用关闭后运行，避免其他进程同时写入）。
 */
import { createManualBackup } from '../core/storage-manager.js'

try {
  const target = String(process.argv[2] || process.env.MANJU_BACKUP_HOME || '').trim()
  const result = await createManualBackup(target)
  console.log(`[snapshot] 备份完成：${result.path}`)
  console.log(`[snapshot] ${result.files} 个文件，${result.bytes} 字节`)
} catch (error) {
  console.error(`[snapshot] 备份失败：${error?.message || error}`)
  process.exitCode = 1
}
