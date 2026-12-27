# bizos2api

OpenAI / Anthropic 兼容网关，转发到 **BizOS 云端 native 模型通道**。

上游：`POST https://bizos-ai.com/api/desktop/v1/model/stream`（协议 `bizos.model.v1`，SSE）

---

## 快速开始

```bash
# 1. 前置条件
#    - 已安装并登录 BizOS.app（凭证从本地 safeStorage 读取）
#    - 出网需走代理：本机 Clash Party mixed-port = 127.0.0.1:7890
#      （TUN 模式下直连 bizos-ai.com 会 Cloudflare 521）

# 2. 启动
cd ~/Documents/bizos2api
BIZOS2API_KEY=sk-your-key ./run.sh

# 3. 冒烟测试
node test/smoke.js http://127.0.0.1:8787
```

## 调用

```bash
# OpenAI
curl http://127.0.0.1:8787/v1/chat/completions \
  -H 'authorization: Bearer sk-your-key' \
  -H 'content-type: application/json' \
  -d '{"model":"mimo-v2.6-flash","messages":[{"role":"user","content":"hi"}]}'

# Anthropic
curl http://127.0.0.1:8787/v1/messages \
  -H 'x-api-key: sk-your-key' \
  -H 'content-type: application/json' \
  -d '{"model":"mimo-v2.6-flash","messages":[{"role":"user","content":"hi"}]}'

# 模型目录（只含当前套餐可用的）
curl http://127.0.0.1:8787/v1/models -H 'authorization: Bearer sk-your-key'
```

也支持 `"stream": true`（OpenAI chunk / Anthropic SSE 事件）。

## 工具调用（function calling）

上游支持完整的工具调用闭环，网关已做双向转换。

```bash
# OpenAI 风格
curl http://127.0.0.1:8787/v1/chat/completions \
  -H 'authorization: Bearer sk-your-key' \
  -H 'content-type: application/json' \
  -d '{
    "model":"mimo-v2.6-flash",
    "messages":[{"role":"user","content":"上海天气?"}],
    "tools":[{"type":"function","function":{
      "name":"get_weather",
      "description":"查天气",
      "parameters":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}
    }}]
  }'
# → message.tool_calls[].function.arguments = "{\"city\":\"上海\"}", finish_reason="tool_calls"

# 回填结果
  -d '{
    "model":"mimo-v2.6-flash",
    "messages":[
      {"role":"user","content":"上海天气?"},
      {"role":"assistant","tool_calls":[{"id":"call_xxx","type":"function","function":{"name":"get_weather","arguments":"{\"city\":\"上海\"}"}}]},
      {"role":"tool","tool_call_id":"call_xxx","content":"28C 晴"}
    ],
    "tools":[...]
  }'
```

Anthropic 风格用 `tools:[{name,description,input_schema}]`，
响应是 `content:[{type:"tool_use",id,name,input}]` + `stop_reason:"tool_use"`，
回填用 `{role:"user",content:[{type:"tool_result",tool_use_id,content}]}`。

流式：OpenAI 用 `delta.tool_calls[]`；Anthropic 用
`content_block_start(type=tool_use)` → `content_block_delta(input_json_delta)` → `content_block_stop`。

**注意**：上游账户**同时对话上限 = 1**，网关已内置串行队列（`BIZOS2API_CONCURRENCY`，默认 1）。
并发请求会排队，不会丢。

## 图片输入（多模态）

上游支持图片，格式是 OpenAI 的 `image_url` 块 + `data:` URL：

```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H 'authorization: Bearer sk-your-key' \
  -H 'content-type: application/json' \
  -d '{
    "model":"mimo-v2.6-flash",
    "messages":[{"role":"user","content":[
      {"type":"text","text":"这张图里是什么颜色?"},
      {"type":"image_url","image_url":{"url":"data:image/png;base64,iVBORw0K..."}}
    ]}]
  }'
```

限制（服务端授权，见 `bizos.image-input.v1`）：
`image/png` `image/jpeg` `image/webp`；单图 ≤ 5 MiB、每条消息 ≤ 4 张、每请求 ≤ 16 张、
单请求图片总量 ≤ 12 MiB、像素 ≤ 4000 万、最长边 ≤ 16384。
远程 `http(s)` URL **不被上游接受**，必须先内联成 `data:` URL。

网关内部会把图片块转成上游格式 `{type:"image", source:{type:"base64", media_type, data}}`
（用错格式上游会回 `400 INVALID_IMAGE_INPUT`）。

