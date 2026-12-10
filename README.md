# xingchi-turn-guard-dsh

DSH（DeepSeek Harness）插件：遇到星驰网关的**轮数上限**（HTTP 400 turn-limit）错误时，
用 DSH 原生的持久化压缩把较旧的一段历史压掉，再重试请求。

它**不会**绕过网关限制、伪装客户端身份、改写 provider 的 HTTP 流量，也不会吞掉其他错误。

## 做法

1. 在 `agent/request-error` 上认出「星驰的轮数上限」这一种明确错误（按 provider 路由 + 错误文案）
2. 从错误里读出对方报的上限，放进内存记一小时（配合 `limitMargin` 留安全余量）
3. 选一段**工具调用/结果边界完整**的旧历史，走 DSH 自己的 compaction 事务落一个检查点
4. 让 agent loop 重试

任何一步不成立（读不出上限、历史无法安全压缩、压缩失败、重试用尽），原错误原样透传。

## 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `provider` | `custom` | 星驰所在的 provider 路由 id |
| `gatewayHost` | `api.xingchiapi.com` | 网关主机名，用于识别错误来源 |
| `limitMargin` | `5` | 压缩后给上限留的安全余量（≥1） |
| `maxRetries` | `2` | 每个 agent turn 最多重试几次 |

## 安装

本包自带 `dsh.bundle.patch`，装成 profile 依赖即会被宿主自动展开。

## 许可

MIT
