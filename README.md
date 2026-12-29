# bizos2api

OpenAI / Anthropic 兼容网关，转发到 **BizOS 云端 native 模型通道**。

上游：`POST https://bizos-ai.com/api/desktop/v1/model/stream`（协议 `bizos.model.v1`，SSE）

> **上游状态（2026-12-28）**：BizOS 桌面端已下载 **0.5.10** 更新（我方逆向对象是 0.5.03），
> 协议面无破坏性变更（`packages/gateway/tool-name.cjs` 逐字节相同）。
> 但同窗口内服务端作废了批量注册账号的会话 —— 池里的账号一律
> `401 Authentication required`（带 device proof 也一样），且
> `POST /api/account/register/send-code` 返回 500、`/v1/*` 返回 503。
> **代码侧不受影响**，服务端恢复后直接重跑注册脚本即可。
>
> **归档状态（2026-12-29）**：本地逆向档案与临时邮箱资源已清理，
> 逆向结论（协议细节、服务端限制、错误文案）只保留在本仓库 README 与代码注释里。

---

## 快速开始

```bash
# 1. 前置条件
#    - 已安装并登录 BizOS.app（凭证从本地 safeStorage 读取）
#    - 出网需走代理：本机 Clash Party mixed-port = 127.0.0.1:7890
#      （TUN 模式下直连 bizos-ai.com 会 Cloudflare 521）

# 2. 启动
cd <本仓库目录>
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
| GET | `/admin/stats` | 请求统计、token、credits、按账号分布 |
| GET | `/admin/accounts` | 账号池状态（每个账号的 deviceId / 请求数 / 错误） |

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
| `BIZOS2API_CONCURRENCY` | `1` | 单账号模式的上游并发闸门（Trial 账户硬上限 = 1） |
| `BIZOS2API_POOL` | 空 | **账号池文件**（多账号并发，设了就启用池模式） |
| `BIZOS2API_REASONING_ALLOWANCE` | `4096` | 上游 maxTokens 里给 reasoning 留的余量（客户端 max_tokens 会加上它） |
| `BIZOS_ORIGIN` | `https://bizos-ai.com` | 上游站点（池模式用） |
| `BIZOS2API_CHANNEL` | 自动 | `cloud`（仅云端）/ `socket`（仅本地）/ 不设=云端优先+socket 兜底 |

## 多账号池（并发）

BizOS **Trial 账户同时对话上限 = 1**，单账号无法并发。
账号池让不同账号并行、同账号串行，突破这个限制。

```bash
# 1. 注册 + 设备登记，产出账号池文件
YUNEX_PASSKEY='…' node tools/register/register-pool.js --count 20 --out accounts.json

# 2. 起网关时指定池
BIZOS2API_POOL=accounts.json BIZOS2API_KEY=sk-x ./run.sh

# 3. 看池状态
curl http://127.0.0.1:8787/admin/accounts -H 'authorization: Bearer sk-x'
```

实测（20 账号池，8/16 并发）：

| 并发 | 单账号模式 | 账号池模式 |
|---|---|---|
| 8 | 68.9s | **6.7s** |
| 16 | （排队） | **6.9s** |

账号池文件里每项：

```json
{
  "email": "user@…", "password": "…",
  "accountId": "<uuid>", "workspaceId": "<uuid>",
  "deviceId": "bzd_<32hex>", "keySlot": "primary", "key_version": 1,
  "public_key_sha256": "<64hex>", "token": "<account JWT>"
}
```

⚠️ 池文件含明文密码和 JWT，**不要提交到 git**（已在 `.gitignore` 里）。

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
account-pool.js           （池模式）round-robin 选账号，每账号串行
  │  或
bizos-credentials.js      （单账号模式）解密本地 safeStorage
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

## 注册（批量开号）

```bash
YUNEX_PASSKEY='<admin passkey>' \
YUNEX_DOMAIN='yunex.ccwu.cc' \
node tools/register/register-pool.js --count 20 --out accounts.json
```

注册三步（逆向自 `packages/gateway/index.cjs`）：

| 步骤 | 端点 | 说明 |
|---|---|---|
| 1 | `POST /api/account/register/send-code` | 发邮箱验证码，body `{email, product, lang}` |
| 2 | `POST /api/account/register/verify-code` | 校验验证码（一次性，10 分钟有效） |
| 3 | `POST /api/account/register/cowork` | 建号 |

建号必填字段（服务端 422 实测）：`email` `password` `full_name` `workspace_name` `phone`。
密码规则：`8-128` 位，且必须同时含大写、小写、数字、特殊符号。
手机号**不校验真实性**（服务端只做格式检查，不发短信），随便填合法格式即可。

