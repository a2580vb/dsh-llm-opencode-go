# 本地网关

> 返回 [README](../README.zh-CN.md)。

本地网关是本插件拥有的一个可选 HTTP 监听。它让本机上的程序——OpenAI 兼容客户端、Anthropic 客户端，或另一个 DSH 实例——使用这条路由已经提供的模型，而不必拿到 OpenCode Go 的密钥。

它默认关闭。`gatewayEnabled` 启动它；`gatewayHost` 选择一张网卡，默认 `127.0.0.1`；`gatewayPort` 默认 `8787`，填 `0` 则交给系统分配。开关关闭时插件不创建监听，也不保留请求缓冲。`0.0.0.0` 与 `::` 一律拒绝：模型端点是一个监听面，「所有网卡」必须是读者点名一张网卡之后才成立的决定。

## Endpoint

| Endpoint | 它做什么 |
|---|---|
| `POST /v1/chat/completions` | 转发到由 `baseURL` 推导出的 Chat Completions 端点 |
| `POST /v1/responses` | 转发到 Responses 端点 |
| `POST /v1/messages` | 转发到 Messages 端点 |
| `GET /v1/models` | 用本插件已经建好的目录回答 |

不带 `/v1` 的路径也接受，方便把 base URL 配成网关根地址。

## Token

每次调用都需要网关 token，放在 `Authorization: Bearer <token>` 或 `x-api-key: <token>` 里（每个端点两种都接受）。配置页可以生成，也可以粘贴；无头部署可以通过 `gatewayTokenEnv` 提供明文 token。

生成的 token **只显示一次**。插件保存的是它的 SHA-256 校验值——从来不是 token 本身——存放在 `gatewayTokenEnv` 指向的凭据位置。页面会说明当前生效的是校验值，还是启动环境提供的明文；之后不会再返回它的值。丢掉 token 只能重新生成，旧 token 在下一次请求时失效。

没有配置 token 的网关仍然监听，但所有调用都回答 `503`。启动环境提供的 token 胜过存储；页面会点名这一层，而不是给一个不会被读取的 token。

## 客户端示例

```sh
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer $OPENCODE_GO_GATEWAY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"model":"glm-5.3","stream":true,"messages":[{"role":"user","content":"hello"}]}'
```

OpenAI 兼容客户端把 base URL 设为 `http://127.0.0.1:8787/v1`，API key 填网关 token。Anthropic 客户端把 base URL 设为 `http://127.0.0.1:8787`，token 相同。另一个 DSH 实例可以把本插件的 `baseURL` 指向 `http://127.0.0.1:8787/v1`，用 `modelSource: discover`，并把自己的 `apiKeyEnv` 指向网关 token；网关的 `/v1/models` 会带发现所需的 `limit`、思考阶梯和 `api` 键。

## 变体与用量

`<模型>@<变体>` 可以作为模型 id 使用：它会被换回基础 id，客户端没有显式给 effort 时注入变体的 effort。Messages 只有在 body 带 `max_tokens` 且预算放得下时才注入 thinking，否则 JSON 保持原样。除非 `gatewayExposeVariants` 为假，变体会出现在 `/v1/models`。

网关调用记入同一张本地用量表，来源为 `gateway`，所以用量界面会显示 **按来源** 的一张表：DSH 客户端要了多少、网关要了多少。服务计量的额度由两者共享，因为花的是同一份订阅。客户端主动放弃的调用不计数；上游拒绝计入失败。

## 网关不做什么

- **不做协议转换。** 客户端选哪条路径就用哪种协议；除变体别名和（`gatewayRecordUsage` 打开时的）Chat Completions `stream_options.include_usage` 外，body 原样通过。
- **不做协议 fallback，也不自动重试。** 上游拒绝按原状态码与响应体回传。
- **不执行工具。** 工具调用由客户端自己分派，网关不运行任何东西。
- **不暴露 Harness。** 它不提供 Web 客户端、会话、文件或插件的设置端点。

## 安全

监听只绑定一个具体地址，默认回环。带 `Origin` 的请求一律拒绝，不提供 CORS；回环绑定只接受回环 authority。绑到非回环地址时，每个调用者仍然需要 token，而且流量在网络上走明文 HTTP；路径不可信时请在前面放 TLS 或隧道。

网关 token 就是花费能力：拿到它的人可以调用这个账户上的模型。轮换方式是生成新的 token，并让它远离日志与 shell 历史。

## 排错

| 现象 | 大概率原因 |
|---|---|
| `503 gateway_token_missing` | `gatewayEnabled` 打开了，但还没有配置 token；在页面上生成一个 |
| `401 gateway_unauthorized` | 客户端没带 token，或带了一个与已存校验值不匹配的 token |
| `503 credential_unavailable` | 插件自己的 OpenCode Go 密钥解析不到；网关没有另一份上游凭据 |
| 页面上出现 `EADDRINUSE` | 端口被别的进程占用；换一个 `gatewayPort` |
| 客户端连上了但收到 `404` | base URL 不对；OpenAI 客户端要加 `/v1`，Anthropic 客户端不要 |
