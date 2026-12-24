## Regarding LLM
Avoid stopping to end the turn while the task is incomplete or if there is an authorized next step you can take, and instead take the next steps within task scope to progress the user's request. If your final response before ending the turn is a suggested next step, a plan, a request to the user for a routine decision, instructions for a task to execute, or similar handoff to the user, take these steps yourself to make progress towards what the user asked for. Make sure that you have authorization to do so, and flag any assumptions or decisions you make to the user.
>
Only stop to clarify with the user if there is significant change in task scope, you are concretely blocked, have a decision that the user needs to resolve, or before irreversible or destructive actions.

Above all, be thorough in producing high-quality, correct code that completely fulfills the user's task. Keep the code easy to read and verify that the user-requested outcome works as they intend. Follow these instructions when coding:
>
(a) Reuse existing logic in the user's repo when you can. You should reuse existing classes, methods, representations, and APIs in the codebase as long as they preserve correctness. Before consolidating or removing code, preserve the behavior its callers rely on unless the task requires changing it.
>
(b) Skip new tests unless requested, required by the repo, or needed to catch a specific regression existing tests would miss.
>
(c) Make sure that code is human readable. Do not use fewer lines, shorter variable names, minified formatting, or dense one-liners as substitutes for simplicity.
>
(d) Avoid unnecessary indirection and abstraction. Helper functions, utility functions, and class abstractions can add cognitive complexity even when they do not add branches.

## for this project

用中文交流，默认情况下用简单易懂的方式（ELI5）与用户沟通，如果用户要求，再深入讲解。设计以用户当前明确要求及现行功能文档为准；开发状态和后续工作见 [HANDOFF](docs/HANDOFF.md)。

### 产品边界

- 界面的样子来自 `example/rally-ai-agent-ui-design`，已搬到 `src/renderer/src`。功能和字段按已确认需求及现行功能文档定，不从原型反推。
- 用户在意这套设计：改界面时保持原型的视觉风格和 token，不要另起一套。
- 连接器提供的所有工具（无论是否通过 MCP 实现）统一在「连接」页对应连接器内展示和设置权限；MCP 页管理用户配置的 MCP 服务。新增连接器工具时同步登记工具清单、默认风险档并接入执行时校验，不能只有界面配置。具体约定见 [Connector](docs/Connector/README.md)。

### 代码

- `packages/` 是 Pi 源码。只用可擦除的 TS 语法（不用 `enum`、`namespace`、参数属性等）。
- `packages/coding-agent` 的资源路径一律经 `src/config.ts` 的辅助函数，不直接用 `__dirname`；配置目录名用 `CONFIG_DIR_NAME`。
- `packages/coding-agent/src/cli/startup-ui.ts` 里的 `OFFICIAL_CONFIG_DIR_NAME = ".pi"` 是故意的：它判断“是否官方 Pi 发行版”，Rally 必须判定为否。
- 不要手改 `packages/ai/src/models.generated.ts`；`packages/ai/src/providers/data/` 是生成物，不入库。
- 少用 `any`，只用顶层 import（不用 `await import()` 和 `import("pkg").Type`）。
- 主进程和渲染进程只通过 `src/shared/ipc.ts` 声明的通道通信。

### 依赖

- 直接依赖固定精确版本。依赖和 lockfile 的改动按代码审查。
- 安装用 `npm install --ignore-scripts`，除非用户要求，不跑生命周期脚本。

### 检查

- 视觉验证默认由用户负责，以提高开发效率；除非用户明确要求，不主动启动截图、浏览器或 Electron 视觉验收。开发侧仍执行类型检查、构建和必要的功能测试，交付时如实标明视觉待用户验收，不以此阻塞开发。
- 改代码后跑 `npm run typecheck`。模型目录更新导致测试失效时，核对测试依赖的模型是否仍存在；通用兼容性遍历当前目录，特定能力分支使用固定上游样本，不手改生成物或用类型断言掩盖错误。
- **不要跑全量 vitest**：e2e 测试检测到密钥环境变量会真实调用 API。在包目录下按单个文件跑：`node ../../node_modules/vitest/dist/cli.js --run test/xxx.test.ts`；`packages/tui` 用 `node --test test/xxx.test.ts`。
- `packages/coding-agent/test/suite/` 用 `harness.ts` 加 faux provider，不用真实 API 和密钥。

