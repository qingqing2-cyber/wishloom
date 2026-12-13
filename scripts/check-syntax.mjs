/**
 * 语法检查（2026-12-08 审计：外部审查报告「构建/测试分层」）。
 *
 * 为什么要单独一个脚本而不是只靠 npm test：
 *   单测覆盖的是被 import 到的模块。一个从未被测试 import 的 .js 里有一个语法错，
 *   `npm test` 全绿，装到用户机器上点那个功能才炸。打包前必须把**所有**会进包的
 *   JS 都过一遍语法。
 *
 * 检查范围：main.js、preload.cjs、core/**、renderer/**、scripts/**、tests/**
 * （跳过 .bak / node_modules / _wk / .work）。
 *
 * 用法：node scripts/check-syntax.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SKIP_DIR = new Set([
  'node_modules', '.git', '_wk', '.work', '.probe', '_bak_archive', '_runcheck',
  'dist', 'dist-final4', 'userdata', 'vendor', 'market', 'data',
  // _poc 是一次性验证脚本的堆放处（里面有早就跑不起来的旧文件）；
  // 它们不进包也不参与构建，不在这里挡打包。
  '_poc',
])
const EXTS = new Set(['.js', '.mjs', '.cjs'])

function walk(dir, out = [], depth = 0) {
  if (depth > 10) return out
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (SKIP_DIR.has(e.name)) continue
      walk(path.join(dir, e.name), out, depth + 1)
    } else if (EXTS.has(path.extname(e.name)) && !/\.bak/i.test(e.name)) {
      out.push(path.join(dir, e.name))
    }
  }
  return out
}

const roots = ['main.js', 'preload.cjs', 'core', 'renderer', 'scripts', 'tests']
const files = []
for (const r of roots) {
  const p = path.join(ROOT, r)
  if (!fs.existsSync(p)) continue
  const st = fs.statSync(p)
  if (st.isDirectory()) walk(p, files)
  else if (EXTS.has(path.extname(p)) && !/\.bak/i.test(p)) files.push(p)
}

const bad = []
for (const f of files) {
  try {
    execFileSync(process.execPath, ['--check', f], { stdio: 'pipe', timeout: 30000 })
  } catch (e) {
    bad.push({ file: path.relative(ROOT, f).replace(/\\/g, '/'), msg: String(e.stderr || e.message).split('\n').slice(0, 4).join(' | ') })
  }
}

console.log(`检查了 ${files.length} 个 JS 文件`)
if (bad.length) {
  console.log(`\n语法错误 ${bad.length} 个：`)
  for (const b of bad) console.log(`  ✗ ${b.file}\n    ${b.msg}`)
  process.exit(1)
}
console.log('语法错误：0 ✅')
