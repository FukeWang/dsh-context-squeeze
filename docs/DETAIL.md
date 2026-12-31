# 上下文压缩（context squeeze）

把会话里"已经过时的那几轮"压成一份**结构化检查点**，让模型后续只读到摘要；最近几轮保持原文，需要精确细节时 Agent 用 `expand_context` 把原始对话读回来。完整对话始终留在会话日志和界面里，不会被删除。

## 它做什么

每轮对话结束、Agent 空闲时：

1. 选出 surface 上**超出保留窗口**的最老一段（默认保留最近 2 轮原文）；
2. 切点自动对齐到 tool-call / tool-result 成对的位置，不会把一次工具调用劈开；
3. 用**本插件自己的提示词**（不是 Harness 的 compact 提示词）把这段转录压成一份固定结构的检查点：用户目标、已定决策、关键事实、文件与产物、错误与结论、未完成事项、可展开线索；
4. 通过 Harness 公开的 surface 替换原语（`surfaceOp: { op: 'replace' }`）把这段历史换成一条摘要消息，同时写下 `compaction/summary` 记录（含被替换的 token 数、摘要调用用量）。

之后每次模型请求都由 surface 派生，所以模型看到的是摘要 + 最近几轮原文；会话日志、界面里的完整历史都不变。

## 展开工具 `expand_context`

```
expand_context({ id?: "squeeze-…", query?: "关键词", maxChars?: 8000 })
```

- 不带 `id`：列出当前会话已压过哪些片段（id、轮次范围、被替换的 token 数、摘要首行）。
- 带 `id`：把该片段的原始消息按序返回（按 `maxChars` 截断）。
- 加 `query`：只返回提到该关键词的消息，适合精确找一条命令、某个文件路径或一段报错原文。

摘要消息里会写明 `id`，模型看到后就能按需展开。

## 配置

行配置写在 `cordis.patch.yml` 的 `context-squeeze` 行里（没有 schema，插件自己校验并夹取范围）：

| 字段 | 默认 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 总开关。 |
| `retainTurns` | `2` | 最近 N 个已完成轮次保持原文。 |
| `maxRegionChars` | `60000` | 单次压缩的输入上限；超出时只压最老的一部分，剩下的等后续轮次。 |
| `minRegionChars` | `1200` | 小于这个量就跳过（不值得为它多花一次模型调用）。 |
| `maxSummaryTokens` | `null` | 摘要输出硬上限。默认 `null`（也接受 `0` 或 `'unlimited'`）表示插件不设上限，交由路由/模型自身的默认输出上限决定；设为正整数时启用硬上限，夹取范围 `128`～`262144`。 |
| `messageChars` | `4000` | 摘要时单条消息的截断长度。 |
| `expandChars` | `8000` | 展开工具的默认预算。 |
| `expandMaxChars` | `24000` | 展开工具的硬上限。 |
| `timeoutMs` | `180000` | 摘要调用超时。 |

## 限制与注意

- **不压缩固定开销**：system prompt、工具 schema、运行时上下文仍然完整，这部分压不掉。
- **保留尾部**：最新 `retainTurns` 轮永远是原文；当前进行中的轮次不会被压缩。
- **每轮最多压一段**：空闲时只处理一段，积压很多时会随轮次逐步追上，不会一次性长时间卡住。
- **摘要不划算就不提交**：如果摘要 token 数 ≥ 原文的 90%，保留原文、不写入替换。
- **摘要长度与截断处理**：默认不设硬上限（`maxSummaryTokens: null`）时，提示词给出约 1500～2500 token 的软目标，并明确允许为保留完整信息超出参考值；若模型仍因路由/模型默认上限返回 `max-tokens` 但正文非空，摘要会被保留（同时在 stderr 打警告），只有正文为空或调用报错才丢弃。若你自己设了正整数 `maxSummaryTokens`，同样的非空保留规则也适用。`maxSummaryTokens` 为 `null` 时，`compaction/summary` 记录里不会写入 `maxTokens` 字段。
- **摘要质量是瓶颈**：压缩会丢细节，展开工具负责找回；如果发现 Agent 频繁展开，优先把 `retainTurns` 调大；如果你手动设过较小的 `maxSummaryTokens`，也可以把它调高或设回 `null`。
- **运行日志可观测**：插件启动、每次压缩成功、每次摘要失败都会输出一行 `console.log` / `console.warn`（形如 `[context-squeeze] active: ...`、`[context-squeeze] squeezed session ...`、`[context-squeeze] summarization failed for session ...`），直接写到宿主进程 stdout/stderr，不会只进不可见的内部 logger。
- **与内置 `/compact` 共存**：两者都写标准的 `compaction/*` 记录，互不冲突；本插件持续把压力压低后，内置自动压缩通常不会再触发。
- **可审计**：每条摘要都带 `compaction/summary`，其中 `shadowedTokenCount` 是被替换原文的估算 token，`usage` 是摘要调用本身的 token 用量——这两项就是压缩效果的账本。
- **子代理会话不处理**（`origin: "subagent"`），避免干扰临时子会话的生命周期。

## 验证状态

- 离线测试（假 session 实现 surface 替换语义）：切段、保留窗口、tool-pair 平衡、字符上限、摘要调用参数、写入 `compaction/start|summary|end`、替换消息、`expand_context` 的列表/展开/过滤/未知 id、不划算摘要拒写、surface seq 非单调时的选段——共 38 项断言全部通过。
- `0.1.1` 新增回归测试（`npm test`，6 组用例）：默认与 `null`/`0`/`'unlimited'` 不设上限时请求和 `compaction/summary` 均不含 `maxTokens`、正整数上限与 `[128, 262144]` 夹取、`max-tokens` 非空摘要保留、空摘要与 `error` 拒写、`expand_context` 列表与原文展开。另用真实会话片段对 DeepSeek 流式接口做过对照：1200 上限下 `stop_reason: max_tokens` 被丢弃，不设上限后 `end_turn` 完整返回并落库。
- 代码热更新已验证：改完 `squeeze.js` 后用 Plugin Manager 关/开一次插件，加载的确实是磁盘上的新代码（用临时标记字符串在运行中的工具 schema 上确认过），因此修好的选段逻辑已生效，不需要重启 Harness。
- 已安装到 `web` profile：插件行 `include:context-squeeze`，`fiberPhase: active`；`expand_context` 已注册并且实际调用成功（返回"当前会话还没有被压缩的片段"）。
- 真实会话里的第一次压缩在"本回答所在轮次结束、Agent 空闲后"自动执行；之后可用 `expand_context`（不带 id）列出片段，或在对话里看到压缩卡片来确认。