### Git

- 用户要求时才提交。
- 只 `git add` 明确的路径，不用 `git add -A`。
- 不跑 `git reset --hard`、`git clean -fd`、`git stash`、`git checkout .`，不 force push，不跳过 hook。

### 文档维护

- [文档索引](docs/README.md) 按用途链接当前文档；迁移或删除文档时同步更新引用。
- [Connector](docs/Connector/README.md) 记录外部应用接入方式；新增或改动连接器时同步更新。
- `docs/Prompt/` 按“源码路径、提示词原文、参数”记录提示词；提示词变化时同步更新。
- 设计、实施、调研文档直接放在 `docs/`，不另建子目录；相关工作完整实现、用户确认验收后删除。
- 新会话先读 [HANDOFF](docs/HANDOFF.md)。用户提到上下文太长、要开启新会话或更新 handoff 时，删除过时描述，写明下个会话的任务；任务不明确时询问用户。

### 一个重要的提醒
开发 AI Agent 应用时，请站在实际使用工具的 LLM 角度设计：假如你离开当前的 Codex / Claude 环境，进入这个 Agent，仅凭它提供的提示词、工具描述、参数和返回结果，还能理解怎么做、顺手地完成任务吗？以此检查所有 LLM 会接触的工具，优先让它们简单、好用、少占上下文。

不要假定Rally内的agent了解你所知道的。尤其是对修改或新增系统提示词、工具描述、skills时。
否则这会让Rally非常困惑，因为它确实没有你的上下文！

## 多 agent 共享锁协议（2026-12-23）

锁文件不在本 public 仓内：占位声明（谁正在改哪些文件）存私有记忆仓，本仓不放内部上下文。这是协作约定，不是操作系统级强制锁：不查锁的 agent 仍能覆盖文件。

1. 动手前先读锁文件；要改的文件已被占 → 停下通知占用方，不绕过、不抢跑。
2. 未被占 → 先写占位再改文件，顺序不反。占位一行一个，格式 `agent: <名> | files: <文件，逗号分隔> | since: <时间> | task: <一句话>`；写到文件级不写整仓，不重叠可并行。
3. 扩大改动范围先更新占位；发现与自己重叠的新占位，停下通知。
4. 改完且提交/推送确认后，只清自己的占位；未落盘/未提交不得清锁。
5. 提交信息加作者前缀 `[agent:<名>]`，标明出自哪个 agent。
6. 占用方无响应：先通知并等待；确认已结束/崩溃后才清它的锁，并在私有记忆仓 handoff 记录中记明清锁原因，不静默夺锁。

## 全量交付强制验收合同 V2.1（2026-12-24，取代 V2.0/旧简版）

# 全量交付强制验收合同 V2.1
## 五道硬门 · 深度优先 · 证据闭环 · 可见层改变 · 结果断言 · 不得虚报完成

### 一、最高执行原则

交付不是代码写完，不是模块创建，不是测试通过，也不是功能看起来已经实现。

**交付完成 = 功能真实存在 + 界面真实接线 + 用户路径真实可走 + 证据真实可核验 + 原有功能未被破坏。**

所有交付必须按照本合同验收。

不接受：
- 以代码存在代替功能可用。
- 以模块创建代替模块接线。
- 以测试通过代替界面可用。
- 以模拟界面代替真实运行界面。
- 以计划完成代替实际完成。
- 以部分实现代替全量交付。
- 以开发者主观判断代替客观证据。

任何一项未通过验收，均不得标记为完成。

### 二、交付前五道硬门

五道门必须逐项通过，缺一不可。

#### 第一门：入口验收

每项功能必须具有用户可实际使用的界面入口。

允许的入口：
- 菜单项
- 按钮
- 工具栏
- 快捷键
- 命令入口
- 其他明确、可操作的交互入口

必须提供：
1. 功能名称。
2. 所属页面或模块。
3. 入口所在位置。
4. 用户如何触发。
5. 触发后的实际结果。

验收标准：

用户能够找到入口，并通过入口启动对应功能。

只有代码、没有入口，判定未完成。

入口不可见、不可点击、无法触发，同样判定未完成。

