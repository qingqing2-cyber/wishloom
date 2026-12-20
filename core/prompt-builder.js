/**
 * Pagekin 顺序的提示词拼装器（ESM）。
 *
 * build() 的固定顺序：
 * 1. content / taskGuidance / systemSuffix 全字符串替换 {{key}}；
 * 2. taskGuidance 非空时追加创作指导标题；
 * 3. 追加 systemSuffix；
 * 4. requiredContextVariables 未被引用的权威变量兜底追加；
 * 5. M 式空块清理；
 * 6. 残留 {{...}} 告警并把数组放进返回值。
 */

import { LANGS, builtinTemplate, immutableContract } from './prompt-templates.js'

const GUIDANCE_TITLE = {
  'zh-CN': '【用户自定义创作指导】',
  'en-US': '[User-defined creative guidance]',
}

const FALLBACK_TITLE = {
  'zh-CN': '【自定义模板未引用但仍必须遵循的权威项目设定】',
  'en-US': '[Authoritative project context omitted by the custom template — must still be followed]',
}

const EMPTY_BLOCK_TITLES = [
  '【剧情记忆库与前置断点上下文】',
  '【后续章节大纲预告】',
  '【知识库资料（如有）】',
  '【项目现状】',
  '【历史】',
  '【历史决策】',
  '【工具表】',
  '【读者与风格】',
  '【写作风格】',
  '【全局写作要求】',
  '【记忆】',
  '【项目上下文】',
  '【正文】',
  '【正文样本】',
  '【对话历史】',
  '[Story memory and previous stopping point]',
  '[Upcoming chapter blueprints]',
  '[Knowledge-base context]',
  '[Project context]',
  '[History]',
  '[Tool catalog]',
  '[Reader and style]',
  '[Writing style]',
  '[Global writing guidance]',
  '[Memory]',
  '[Source text]',
  '[Source sample]',
  '[Conversation history]',
]

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const EMPTY_TITLE_RE = new RegExp(
  `^\\s*(?:${EMPTY_BLOCK_TITLES.map(escapeRegExp).join('|')})\\s*$`
)
const STAR_TITLE_RE = /^\s*★【[^】]*】★[：:]\s*$/
const ANY_TITLE_RE = /^\s*(?:【[^】]+】|\[[^\]]+\])\s*$/

export class PromptBuilder {
  constructor(template, lang = 'zh-CN') {
    this.template = template || {}
    this.lang = LANGS.includes(lang) ? lang : 'zh-CN'
    /** @type {Record<string,string>} 变量名到已序列化字符串值。 */
    this.variables = {}
  }

  with(name, value) {
    if (value === null || value === undefined) return this
    this.variables[String(name)] = String(value)
    return this
  }

  withProjectContext(v) {
    return this.with('projectCtxText', v)
  }

  withHistory(v) {
    return this.with('historyText', v)
  }

  withToolCatalog(v) {
    return this.with('toolCatalog', v)
  }

  withSystemShort(v) {
    return this.with('systemShort', v)
  }

  withMemory(v) {
    return this.with('memoryText', v)
  }

  /**
   * systemRole 也走变量替换（.md 覆盖 / 用户手改的 SYSTEM 段里常写 {{toolCatalog}} 等），
   * 并强制带上不可变系统合同：用户覆盖 systemRole 时删掉合同也不生效（B3/B7）。
   */
  getSystemRole() {
    const raw = this.template.systemRole || ''
    let text = this.fill(raw)
    const contract = immutableContract(this.lang)
    const marker = this.lang === 'en-US' ? '[Immutable system contract]' : '【不可变系统合同】'
    if (contract && !text.includes(marker)) {
      text = text ? `${text}\n\n${contract}` : contract
    }
    return text
  }

  /**
   * 单遍全字符串替换 {{key}}（支持 {{ key }} 与 {{key|默认值}}）。
   * 未提供的 key 原样保留（由 build() 末尾告警），不会把变量值里的字面 {{…}} 二次替换。
   */
  fill(text) {
    return String(text ?? '').replace(
      /\{\{\s*([A-Za-z0-9_.\-]+)\s*(?:\|\s*([^}]*))?\}\}/g,
      (whole, key, dflt) => {
        if (Object.prototype.hasOwnProperty.call(this.variables, key)) {
          return this.variables[key] == null ? (dflt !== undefined ? dflt : '') : this.variables[key]
        }
        return dflt !== undefined ? dflt : whole
      },
    )
  }

  /** 自定义模板漏引必需变量时，把已有权威值补回末尾。 */
  injectRequiredContext(text, rawContent, rawGuidance, rawSuffix) {
    const parts = [String(rawContent ?? ''), String(rawGuidance ?? ''), String(rawSuffix ?? '')]
    const missing = (this.template.requiredContextVariables || []).filter(
      (key) => !parts.some((part) => part.includes(`{{${key}}}`))
    )
    const lines = []
    for (const key of missing) {
      const value = String(this.variables[key] ?? '').trim()
      if (!value) continue
      const meta = (this.template.variables || []).find((v) => v && v.key === key)
      const shortLang = this.lang === 'zh-CN' ? 'zh' : 'en'
      const label = meta ? meta[shortLang] || meta.zh || key : key
      lines.push(`${label}:\n${value}`)
    }
    if (lines.length === 0) return text
    return `${text}\n\n${FALLBACK_TITLE[this.lang]}\n${lines.join('\n\n')}`
  }

  /** M 式清理：删孤立标题，压缩三个以上连续换行。 */
  clean(text) {
    const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n')
    const isHeading = (line) => STAR_TITLE_RE.test(line) || ANY_TITLE_RE.test(line)
    const out = []
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]
      const isolated = STAR_TITLE_RE.test(line) || EMPTY_TITLE_RE.test(line)
      if (isolated) {
        let j = i + 1
        while (j < lines.length && !lines[j].trim()) j += 1
        const next = lines[j]
        if (next === undefined || isHeading(next.trim())) {
          i = j - 1
          continue
        }
      }
      out.push(line)
    }
    return out.join('\n').replace(/\n{3,}/g, '\n\n').trim()
  }

  build() {
    const rawContent = this.template.content ?? ''
    const rawGuidance = this.template.taskGuidance ?? ''
    const rawSuffix = this.template.systemSuffix ?? ''

    let text = this.fill(rawContent)

    const guidance = this.fill(rawGuidance)
    if (guidance.trim()) {
      text += `\n\n${GUIDANCE_TITLE[this.lang]}\n${guidance.trim()}`
    }

    const suffix = this.fill(rawSuffix)
    if (suffix.trim()) {
      text += `\n\n${suffix.trim()}`
    }

    text = this.injectRequiredContext(text, rawContent, rawGuidance, rawSuffix)
    text = this.clean(text)

    const warnings = text.match(/\{\{.*?\}\}/g) || []
    if (warnings.length) {
      console.warn('[PromptBuilder] 警告：模板 "' + this.template.name + '" 中有未赋值的变量残留:', warnings)
    }

    return { system: this.getSystemRole(), user: text, warnings }
  }
}

/** 便捷入口：取内置模板、填变量、返回 { system, user, warnings }。 */
export function buildPrompt(key, lang = 'zh-CN', vars = {}) {
  if (lang && typeof lang === 'object' && !Array.isArray(lang)) {
    vars = lang
    lang = 'zh-CN'
  }
  const template = builtinTemplate(key, lang)
  if (!template) return null
  const builder = new PromptBuilder(template, lang)
  for (const [name, value] of Object.entries(vars || {})) {
    builder.with(name, value)
  }
  return builder.build()
}
