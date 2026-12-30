/**
 * 专家包运行时：把 WorkBuddy 专家的 md 正文拼成许愿台可用的系统提示，
 * 并给团队主理人补上「成员名册 + 怎么派活」；成员车道用 AsyncLocalStorage 记住角色。
 *
 * 为什么要适配层：WorkBuddy 专家的原文是写给它自己的运行环境的 —— 工具叫
 * Read / Write / Edit / Bash / Glob / Grep / Skill，产物叫「文档」。许愿台用
 * JSON 动作协议 + 自己的工具表（read_file / write_manuscript / save_blueprint…），
 * 原样喂进去模型会去调不存在的工具。这里做三件事，让原文一个字不改也能跑：
 *   ① 注入工具名对照（Read→read_file 等，tools.js 里同时有同名别名兜底）；
 *   ② 注入许愿台的落点说明（产物要写进项目数据，不是聊天里的 markdown）；
 *   ③ 团队包：把成员清单与派活方式告诉主理人（expert_team_dispatch）。
 */
import { AsyncLocalStorage } from 'node:async_hooks'

const roleStore = new AsyncLocalStorage()

/** 在某条子任务车道/一次运行里带上「成员角色」。 */
export function withMemberRole(role, fn) {
  if (!role) return fn()
  return roleStore.run(role, fn)
}
/** 当前上下文的成员角色（没有就是 null）。 */
export function currentMemberRole() {
  return roleStore.getStore() || null
}

/** 在团队包里按 id 找一个成员。 */
export function findMember(pkg, memberId) {
  const want = String(memberId || '').trim().toLowerCase()
  if (!want || !pkg || !Array.isArray(pkg.members)) return null
  return pkg.members.find((m) => String(m.id).toLowerCase() === want) || null
}

const TOOL_MAP =
  'Read→read_file、Write→write_file、Edit→edit_file（局部替换：path + old_string + new_string）、' +
  'Bash→run_command（也认 shell）、Glob→glob、Grep→grep、Skill→read_skill（参数 name=技能目录名）、' +
  'LS→ls / list_dir、TodoWrite→set_progress'

function landingText(mode) {
  if (mode === 'novel') {
    return (
      '小说项目：书名/简介/卖点 → write_book_detail；卷纲/章纲/设定条目 → write_doc_entry；' +
      '蓝图八格 → save_blueprint（其中「本章出场角色」= castRefs、「本章设定」= settingRefs，一行一条写「id｜名字」，写正文时这些卡会被自动带上）；' +
      '角色 → write_character；伏笔线索 → plant_thread；' +
      '章节正文 → write_manuscript（改章名/元信息用 patch_chapter_meta）；资料库 → write_library_doc；' +
      '查项目现状 → project_info / list_chapters / read_chapter / read_blueprint / list_threads / list_doc_entries / list_manuscript；' +
      '写某一章之前 → chapter_brief（一次拿齐章纲 + 蓝图 + 挂着的角色卡 + 设定 + 该收的线索怎么收 + 资料库参考片段 + 上章结尾；查资料库也可用 search_library）；进度 → set_progress。' +
      '**本章有蓝图、章纲或挂卡时，没读 chapter_brief / read_blueprint 就 write_manuscript 会被系统拦一次**；资料库参考是外部材料不是设定，别跟设定混。'
    )
  }
  return (
    '短剧项目：章节正文与分镜 → 对应工具（read_chapter / plan_shots / write_shot / write_shot_lines / write_character 等）；' +
    '出图/出视频/配音 → gen_* 系列（gen_shot_image / gen_shot_video / gen_shot_audio 等，会按审批档位先停在界面上等确认）；' +
    '查现状 → project_info / list_chapters / read_chapter / list_shots / read_shot；流程阶段 → flow_stage；进度 → set_progress。'
  )
}

function adaptBlock(mode) {
  return [
    '【许愿台运行环境（自动补充；与上文工具名/文档写法冲突时，以本段和下发的【工具表】为准）】',
    '- 你运行在「许愿台」桌面软件里。每一步只输出一个 JSON 动作对象，按许愿台的 JSON 动作协议执行，不要输出 Markdown 风格的函数调用或伪代码。',
    '- 输出协议（唯一合法格式）：每条只输出**一个** JSON 对象，不要 ``` 代码围栏、不要解释文字。四种形状：',
    '  {"thought":"我为什么做这一步","tool":"工具名","args":{...}}   ← 调一个工具',
    '  {"thought":"...","reply":"要对用户说的话"}                    ← 只回话',
    '  {"thought":"...","done":true,"reply":"这一轮干完了"}           ← 收工',
    '  {"thought":"...","progress":{"note":"写到哪、下一步做什么"}}   ← 记进度',
    '  长内容（如整章正文）放进 args 的字符串字段时，JSON 里换行要写成 \\n、双引号写成 \\"；一次写不完就拆成多次调用。',
    // 2026-12-23：成员模型（deepseek-v4.1-flash 等）把别的运行环境的工具名（ToolSearch / DeferExecuteTool / Task / AgentStop）当成本软件的工具，反复调用报「没有这个工具」，然后误判成「写回工具没注册」空转 185 步。这里把话说死。
    '- 许愿台**没有** ToolSearch / DeferExecuteTool / Task / AgentStop / SendMessage / WebFetch 这类工具（那是别的运行环境的叫法），不要输出它们；也不要输出原生函数调用块。',
    '- 要调工具就直接输出 {"tool":"工具名","args":{...}}，工具名只从下方【工具表】里取；表里有的（如 write_doc_entry / write_manuscript / set_progress）都是现成可用的，直接调即可，不要先去「搜索工具」。',
    `- 工具名对照（原文里的叫法 → 许愿台里可直接调用的工具名）：${TOOL_MAP}。可用工具以下方【工具表】为准；表里没有的工具不要调用。`,
    `- 产物落点：不要只把成果写在聊天里。${landingText(mode)}`,
    '- 只有确实要生成独立文件（例如导出 .md/.txt 给用户）时才用 write_file，路径写相对项目目录的路径；写入会被限制在项目目录/数据根允许的位置。',
    '- 原文里的「文档 / 文件 / 报告」在许愿台里通常对应上面的项目数据结构；用户要的是落进项目、界面上能看到的东西。',
  ].join('\n')
}