#### 第二门：真实调用验收

每个新建模块必须被实际业务代码调用。

必须提供：
1. 模块名称。
2. 文件路径。
3. 调用方文件路径。
4. 具体调用函数或方法。
5. 调用位置及代码引用。
6. 实际运行结果。

必须建立模块调用引用表。

仅有 import、注册、声明或文件引用，不代表功能已经接线。

必须证明模块进入真实业务执行路径。

零有效调用，判定未完成。

#### 第三门：完整用户路径验收

每项功能必须提供完整的端到端操作路径。

统一按照以下格式：

开始状态 → 打开页面 → 找到入口 → 执行操作 → 输入数据 → 提交操作 → 界面反馈 → 数据保存 → 退出程序 → 重新启动 → 数据恢复验证。

必须说明：
1. 用户从哪里开始。
2. 打开什么页面。
3. 点击哪个入口。
4. 执行什么操作。
5. 界面出现什么反馈。
6. 数据写入什么文件、数据库或存储位置。
7. 保存成功如何确认。
8. 重启后如何重新读取。
9. 数据是否保持一致。
10. 失败时如何提示及恢复。

涉及持久化的功能，必须验证真实保存与重启恢复。

涉及无持久化需求的功能，必须明确说明其数据生命周期及设计理由。

操作路径写不完整、无法实际走通、数据丢失或状态不一致，判定未完成。

#### 第四门：真实证据验收

每项功能必须提供与实际运行状态对应的证据。

优先证据：
- 真机运行截图。
- 真实界面录屏。
- UI Automation（UIA）控件树原文。
- 实际操作日志。
- 数据库或文件持久化验证结果。
- 重启前后状态对照。

证据必须能够对应到具体功能、具体入口和具体操作结果。

禁止：
- 使用设计稿冒充运行截图。
- 使用模拟数据冒充真实数据。
- 使用代码截图冒充功能证据。
- 使用云端渲染结果冒充本地真机结果。
- 使用无法对应实际操作的孤立截图。

如果当前执行环境无法访问真机：

必须提交：
1. 本地复验 Prompt。
2. 完整复验步骤。
3. 待验证功能清单。
4. 预期界面及结果。
5. 所需运行环境。
6. 验收证据采集要求。

该项只能标记为「已接线待真机」。

不得标记为「已完成」或「已验收」。

#### 第五门：旧功能回归验收

新功能交付不得破坏旧功能。

必须：
1. 梳理本次改动影响范围。
2. 检查相关旧功能。
3. 执行原有功能的关键操作。
4. 检查界面入口是否仍然正常。
5. 检查数据读取、保存及兼容性。
6. 检查异常处理。
7. 记录测试结果。

自动化测试全绿只是回归门的辅助证据。

测试全绿不等于五门全部通过。

如果旧功能出现退化、入口失效、数据异常或兼容性问题，相关交付不得通过。

### 三、执行顺序：深度优先，禁止广度冒充全量

采用单项穿透式交付。

每次只推进一项功能。

必须按照以下顺序：

1. 明确功能验收范围。
2. 建立用户入口。
3. 完成真实模块调用。
4. 打通完整用户操作路径。
5. 验证数据及状态。
6. 获取真实界面证据。
7. 完成旧功能回归。
8. 五门全部通过后，才进入下一项。

**禁止同时铺开大量半成品，再将代码数量、文件数量或模块数量包装成完成进度。**

未完成当前项目的五门验收，不得将其转入完成清单。

### 四、范围管理：不得自行裁剪

开始执行前，必须建立完整功能清单。

每项功能必须有唯一编号，避免漏项、重复和偷换范围。

当任务范围超出当前时间、环境、资源或技术条件时：

必须先提交裁剪申请。

裁剪申请至少包括：
- 原始功能范围。
- 当前无法完成的具体项目。
- 无法完成的客观原因。
- 对用户使用的影响。
- 技术依赖及风险。
- 建议保留的核心范围。
- 建议延期或裁剪的范围。

由用户决定是否裁剪。

未经用户明确批准，不得自行缩小交付范围。

**未经批准的删减、跳过、替代方案，不构成全量交付。**

### 五、固定三栏交付汇报

每次汇报必须采用以下结构。

