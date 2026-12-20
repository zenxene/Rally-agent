# Needs-you 状态语义与 transcript 渲染（Alma 借鉴）

日期：2026-12-20。来源：Alma（yetone，闭源）产品语义借鉴，只借语义不作依赖。证据分级：事实=本仓代码读到；推断=由结构推得；未验证=未实跑/未真机看。

## 现状审计（事实）

Rally 已有大半零件，缺的是把它们收成一个一等状态：

- 状态派生已有：`src/shared/task.ts` 的 `derive()` 产出 11 种 `TaskDisplayStatus`（needs_answer / needs_gate / pending_approval / blocked / interrupted / failed / running / queued / done / cancelled / dropped），事实与展示分离。
- 通知已有：`src/main/notifications.ts` 在窗口失焦时对需要回答、需要确认、完成、失败、受阻发原生通知，点击跳回任务卡。**缺口：pending_approval（待批准）不发通知**——任务等批准时用户无感知，与 Alma「Needs you first + 推送」正相反。
- 问题变按钮已有：`QuestionCard.tsx` 选项渲染为按钮（A/B/C…），`GateCard.tsx` 处理确认门，ChatPanel 置顶未答问题。
- transcript 折叠已有：`AssistantContent.tsx` 相邻工具调用折叠成组（details/summary），保持 provider 块顺序，不是 scrollback。
- PresenceCapsule 已有 attention 计数与「N 项待你确认」副标题；Workstation 有「需处理」筛选 chip。
- **缺口：Needs-you 不是默认排序**。Workstation 全部视图按创建时间排，等你处理的任务混在列表里；attention 集合在 Workstation 与 PresenceCapsule 各写一份，语义靠巧合一致。

## 设计

单一语义源 `src/shared/needs-you.ts`，所有入口共用同一映射：

| 分组 | 状态 | 含义 |
|---|---|---|
| 等你处理 needs_input | needs_answer, needs_gate, pending_approval, blocked, interrupted, failed | 不经用户无法继续，或停在只有用户能解的状态 |
| 进行中 working | running, queued | 无需也无法用户介入 |
| 已结束 done | done, cancelled, dropped | 可归档 |

failed 归 needs_input 沿用既有 attention 语义（胶囊计数、需处理筛选一直包含它），不新造口径。

排序：等你处理组内**等待最久置顶**（waitingSince = attention/gate 的 escalatedAt，缺失时回落 updatedAt/createdAt）；进行中与已结束按最近活动倒序。

入口一致性：
- Workstation 全部视图按三组分节渲染（等你处理置顶）；显式筛选保持原时间序列表，用户明确选了筛选就不改他的序。
- PresenceCapsule attention 计数改走同一 `needsYou()`，删掉第二份手写集合。
- 通知补 pending_approval（「Rally · 待批准」），与 question/gate 同级；通知仍是任务事实的临时投影，不新造状态。
- Feed 不动：Feed 是信息流入面，Needs-you 是任务状态面，两者不混（Feed 里出现待办会污染阅读面）。

transcript 渲染：现有折叠+问题按钮已达 Alma 同形，本轮不改。后续可选（未做）：subagent 步骤一点即达的跳转锚点、排队下一条消息的可见队列——需先有对应数据面，不为渲染造假数据。

移动远程答复：Alma 靠 relay+移动端。Rally 现无移动端与 relay，本轮不做；通知点击跳回桌面任务卡是当前等价物。将来做远程答复时，Needs-you 分组即移动端列表的同一语义源，不另定义。

## 本轮实现与验证

- 新增 `src/shared/needs-you.ts` + `needs-you.test.ts`（4 测：映射完备、置顶与等待序、waitingSince 优先升级戳、计数）。
- Workstation 分组渲染、PresenceCapsule 共用语义、notifications 补待批准。
- 验证：单文件 vitest 4/4；`tsc -p tsconfig.web.json` 干净；全量 typecheck 有既存模型目录错误（packages/coding-agent 测试引用已下线模型），与本轮无关，未掩盖。
- 未验证：Electron 真机视觉（分组标题、动画布局）未看；Swift 端未同步此语义（Swift 任务面仍旧序），属本地验收面。