function rosterBlock(pkg) {
  if (!pkg || pkg.expertType !== 'team' || !pkg.members.length) return ''
  const lines = pkg.members.map((m) => {
    // WorkBuddy 成员的 displayName 常是作者品牌（如"鹏城信息AI专家"），profession 才是岗位名；
    // 名册里优先用岗位名，品牌名不同时括号附后。
    const role = m.profession || m.displayName || m.name
    const brand = m.displayName && m.displayName !== role ? `（${m.displayName}）` : ''
    const desc = m.description ? `：${String(m.description).replace(/\s+/g, ' ').slice(0, 140)}` : ''
    return `- \`${m.id}\` — ${role}${brand}${desc}`
  })
  return [
    '【专家团成员名册（自动补充）】',
    '你是这个专家团的主理人（统筹）。你可以把任务派给下列成员，每位成员在独立对话车道里、以他自己的角色 SOP 执行，做完只把结论与产出交回给你：',
    ...lines,
    '派活方式：调用工具 `expert_team_dispatch`，参数示例：{"member":"<成员 id>","task":"把任务、背景、输入、要求的交付物写清楚（成员看不到你现在的对话）","goal":"什么算做完"}。',
    '硬规矩（必须遵守）：',
    '1. 成员的专业活一律派活，不要自己做：写正文 / 写设定·大纲·蓝图 / 写角色 / 改稿 / 拆书扫榜 / 拆分镜 / 出图出片 等，都交给名册里对应的人。主理人自己只做：查项目现状（project_info、list_*、read_*）、派活、验收质量门、汇总、导出、向用户汇报。',
    '2. 用户每给一条新的执行指令（「继续」也算），第一步先调用 expert_team_dispatch 把当前阶段的活派出去；只有用户是在问进度 / 闲聊 / 要你汇总时，才直接回答。',
    '3. 如果你准备调用 save_blueprint / write_manuscript / write_doc_entry / write_character / write_shot / edit_file / write_file / run_command 这类「动手」工具：停，那是成员的活，改成 expert_team_dispatch 派给对应成员。（这些工具已从你的工具表里拿掉，成员车道里才有。）',
    '4. 一次只派一个成员，等结论回来、验收过质量门，再派下一个；需要多个成员就按阶段顺序逐个派。',
    '派活会消耗模型调用额度（按工具表的审批档位执行）。',
  ].join('\n')
}

/** 主理人（或单人专家）的系统提示正文。 */
export function buildLeadPrompt({ pkg, mode, catalog = '', extra = '' }) {
  return [
    String(pkg?.lead?.body || '').trim(),
    adaptBlock(mode === 'novel' ? 'novel' : 'drama'),
    rosterBlock(pkg),
    extra ? String(extra).trim() : '',
    `【工具表】\n${catalog}`,
  ]
    .filter(Boolean)
    .join('\n\n')
}

/** 团队成员的运行提示（成员 md 正文 + 角色声明 + 适配段 + 工具表）。 */
export function buildMemberPrompt({ pkg, member, mode, catalog = '' }) {
  const who = member?.profession || member?.displayName || member?.name || member?.id || '成员'
  const brand = member?.displayName && member.displayName !== who ? `（${member.displayName}）` : ''
  const head =
    `【你的角色】你是专家团「${pkg?.displayName || pkg?.name || ''}」的成员：${who}${brand}。` +
    '你由主理人派活，只负责自己的专业域；做不完或不归你管的，在结论里说清楚并交回主理人。' +
    '结束时用一段话给出结论/产出（主理人只看得到你的最后结论，看不到你的中间过程）。'
  return [
    head,
    String(member?.body || '').trim(),
    adaptBlock(mode === 'novel' ? 'novel' : 'drama'),
    `【工具表】\n${catalog}`,
  ]
    .filter(Boolean)
    .join('\n\n')
}
