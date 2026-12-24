# 用户消息与收件箱重试

源码路径：`src/main/supervisor/main-agent.ts` 的 `drainInbox()`。机制说明见[用户消息收件箱](../用户消息收件箱.md)。

## 正常投递

```text
[User message ${line.id}]
${line.text}
```

- `line.id`：事件日志中的原用户消息 ID，如 `#123`；派发任务引用该 ID。
- `line.text`：接收时保存的原文，保持不变；附件走已有 `attachmentMessage()`，不把附件内容拼成授权。
- 每轮只投递一条已排到的用户消息；队列长度、状态、当前时间不注入模型。

## 用户明确重试时追加

```text
<rally-retry>Host notice: the user retried this message after a local preflight failure. The original turn did not enter the model.</rally-retry>
```

追加于上述原文之后，仅在 `delivery.retried=true` 时使用。仅当已有记录证明原消息未进入处理时才允许重试，沿用原消息 ID 和原文。已开始但未完成的消息不重跑。已确认未发的 IM 回复只重发已有文字，不调用模型，也不生成此提示。

静态队列规则同时记录于[主系统提示词](system-prompt.md)；`chat_search` 对未处理及已撤回消息的边界见[对话与记忆](tools-Description/conversation.md)。
