## 目标
修复已选全自动但写作 Agent 在既定任务中反复问「要继续吗」的问题，使审批执行策略与模型收到的当前档位一致。

## 验收
- 本地 HTTP 假模型捕获真正的 agentSend 请求：full/auto/step 各自收到匹配的模式说明。
- 全自动说明要求在用户已指定范围连续推进、章/批完成后记进度继续，保留明确任务范围、共写档位、候选模式及实际阻塞条件。
- 能力层显式覆盖档位时，模型提示与执行采用同一个有效档位。
- 全自动两次文字修改确实落盘且没有 need-confirm；逐步模式仍生成 pending。
- targeted tests、完整 npm test、语法检查通过，审阅仅本次 diff。

## 步骤
1. 已查真实项目：agent.mode=full，approval.level=inherit，pending=null；历史中模型回复「要接着往下改吗？」。
2. 新增本地请求边界回归，先运行确认缺少审批档位说明而失败。
3. policy 提供模式提示，runOneLoop 将有效档位传入 askModel，overlay 后追加；小说人设的逐章停顿改为按档位决定。
4. 运行测试并回读修改，说明当前运行进程需重启后加载 core 修改。

## 风险
- 全自动不等于任意扩大创作范围，仍遵守作者已定设定、主笔/辅助/跟随及候选落库设置。
- 模型本身有随机性，本地测试证明请求正确及执行审批行为；不把假模型测试描述成真实模型永不提问。
- 不触动额外审批名单、重复调用守卫、方案模式或真实小说数据。
- 工作区已有发布遗留 docs/index.html、scripts/pack-win.mjs 修改；保持原状，不 stash/reset、不提交发布。本次原地最小改动并留快照，避免隔离分支打断开发目录。

## 验证结果（2026-12-12）
- 修复前：5 个模式/覆盖组合均报「最终 SYSTEM 缺少实际有效审批档位」；真实文字工具链已可自动执行，证实断点在提示传递。
- 修复后：定向测试 21/21，通过 full/auto/step 及两种全局覆盖组合；full 两次改名落盘且零 need-confirm，step 正常 pending。
- npm test：160/160，0 fail，约 6.1 秒。
- node scripts/check-syntax.mjs：584 个 JS，0 语法错误；git diff --check 通过，仅提示原有行尾转换。
- 当前运行实例未重启；core 注入逻辑完整生效需重启。此次没有真实模型随机输出验收，没有重新打包或发布。

## 第二轮遗漏修复（2026-12-12 14:02）
- 用户反馈重启后仍提问。进程26040于11:47:32启动，晚于v84改动；此轮不再归因为未加载旧修复。
- 真实历史13:47、13:48的重复add_chapter触发runOneLoop历史同参数守卫；该分支绕过shouldAsk直接创建pending，对full也弹确认。另有模型回复把用户跳过一个动作误当停止整个补章任务；没有把所有自然语言提问都宣称解决。
- v85：full/never下重复写动作仍不执行，改为历史结果反馈给模型，清理未执行的原生调用队列，先核对当前状态；单轮累计三次纠偏后返回action=stuck/reason=stuck，避免目标续跑空转。其他档位及额外审批沿用原规则。
- 红：新增两项回归在旧代码分别得到need-confirm及缺少stuck；绿：定向23/23、完整162/162、584个JS零语法错误、diff检查通过。
- 测试仅本地HTTP假模型和临时作品。真实用户项目此时仍有工具记录更新（最后14:01:01），保留其进程，未重启、未声称v85已在当前实例生效。下次完整重启加载v85。
- 回滚v85仅恢复core/agent/index.js.v85-autoguard.bak.js；v84的提示修复继续保留。无提交、打包、发布。

## 回滚
恢复 core/agent/index.js.v84-approvalprompt.bak.js、core/agent/policy.js.v84-approvalprompt.bak.js、prompts/novel-agent.md.v84-approvalprompt.bak.md；删除新增 tests/agent-approval-prompt.test.js 即可撤回此次代码。运行中软件不主动重启，避免打断用户任务。