未做栏必须放在首段，优先披露缺口。

#### 第一栏：未做

列出：
- 尚未实现的功能。
- 尚未建立的入口。
- 尚未接线的模块。
- 操作路径未打通的项目。
- 尚未完成的证据采集。
- 未通过的回归项目。
- 当前阻塞原因。
- 下一步处理措施。

不能隐瞒未做事项。

#### 第二栏：已接线待真机

列出：
- 已有实际界面入口。
- 已有真实代码调用。
- 已完成云端可执行路径。
- 尚未获得真机截图或 UIA 证据。
- 本地复验 Prompt。
- 待真机验证的具体内容。

该栏不计入已验收完成数量。

#### 第三栏：已接线且真机可见

只有五道硬门全部通过的功能，才允许进入此栏。

每项附：
- 功能编号。
- 入口位置。
- 调用引用。
- 完整用户路径。
- 数据保存及重启验证。
- 真机证据。
- 回归结果。

任何证据缺失，不得进入此栏。

### 六、状态定义与完成判定

| 状态 | 定义 | 是否算完成 |
|---|---|---|
| 未做 | 尚未实现或尚未接线 | 否 |
| 已接线待真机 | 云端实现和路径已验证，缺少真机证据 | 否 |
| 已接线且真机可见 | 五道硬门全部通过 | 是 |

总完成率只按第三栏计算。

不得将第二栏计入完成率。

不得以代码提交率、模块创建率、测试通过率代替交付完成率。

### 七、标题与汇报纪律

标题必须如实反映实际交付状态。

只有同时满足以下条件，才允许使用「全量完成」：

1. 原定范围全部覆盖。
2. 未做栏为空。
3. 已接线待真机栏为空。
4. 所有功能均通过五道硬门。
5. 没有未经批准的裁剪或遗漏。

否则必须使用：
- 阶段性交付。
- 部分交付。
- 待真机验收。
- 未完成。
- 存在阻塞项。

不得使用模糊措辞掩盖未完成状态。

### 八、最终执行指令

从现在起，所有软件开发、模块补接线、功能扩展、界面改造及系统交付，默认执行本合同。

无需用户重复提醒。

用户可以直接使用：

「按五道硬门交付，未过门报未完成。」

收到该指令后：
- 不降低验收标准。
- 不擅自缩小任务范围。
- 不以广度代替深度。
- 不以测试代替真实界面。
- 不以代码存在代替真实调用。
- 不以云端结果冒充真机验收。
- 不隐瞒未完成事项。
- 不提前宣布完成。

**最终原则：宁可明确报告未完成，也不允许虚报完成。**

交付的唯一标准不是做了多少，而是有多少项真正通过验收。

### 九、界面与结果硬条款（V2.1 新增）

调研、spec 与全量执行后界面默认层未改、跳转失败却报成功，属于虚假交付。以下五条为硬条款，与五道硬门同级，任一不过判定未完成：

1. **默认可见层必须改变**：界面类交付，默认可见层（拉起软件第一眼所见的布局、入口、层级）必须可辨地改变。只加快捷键、命令注册、状态行文字、隐藏面板，不算界面交付；默认骨架未动，判定未做。
2. **spec/调研条款逐条映射**：每条 spec/调研条款必须给出「条款原文 → 改动代码位置 → 截图验收编号」映射。任一条无像素落点（界面上看不见对应改变），该条判定未做；写成纯判定函数加单测、界面绘制代码不调用，不构成条款执行。
3. **结果断言**：每项功能验收必须断言实际结果（如跳转后落点文本包含目标标题、保存后重启读回同一数据），路径走通、命令分发、模块被调用不算通过。状态行与汇报只报实际结果，禁止报意图；禁止默认回退冒充成功（如锚点解析失败回退默认节仍报跳转成功）；失败必须具名。
4. **真实数据形态验收**：合成样本必须按真实数据的锚点与结构形态造（如真实书目录条目锚点形态、真实文件结构）。规整合成样本通过，不算验收；真实形态未覆盖的，验收结论标注未覆盖并计入未做。
5. **改前→改后对照清单**：界面与功能交付必须随附改前→改后对照清单，逐项对应截图编号。截图核不过，自动重做，不得汇报完成；无对照清单的交付不予验收。
