/**
 * 打包物清单检查（2026-12-08 审计：外部审查报告「打包物含源码/日志/备份/探针」）。
 *
 * 只做一件事：把 package.json 的 `build.files` 规则跑一遍 dry-run，
 * 看清**最终会打进安装包**的文件里有没有不该在里面东西 —— 探针脚本、
 * 临时产物、日志、备份、账号材料、开发用配置。
 *
 * 为什么必须做成脚本：electron-builder 的 files 规则是「先全收再排除」，
 * 一条排除规则写错位置就等于没写；而打包本身要几分钟，事后再查太晚。
 *
 * 用法：
 *   node scripts/check-package.mjs          报告（有问题退出码 1）
 *   node scripts/check-package.mjs --json   机器可读
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const AS_JSON = process.argv.includes('--json')

/** 绝对不该进包的东西（目录名 / 文件名规则）。 */
const FORBIDDEN = [
  { re: /(^|\/)_wk\//, why: '临时脚本目录' },
  { re: /(^|\/)\.work\//, why: '调研产物/临时验收脚本' },
  { re: /(^|\/)\.probe\//, why: 'CDP 探针' },
  { re: /(^|\/)_bak_archive\//, why: '备份归档' },
  { re: /(^|\/)_runcheck\//, why: '运行检查产物' },
  { re: /(^|\/)\.tmp-bulkdata\//, why: '临时 userData' },
  { re: /(^|\/)userdata\//, why: '本机数据（含账号/密钥/项目）' },
  { re: /\.bak(\.|$)/, why: '备份文件' },
  { re: /\.bak-/i, why: '备份文件' },
  { re: /(^|\/)crash\.log$/, why: '崩溃日志' },
  { re: /\.log$/i, why: '日志' },
  { re: /(^|\/)\.dsh\//, why: 'DSH 工作区记忆/会话' },
  { re: /dreamina-accounts\.json$/i, why: '账号材料' },
  { re: /providers\.json\.bad-/, why: '坏配置留档' },
]
/** 允许保留的少量 docs（白名单）。 */
const DOCS_ALLOW = new Set([
  '使用手册-角色一致性与任务中心.md', '开发手册.md', '插件开发指南.md', '记忆与压缩与配乐.md', '账号服务部署.md',
  // 2026-12-19：这几篇随 v1.0.8 一起进的 docs/，之前没进白名单导致打包闸门必失败。
  'HyperFrames路线.md', 'HyperFrames阶段AB.md', 'HyperFrames阶段CD.md', '功能断点修复.md',
  // 2026-12-20：手机连接（M1–M3）部署与安全说明。
  '手机连接与云中继.md',
])

/** 近似 electron-builder 的 files 语义：按顶层条目决定「收什么」，再套排除规则。 */
function walk(dir, out = [], depth = 0) {
  if (depth > 12) return out
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    if (e.name === 'node_modules' && dir === ROOT) continue // 单独处理
    if (e.name === '.git') continue
    const full = path.join(dir, e.name)
    if (e.isDirectory()) walk(full, out, depth + 1)
    else out.push(full)
  }
  return out
}

function rel(p) {
  return path.relative(ROOT, p).replace(/\\/g, '/')
}

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const files = pkg.build?.files || []
const includes = files.filter((f) => !f.startsWith('!'))
const excludes = files.filter((f) => f.startsWith('!')).map((f) => f.slice(1))

/**
 * 粗糙但够用的 glob → RegExp。
 *
 * 必须逐字符扫，不能「先转义再 replace('**')」—— 那样 `**\/` 里的 `*` 已经被转义成
 * `\*`，后面再也匹配不上 `**`，于是 `**\/*.bak*` 这类规则静默失效（2026-12-08 实测踩到）。
 */
function toRe(g) {
  let out = ''
  let i = 0
  while (i < g.length) {
    if (g.startsWith('**/', i)) { out += '(?:.*/)?'; i += 3; continue }
    if (g.startsWith('**', i)) { out += '.*'; i += 2; continue }
    const c = g[i]
    if (c === '*') { out += '[^/]*'; i += 1; continue }
    if ('\\^$.+?()[]{}|'.includes(c)) out += '\\' + c
    else out += c
    i += 1
  }
  return new RegExp('^' + out + '$')
}
const incRe = includes.map((g) => ({ g, re: toRe(g) }))
const excRe = excludes.map((g) => ({ g, re: toRe(g) }))

function isIncluded(r) {
  // 目录形式（"core/**/*"）→ 匹配其下所有文件
  for (const { g, re } of incRe) {
    if (re.test(r)) return g
    if (g.endsWith('/**/*') && r.startsWith(g.slice(0, -5))) return g
  }
  return ''
}
function isExcluded(r) {
  for (const { g, re } of excRe) {
    if (re.test(r)) return g
    if (g.endsWith('/**/*') && r.startsWith(g.slice(0, -5))) return g
  }
  return ''
}

const all = walk(ROOT)
const packed = []
for (const f of all) {
  const r = rel(f)
  const inc = isIncluded(r)
  if (!inc) continue
  const exc = isExcluded(r)
  if (exc) continue
  packed.push(r)
}

// docs 白名单：docs/*.md 只该有那 5 篇
const docsExtra = packed.filter((r) => /^docs\/[^/]+\.md$/.test(r) && !DOCS_ALLOW.has(path.basename(r)))

const problems = []
for (const r of packed) {
  for (const { re, why } of FORBIDDEN) {
    if (re.test('/' + r)) problems.push({ file: r, why, from: 'forbidden' })
  }
}
for (const r of docsExtra) problems.push({ file: r, why: 'docs 里多出来的 md', from: 'docs' })

// 大文件提示（>8MB 的源码/数据，通常是不该进包的东西）
const big = []
for (const r of packed) {
  try {
    const s = fs.statSync(path.join(ROOT, r)).size
    if (s > 8 * 1024 * 1024) big.push({ file: r, mb: Math.round(s / 1024 / 1024) })
  } catch { /* 忽略 */ }
}
big.sort((a, b) => b.mb - a.mb)

const result = { packedCount: packed.length, problems, big: big.slice(0, 15) }
if (AS_JSON) {
  console.log(JSON.stringify(result, null, 2))
} else {
  console.log(`打包候选文件：${packed.length}`)
  if (problems.length) {
    console.log(`\n不该进包的：${problems.length}`)
    for (const p of problems.slice(0, 60)) console.log(`  ✗ ${p.file}  ← ${p.why}`)
    if (problems.length > 60) console.log(`  …还有 ${problems.length - 60} 条`)
  } else {
    console.log('不该进包的：0 ✅')
  }
  if (big.length) {
    console.log('\n大文件（>8MB，确认一下是不是该进包）：')
    for (const b of big) console.log(`  ${b.mb}MB  ${b.file}`)
  }
}
process.exit(problems.length ? 1 : 0)