## 路由

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/v1/models` | OpenAI 模型列表，仅当前套餐可用 |
| POST | `/v1/chat/completions` | OpenAI 兼容（含 stream） |
| POST | `/v1/messages` | Anthropic 兼容（含 stream） |
| GET | `/healthz` | 健康检查 + lease 状态 |
| GET | `/admin/stats` | 请求统计、token、credits |

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `8787` | 监听端口 |
| `HOST` | `127.0.0.1` | 监听地址 |
| `BIZOS2API_KEY` | 空 | 对外 API Key（空 = 不鉴权，仅本机用） |
| `HTTPS_PROXY` | — | **必需**（本机走 Clash `127.0.0.1:7890`） |
| `BIZOS_APP_RESOURCES` | 自动探测 | `BizOS.app/Contents/Resources` 路径 |
| `BIZOS_DEVICE_HELPER` | 自动探测 | 设备签名 helper 路径 |
| `BIZOS2API_TIMEOUT_MS` | `180000` | 上游超时 |
| `BIZOS2API_CONCURRENCY` | `1` | 上游并发闸门（Trial 账户硬上限 = 1） |
| `BIZOS2API_CHANNEL` | 自动 | `cloud`（仅云端）/ `socket`（仅本地）/ 不设=云端优先+socket 兜底 |

## 当前账号可用模型（Trial）

`deepseek-v4.1-flash` · `glm-5.3-flash` · `glm-5.4` · `minimax-m3` · `minimax-m4` ·
`gpt-6-luna` · `kimi-k3` · `kimi-k3.2-flash` · `mimo-v2.6-flash` · `hy4` · `hy4-flash`

不可用（需 Pro+）：`gpt-6.2-sol` · `gpt-6.3-astra` · `gemini-4-*`。
`/v1/models` 会自动过滤；请求不可用模型返回 `403 model_not_available`。

## 工作原理

```
客户端
  │  OpenAI/Anthropic 请求
  ▼
bizos2api (src/server.js)
  │  转换 messages → BizOS content 块数组
  ▼
bizos-credentials.js   解密本地 safeStorage，取账号 JWT + 设备登记
  │
  ▼
bizos-cloud.js         GET /devices → POST /devices/challenge → 签名 → POST /device-gateway-lease
  │                    ⇒ bzm_ lease_token
  ▼
bizos-device.js        每请求生成 device proof（Keychain 硬件 ECDSA P-256 签名）
  │
  ▼
bizos-upstream-cloud.js POST /api/desktop/v1/model/stream  (bizos.model.v1, SSE)
  │
  ▼
bizos2api              SSE → OpenAI chunk / Anthropic event
```

## 文件

```
src/
  server.js              HTTP 网关（OpenAI/Anthropic 兼容层）
  bizos-upstream-cloud.js 云端 native 通道客户端（SSE 解析）
  bizos-cloud.js          device lease 流程（devices/challenge/device-gateway-lease）
  bizos-device.js         device proof 签名（调 Keychain helper）
  bizos-credentials.js    本地凭证读取（safeStorage 解密 + JWT 恢复）
  bizos-tool-name.js      工具名规范化（上游会改写名字，需还原）
  bizos-socket.js         本地 CLI socket 客户端（备用通道）
test/smoke.js            冒烟测试（6/6）
test/tools.js            工具调用端到端测试（6/6）
tools/dec_safe_storage.js safeStorage 密文解密（一次性调试脚本）
tools/probe_cli_socket.js 本地 CLI socket 探针
run.sh                   启动脚本
```

## 备用通道

`bizos-socket.js` 走 BizOS 桌面端的本地 unix socket
（`~/Library/Application Support/BizOS Workbench/cli/bizos.sock`，NDJSON 协议）。
优点：不需代理、不需 Keychain 签名；缺点：必须开着 BizOS.app，且走 Agent 编排层
（多一层 agent 开销，非纯模型直通）。

## 已知限制

- `max_tokens` 是上游「输出上限」，传太小（如 <16）会让回复被整体截断为空。
  网关对 <16 的值忽略该参数，由调用方自行截断。
- 上游是 Agent 编排通道，`reasoning` 字段会返回宿主思考摘要，回复文本是最终答案。
- 每次调用消耗 BizOS credits（Trial 账户当前 2831 credits，每次普通问答扣 1）。
- 需要 macOS Keychain 中的设备密钥（硬件保护，不可导出），无法在无 BizOS.app 的机器上跑。