建号后必须做**设备登记**才能用模型通道（新账号默认无登记设备）：

```
helper ensure                                    → Secure Enclave 密钥（按 account 分域）
POST /api/desktop/v1/devices/enrollment-authorization  {workspace_id, public_key, password}
POST /api/desktop/v1/devices/challenge           {purpose:"register", public_key, enrollment_token}
helper sign                                      → 签 challenge 载荷
POST /api/desktop/v1/devices/register            {challenge_id, signature, label}
                                                → {device_id:"bzd_…", key_version, state:"active"}
```

同一台机器可以为每个账号各建一把 Secure Enclave 硬件密钥（密钥按
`origin + account_id + key_slot` 分域），所以批量开号不需要多台机器。

## 文件

```
src/
  server.js              HTTP 网关（OpenAI/Anthropic 兼容层）
  bizos-upstream-cloud.js 云端 native 通道客户端（SSE 解析）
  bizos-cloud.js          device lease 流程（devices/challenge/device-gateway-lease）
  bizos-device.js         device proof 签名（调 Keychain helper）
  bizos-device-enroll.js  设备登记（enrollment → challenge → register）
  bizos-credentials.js    本地凭证读取（safeStorage 解密 + JWT 恢复）
  bizos-tool-name.js      工具名处理（合法名原样发 / 非法名兜底 + 映射还原）
  account-pool.js         多账号池（round-robin + per-account 串行链）
  bizos-register.js       注册客户端（send-code / verify-code / cowork / login）
  temp-mail.js            临时邮箱客户端（Cloudflare Worker）
  bizos-socket.js         本地 CLI socket 客户端（备用通道）
test/smoke.js            冒烟测试（6/6）
test/tools.js            工具调用端到端测试（7/7）
test/tool-name.js        工具名单测（37/37，不需要网络）
test/images.js           图片输入端到端（4/4）
test/concurrency.js      并发压测（对比单账号 / 账号池）
tools/register/register-pool.js    注册 + 设备登记 → 账号池文件
tools/register/register-account.js 单账号注册（不建池）
tools/register/gen.js             随机密码 / 手机号 / 姓名生成
tools/dec_safe_storage.js safeStorage 密文解密（一次性调试脚本）
tools/probe_cli_socket.js 本地 CLI socket 探针
run.sh                   启动脚本
```

## 备用通道

`bizos-socket.js` 走 BizOS 桌面端的本地 unix socket
（`~/Library/Application Support/BizOS Workbench/cli/bizos.sock`，NDJSON 协议）。
优点：不需代理、不需 Keychain 签名；缺点：必须开着 BizOS.app，且走 Agent 编排层
（多一层 agent 开销，非纯模型直通）。

> ⚠️ 该通道依赖本机安装并登录 BizOS.app；桌面端卸载后此通道不可用，
> 云端 native 通道（默认）不受影响。

## 已知限制

- **`max_tokens` 语义**：BizOS 的 `maxTokens` 是**输出总上限，含 reasoning token**。
  客户端要 `max_tokens=64` → 上游把 64 全给了 reasoning，正文被截成空字符串
  （HTTP 200，`finish_reason=stop`，`content` 为空）。
  网关的处理：上游侧给 `clientMaxTokens + BIZOS2API_REASONING_ALLOWANCE`（默认 4096）
  的宽松天花板，**客户端侧再按调用方的 max_tokens 截断文本**
  （CJK 记 1 token，其余 0.25 token/字符）。
- **工具名**：上游只校验 `Mt = /^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/`。
  满足 → 原样通过；含空格 / `$` / `/` / `+` / `@` / 数字或 `-` 开头 → 上游 400
  `tool names must be valid and unique.`。网关对不合法的名字做 `safeName()` 兜底
  （结果仍满足 `Mt`），并在本地靠映射表还原成客户端声明的原名。
  上游还会**注入自己的内置工具**（`bizos_find_tools` 等）→ 原样透传，不还原。
- **`role:"tool"`**：上游只接受 `user` / `assistant` / `system` 三种角色，
  OpenAI 的 `role:"tool"` 会被降级成 `role:"user"`（否则上游 400 `message role is invalid.`）。
- **上游会改写 `bizos_wire_*` 前缀的工具名** → 网关不用这个前缀，避开改写。
- 上游是 Agent 编排通道，`reasoning` 字段会返回宿主思考摘要，回复文本是最终答案。
- 每次调用消耗 BizOS credits（Trial 账户当前约 2857 credits，每次普通问答扣 1）。
- 需要 macOS Keychain 中的设备密钥（硬件保护，不可导出），无法在无 BizOS.app 的机器上跑。
- **单账号并发上限 1**：Trial 账户硬上限。要并发必须用多账号池（见上）。
