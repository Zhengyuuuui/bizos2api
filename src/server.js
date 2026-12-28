'use strict';
/**
 * bizos2api — OpenAI / Anthropic 兼容网关。
 *
 * 上游：BizOS 云端 native 模型通道
 *   POST https://bizos-ai.com/api/desktop/v1/model/stream  （协议 bizos.model.v1, SSE）
 * 鉴权：本地 BizOS 桌面端凭证（safeStorage 解密）→ device lease → 每请求 device proof
 *
 * 下游路由：
 *   GET  /v1/models
 *   POST /v1/chat/completions      （OpenAI，含 stream）
 *   POST /v1/messages              （Anthropic，含 stream）
 *   GET  /healthz
 *   GET  /admin/stats
 *
 * 环境变量：
 *   PORT=8787            监听端口
 *   HOST=127.0.0.1       监听地址
 *   BIZOS2API_KEY=sk-…   对外 API Key（不设则不鉴权）
 *   HTTPS_PROXY=…        出网代理（Clash Party mixed-port 7890）
 *   BIZOS_APP_RESOURCES  BizOS.app/Contents/Resources 路径
 */

const http = require('node:http');
const crypto = require('node:crypto');
const { loadCredentials } = require('./bizos-credentials');
const { CloudUpstream } = require('./bizos-upstream-cloud');
const { requestServer } = require('./bizos-socket');
const { buildNameMap } = require('./bizos-tool-name');
const { AccountPool, loadPool } = require('./account-pool');

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const API_KEY = process.env.BIZOS2API_KEY || '';
const UPSTREAM_TIMEOUT_MS = Number(process.env.BIZOS2API_TIMEOUT_MS || 180000);
const MAX_PROMPT_CHARS = Number(process.env.BIZOS2API_MAX_PROMPT || 200000);
const POOL_FILE = process.env.BIZOS2API_POOL || '';
const SYSTEM_HINT =
  '宿主模型信息（仅适用于本轮）：当前选择 {MODEL}，公开模型标识 {MODEL_ID}。' +
  '用户询问模型时据此回答；不要声称宿主没有提供模型身份。';

/**
 * BizOS 的 maxTokens 是**输出总上限**（含 reasoning token）。
 *
 * 实测：客户端要 max_tokens=64 → 上游把 64 全给了 reasoning，
 * 正文被截成空字符串（finish_reason=stop 但 content 为空）。
 *
 * 所以网关的做法是：
 *   1. 上游侧给一个宽松的天花板（客户端上限 + reasoning 余量）
 *   2. 客户端侧按调用方要的 max_tokens 截断文本
 */
const REASONING_ALLOWANCE = Number(process.env.BIZOS2API_REASONING_ALLOWANCE || 4096);
const UPSTREAM_MAX_TOKENS = 131072;

/** CJK / 全角字符（≈1 token），其余（≈4 字符 1 token）。 */
const CJK_RE = /[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/;

function tokenCost(ch) {
  return CJK_RE.test(ch) ? 1 : 0.25;
}

/**
 * 建立一个文本 token 预算。
 * @param {number|undefined} maxTokens 调用方要的最大 token 数
 * @returns {{remaining:number, truncated:boolean}|null}
 */
function createTextBudget(maxTokens) {
  if (!Number.isInteger(maxTokens) || maxTokens <= 0) return null;
  return { remaining: maxTokens, truncated: false };
}

/**
 * 从预算里扣文本，扣完就截断。
 * @returns {string} 可以放行的那部分文本
 */
function consumeText(budget, text) {
  if (!budget) return text;
  if (budget.remaining <= 0) {
    budget.truncated = true;
    return '';
  }
  let out = '';
  for (const ch of text) {
    const c = tokenCost(ch);
    if (budget.remaining - c < 0) {
      budget.truncated = true;
      return out;
    }
    budget.remaining -= c;
    out += ch;
  }
  return out;
}

/**
 * 按 max_tokens 截断一段完整文本（非流式响应用）。
 * @param {string} text
 * @param {number|undefined} maxTokens
 * @returns {string}
 */
function truncateText(text, maxTokens) {
  const s = typeof text === 'string' ? text : '';
  if (!Number.isInteger(maxTokens) || maxTokens <= 0) return s;
  const budget = createTextBudget(maxTokens);
  return consumeText(budget, s);
}

// ---------------------------------------------------------------- 统计
const stats = {
  startedAt: new Date().toISOString(),
  requests: 0,
  completed: 0,
  failed: 0,
  upstreamErrors: 0,
  totalTokensIn: 0,
  totalTokensOut: 0,
  totalCredits: 0,
  byModel: {},
  lastError: null,
  lastRequestAt: null,
};

function bumpModel(model, ok) {
  const key = model || '(default)';
  stats.byModel[key] = stats.byModel[key] || { total: 0, ok: 0, fail: 0 };
  stats.byModel[key].total += 1;
  if (ok) stats.byModel[key].ok += 1;
  else stats.byModel[key].fail += 1;
}

// ---------------------------------------------------------------- 上游
let upstream = null;
let upstreamError = null;
let pool = null;

async function getUpstream() {
  // 注意：池模式下不能返回 pool —— AccountPool 没有 complete() 方法，
  // 返回它会让 fallback 分支报 "up.complete is not a function"，掩盖真实错误。
  if (upstream) return upstream;
  const creds = loadCredentials();
  upstream = new CloudUpstream({
    origin: creds.origin,
    workspaceId: creds.workspaceId,
    accountId: creds.accountId,
    deviceId: creds.deviceId,
    token: creds.token,
    helperPath: process.env.BIZOS_DEVICE_HELPER,
  });
  await upstream.ensureLease();
  return upstream;
}

/** 账号池（多账号并发）。没配置池文件时退回单账号本地凭证。 */
async function getPool() {
  if (pool) return pool;
  if (!POOL_FILE) return null;
  pool = loadPool(POOL_FILE, {
    origin: process.env.BIZOS_ORIGIN || 'https://bizos-ai.com',
    helperPath: process.env.BIZOS_DEVICE_HELPER,
  });
  console.log(`[bizos2api] 账号池已加载: ${pool.size} 个账号`);
  return pool;
}

// ---------------------------------------------------------------- 备用通道
// 本地 unix socket（BizOS 桌面端 CLI 服务）。不需要代理和 Keychain 签名，
// 但要求 BizOS.app 正在运行，且走的是 Agent 编排层而非纯模型直通。
async function callViaSocket({ messages, modelId, onEvent }) {
  const prompt = messages
    .map((m) => {
      const text = (m.content || [])
        .map((c) => (typeof c.text === 'string' ? c.text : ''))
        .filter(Boolean)
        .join('\n');
      return m.role === 'user' ? text : `[${m.role}] ${text}`;
    })
    .join('\n\n')
    .slice(0, MAX_PROMPT_CHARS);
  if (!prompt) throw Object.assign(new Error('messages 不能为空'), { code: 'EMPTY_MESSAGES' });

  const request = { command: 'exec', text: prompt };
  if (modelId) request.modelId = modelId;

  const { result } = await requestServer(request, {
    timeoutMs: UPSTREAM_TIMEOUT_MS,
    onEvent: (evt) => {
      if (evt.type === 'delta' && typeof evt.text === 'string') onEvent({ type: 'text-delta', text: evt.text });
    },
  });

  return {
    text: typeof result.text === 'string' ? result.text : '',
    reasoning: '',
    usage: null,
    credits: null,
    finish: result.status === 'completed' ? 'stop' : result.status,
    requestId: result.sessionId || null,
  };
}

/**
 * 上游并发闸门。
 *
 * BizOS Trial 账户**同时对话上限 = 1**（服务端原文：
 * 「本账户在所有设备上同时进行的对话已达上限（1 个），正在排队」）。
 * 并发请求会被服务端排队，且排队时 SSE 只发 work-status 不发内容，
 * 客户端表现为长时间无响应。
 *
 * 单账号模式：本地串行化，同一时刻只放一个上游请求。
 * 账号池模式：闸门交给账号池（每账号串行、账号间并行）。
 */
const MAX_CONCURRENCY = Number(process.env.BIZOS2API_CONCURRENCY || 1);
let activeUpstream = 0;
const upstreamQueue = [];

function acquireUpstreamSlot() {
  if (activeUpstream < MAX_CONCURRENCY) {
    activeUpstream += 1;
    return Promise.resolve();
  }
  stats.queuedRequests = (stats.queuedRequests || 0) + 1;
  return new Promise((resolve) => upstreamQueue.push(resolve));
}

function releaseUpstreamSlot() {
  activeUpstream = Math.max(0, activeUpstream - 1);
  const next = upstreamQueue.shift();
  if (next) {
    activeUpstream += 1;
    next();
  }
}

/**
 * 云端优先；云端不可用时回退到本地 socket。
 *
 * 上游返回的工具名可能是改写过的上线名，这里还原成客户端声明的名字。
 */
async function runUpstream(call, onEvent) {
  const preferSocket = process.env.BIZOS2API_CHANNEL === 'socket';
  const p = await getPool();

  // 账号池模式：不同账号并行，同账号由池内串行
  if (p && !preferSocket) {
    try {
      const out = await p.run(call, onEvent);
      if (call.nameMap && Array.isArray(out.toolCalls)) {
        out.toolCalls = out.toolCalls.map((c) => ({ ...c, name: call.nameMap.toCanonical(c.name) }));
      }
      stats.byAccount = stats.byAccount || {};
      const acc = out.accountEmail || 'unknown';
      stats.byAccount[acc] = (stats.byAccount[acc] || 0) + 1;
      return out;
    } catch (err) {
      if (process.env.BIZOS2API_CHANNEL === 'cloud') throw err;
      stats.socketFallbacks = (stats.socketFallbacks || 0) + 1;
      stats.lastError = { message: 'pool failed, fallback to socket: ' + err.message, at: new Date().toISOString() };
    }
  }

  await acquireUpstreamSlot();
  try {
    let out;
    if (!preferSocket) {
      try {
        const up = await getUpstream();
        out = await up.complete({ ...call, onEvent });
      } catch (err) {
        if (process.env.BIZOS2API_CHANNEL === 'cloud') throw err;
        stats.socketFallbacks = (stats.socketFallbacks || 0) + 1;
        stats.lastError = { message: 'cloud failed, fallback to socket: ' + err.message, at: new Date().toISOString() };
      }
    }
    if (!out) out = await callViaSocket({ ...call, onEvent });
    if (call.nameMap && Array.isArray(out.toolCalls)) {
      out.toolCalls = out.toolCalls.map((c) => ({ ...c, name: call.nameMap.toCanonical(c.name) }));
    }
    return out;
  } finally {
    releaseUpstreamSlot();
  }
}

// ---------------------------------------------------------------- HTTP 工具
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function sendOpenAiError(res, status, message, code = 'invalid_request_error', type = 'invalid_request_error') {
  sendJson(res, status, { error: { message, type, code, param: null } });
}

function sendAnthropicError(res, status, message, type = 'invalid_request_error') {
  sendJson(res, status, { type: 'error', error: { type, message } });
}

function readBody(req, limitBytes = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limitBytes) {
        reject(Object.assign(new Error('请求体过大'), { code: 'BODY_TOO_LARGE' }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function checkAuth(req) {
  if (!API_KEY) return { ok: true };
  const h = req.headers.authorization || '';
  const bearer = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  const alt = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : '';
  return { ok: bearer === API_KEY || alt === API_KEY };
}

function writeSse(res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
}

// ---------------------------------------------------------------- 消息转换
/**
 * OpenAI/Anthropic 风格 messages → BizOS content 块数组。
 * BizOS 的 content 必须是块数组 [{type:"text",text}]。
 *
 * BizOS 的工具块命名（逆向自 packages/gateway/index.cjs::ha()，Confirmed）：
 *   Anthropic 风格  →  BizOS 风格
 *   {type:"tool_use", id, name, input}            → {type:"tool-call", id, name, arguments:JSON}
 *   {type:"tool_result", tool_use_id, content}    → {type:"tool-result", toolCallId, content, isError}
 *   OpenAI 风格 {type:"tool_calls", tool_calls[]}  → 同上 tool-call
 *   OpenAI 风格 {type:"tool", tool_call_id, content} → 同上 tool-result
 */
function convertMessages(messages) {
  const out = [];
  for (const m of messages || []) {
    if (!m || typeof m !== 'object') continue;
    // 上游只接受 user / assistant / system 三种角色
    // （源码 packages/gateway/index.cjs：`["user","assistant","system"].includes(role)`，
    //   否则 400 INVALID_MODEL_REQUEST "message role is invalid."）。
    // OpenAI 的 role:"tool" 必须降级成 user。
    const rawRole = typeof m.role === 'string' ? m.role : 'user';
    const role = rawRole === 'tool' ? 'user' : rawRole;
    const blocks = [];
    const content = m.content;
    if (typeof content === 'string') {
      // OpenAI 的 {role:"tool", tool_call_id, content:"..."} 必须转成 tool-result，
      // 否则上游看不到工具结果，模型会自行臆测。
      const toolCallId = m.tool_call_id || m.tool_use_id;
      if (typeof toolCallId === 'string') {
        blocks.push({
          type: 'tool-result',
          toolCallId,
          content: [{ type: 'text', text: content }],
          isError: false,
        });
      } else {
        blocks.push({ type: 'text', text: content });
      }
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (typeof part === 'string') {
          blocks.push({ type: 'text', text: part });
          continue;
        }
        if (!part || typeof part !== 'object') continue;
        if (typeof part.text === 'string' && !part.type) {
          blocks.push({ type: 'text', text: part.text });
          continue;
        }
        switch (part.type) {
          case 'text':
            if (typeof part.text === 'string') blocks.push({ type: 'text', text: part.text });
            break;
          case 'image_url':
          case 'image': {
            // BizOS 图片线的格式（逆向自 packages/images/index.cjs::wireImage）：
            //   {type:"image", source:{type:"base64", media_type:"image/png", data:"<base64>"}}
            // 注意 media_type 是下划线，且必须包在 source 里。
            const url = part.image_url?.url ?? part.image_url ?? part.url;
            const src = part.source && typeof part.source === 'object' ? part.source : null;
            let mediaType = null;
            let data = null;
            if (src && typeof src.data === 'string') {
              mediaType = src.media_type || src.mimeType || src.mime || null;
              data = src.data;
            } else if (typeof url === 'string') {
              const m2 = /^data:([^;,]+)(?:;[^,]*)?;base64,(.*)$/.exec(url);
              if (m2) {
                mediaType = m2[1];
                data = m2[2];
              } else if (url.startsWith('http://') || url.startsWith('https://')) {
                // 远程图片上游不收，必须先由调用方下载成 data: URL
                blocks.push({ type: 'text', text: '[image omitted: remote URL must be inlined as data:image/*;base64,...]' });
                break;
              }
            } else if (typeof part.data === 'string') {
              mediaType = part.media_type || part.mediaType || part.mimeType || part.mime || 'image/png';
              data = part.data;
            }
            if (data && mediaType) {
              if (!/^image\/(png|jpeg|webp)$/i.test(mediaType)) {
                blocks.push({ type: 'text', text: `[image omitted: unsupported media type ${mediaType}]` });
                break;
              }
              blocks.push({
                type: 'image',
                source: { type: 'base64', media_type: mediaType.toLowerCase(), data },
              });
            }
            break;
          }
          case 'tool_use':
          case 'tool-call': {
            if (typeof part.id !== 'string') break;
            const input = part.input ?? part.arguments ?? part.parameters;
            let args;
            if (typeof input === 'string') {
              try {
                args = JSON.parse(input);
              } catch {
                args = {};
              }
            } else {
              args = input && typeof input === 'object' ? input : {};
            }
            blocks.push({ type: 'tool-call', id: part.id, name: part.name, arguments: JSON.stringify(args) });
            break;
          }
          case 'tool_result':
          case 'tool-result': {
            const toolCallId = part.tool_use_id || part.toolCallId || part.tool_call_id;
            if (typeof toolCallId !== 'string') break;
            const inner = convertMessages([{ role: 'user', content: part.content }]);
            blocks.push({
              type: 'tool-result',
              toolCallId,
              content: inner.length ? inner[0].content : [],
              isError: Boolean(part.is_error ?? part.isError),
            });
            break;
          }
          case 'tool_calls': {
            for (const tc of part.tool_calls || []) {
              if (!tc || typeof tc.id !== 'string') continue;
              let args = {};
              try {
                args = typeof tc.function?.arguments === 'string'
                  ? JSON.parse(tc.function.arguments)
                  : tc.function?.arguments || {};
              } catch {
                args = {};
              }
              blocks.push({ type: 'tool-call', id: tc.id, name: tc.function?.name, arguments: JSON.stringify(args) });
            }
            break;
          }
          case 'tool': {
            const toolCallId = part.tool_call_id || part.tool_use_id;
            if (typeof toolCallId !== 'string') break;
            const inner = convertMessages([{ role: 'user', content: part.content }]);
            blocks.push({
              type: 'tool-result',
              toolCallId,
              content: inner.length ? inner[0].content : [],
              isError: false,
            });
            break;
          }
          default:
            break;
        }
      }
    } else if (m.tool_calls) {
      // OpenAI 兼容：tool_calls 在 content 之外
      for (const tc of m.tool_calls) {
        if (!tc || typeof tc.id !== 'string') continue;
        let args = {};
        try {
          args = typeof tc.function?.arguments === 'string' ? JSON.parse(tc.function.arguments) : tc.function?.arguments || {};
        } catch {
          args = {};
        }
        blocks.push({ type: 'tool-call', id: tc.id, name: tc.function?.name, arguments: JSON.stringify(args) });
      }
    }
    if (!blocks.length) continue;
    out.push({ role, content: blocks });
  }
  return out;
}

/**
 * 工具定义 → BizOS tools 数组。
 * BizOS 只接受 {name, description, parameters(JSON schema)}；
 * name 必须匹配 /^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/。
 */
function convertTools(tools) {
  if (!Array.isArray(tools)) return [];
  const out = [];
  for (const t of tools) {
    if (!t || typeof t !== 'object') continue;
    const fn = t.function && typeof t.function === 'object' ? t.function : t;
    const name = fn.name;
    if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/.test(name)) continue;
    const params =
      fn.parameters || fn.input_schema || fn.inputSchema || { type: 'object', properties: {} };
    out.push({
      name,
      description: typeof fn.description === 'string' ? fn.description : '',
      parameters: typeof params === 'string' ? safeParseJson(params) : params,
    });
  }
  return out;
}

function safeParseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return { type: 'object', properties: {} };
  }
}

/**
 * 把消息里的 tool-call 块名改成「发给上游的名字」。
 *
 * 上游只校验 /^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/（源码 packages/gateway/index.cjs::Mt），
 * 不满足的名字必须改写，否则上游 400 "tool names must be valid and unique."。
 * 满足的名字原样发送（上游实测原样接受并被模型选中）。
 */
function applyWireNames(messages, nameMap) {
  for (const m of messages) {
    for (const c of m.content) {
      if (c.type === 'tool-call' && typeof c.name === 'string') {
        c.name = nameMap.toWire(c.name);
      }
    }
  }
  return messages;
}

/**
 * 会话 → BizOS sessionId（32 hex）映射。
 *
 * 复用同一 sessionId 会命中上游 prompt 缓存：
 * 实测第二轮 usage = input_tokens:11 / cache_read_input_tokens:960。
 *
 * 指纹只取「首条 user 消息 + 工具名集合」—— 这样工具调用的第二轮
 * （追加了 assistant tool-call 与 tool-result）仍然落到同一个 sessionId。
 */
const sessionMap = new Map();

function fingerprint(messages, tools) {
  const firstUser = messages.find((m) => m.role === 'user');
  const firstText = firstUser
    ? (firstUser.content.find((c) => c.type === 'text')?.text || '')
    : '';
  const payload = JSON.stringify({
    u: firstText.slice(0, 2000),
    t: (tools || []).map((t) => t.name).sort(),
  });
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 32);
}

/** 取（必要时创建）一个 sessionId。 */
function resolveSessionId(messages, tools, explicit) {
  if (typeof explicit === 'string' && /^[a-f0-9]{32}$/.test(explicit)) return explicit;
  const fp = fingerprint(messages, tools);
  if (!sessionMap.has(fp)) {
    sessionMap.set(fp, crypto.randomBytes(16).toString('hex'));
    // 简单的 LRU 上限，避免无限增长
    if (sessionMap.size > 256) {
      const oldest = sessionMap.keys().next().value;
      sessionMap.delete(oldest);
    }
  }
  return sessionMap.get(fp);
}

/** 把 system 消息抽出来合成 system 字符串。 */
function extractSystem(messages) {
  const parts = [];
  for (const m of messages || []) {
    if (!m || m.role !== 'system') continue;
    if (typeof m.content === 'string') parts.push(m.content);
    else if (Array.isArray(m.content)) {
      const t = m.content.map((p) => (typeof p === 'string' ? p : p?.text || '')).filter(Boolean).join('\n');
      if (t) parts.push(t);
    }
  }
  return parts.join('\n\n');
}

function upstreamFailure(err) {
  const code = err?.code || '';
  const status = err?.status;
  if (status === 401) return { status: 502, code: 'upstream_auth_failed', message: err.message };
  if (status === 400) return { status: 400, code: 'upstream_invalid_request', message: err.message };
  if (status === 429) return { status: 429, code: 'rate_limited', message: err.message };
  if (status === 402) return { status: 402, code: 'insufficient_credits', message: err.message };
  if (/ENOTFOUND|ECONNREFUSED|Network|fetch failed/i.test(String(err?.message))) {
    return { status: 503, code: 'upstream_unreachable', message: 'BizOS 云端不可达：' + err.message };
  }
  return { status: 502, code: 'upstream_error', message: err?.message || '上游请求失败' };
}

// ---------------------------------------------------------------- 处理
async function buildUpstreamCall(payload) {
  const messages = convertMessages(payload.messages);
  if (!messages.length) throw Object.assign(new Error('messages 不能为空'), { code: 'EMPTY_MESSAGES' });

  let system = extractSystem(payload.messages);
  if (typeof payload.system === 'string' && payload.system) {
    system = system ? system + '\n\n' + payload.system : payload.system;
  }

  const model = typeof payload.model === 'string' ? payload.model : null;
  const p = await getPool();
  const catalog = p ? await p.models() : await (await getUpstream()).models();
  const meta = catalog.find((m) => m.id === model);
  if (model && !meta) {
    throw Object.assign(new Error(`未知模型 ${model}`), { code: 'MODEL_NOT_FOUND' });
  }
  if (meta && meta.available === false) {
    throw Object.assign(
      new Error(`模型 ${meta.name || model} 需要更高的 BizOS 套餐（当前套餐不可用）`),
      { code: 'MODEL_NOT_AVAILABLE' }
    );
  }
  const displayName = meta?.name || model || 'BizOS Model';
  system = (system ? system + '\n\n' : '') + SYSTEM_HINT.replace('{MODEL}', displayName).replace('{MODEL_ID}', model || '');

  const tools = convertTools(payload.tools);
  // 工具名在往返中会被上游改写（bizos_wire_*），所以要保留映射表，
  // 响应时把名字还原成客户端声明的名字。
  const nameMap = buildNameMap(tools);
  applyWireNames(messages, nameMap);

  // 客户端要的 max_tokens（真正的截断在响应侧做）。
  const clientMaxTokens = Number.isInteger(payload.max_tokens) && payload.max_tokens > 0
    ? payload.max_tokens
    : undefined;

  return {
    messages,
    system,
    modelId: model,
    // 上游 maxTokens = 输出总上限（含 reasoning），
    // 所以给一个宽松的天花板，真正的上限在响应侧按 max_tokens 截断。
    maxTokens: clientMaxTokens
      ? Math.min(UPSTREAM_MAX_TOKENS, clientMaxTokens + REASONING_ALLOWANCE)
      : undefined,
    reasoningEffort: ['low', 'medium', 'high', 'max'].includes(payload.reasoning_effort) ? payload.reasoning_effort : undefined,
    tools: tools.map((t) => ({ ...t, name: nameMap.toWire(t.name) })),
    nameMap,
    clientMaxTokens,
    // 复用 sessionId 命中上游 prompt 缓存（实测 cache_read_input_tokens 可达 960）
    sessionId: resolveSessionId(messages, tools, payload.session_id),
  };
}

async function handleChatCompletions(req, res) {
  const raw = await readBody(req);
  let payload;
  try {
    payload = JSON.parse(raw || '{}');
  } catch {
    sendOpenAiError(res, 400, '请求体不是合法 JSON');
    return;
  }

  stats.requests += 1;
  stats.lastRequestAt = new Date().toISOString();
  const model = typeof payload.model === 'string' ? payload.model : null;

  let call;
  try {
    call = await buildUpstreamCall(payload);
  } catch (err) {
    const f =
      err.code === 'MODEL_NOT_FOUND'
        ? { status: 404, code: 'model_not_found', message: err.message }
        : err.code === 'MODEL_NOT_AVAILABLE'
          ? { status: 403, code: 'model_not_available', message: err.message }
          : { status: 400, code: 'invalid_request_error', message: err.message };
    sendOpenAiError(res, f.status, f.message, f.code);
    stats.failed += 1;
    bumpModel(model, false);
    return;
  }

  const created = Math.floor(Date.now() / 1000);
  const stream = payload.stream === true;

  if (stream) {
    writeSse(res);
    const id = 'chatcmpl-' + crypto.randomUUID();
    const base = { id, object: 'chat.completion.chunk', created, model: model || 'unknown' };
    const budget = createTextBudget(call.clientMaxTokens);
    const send = (delta, finish = null) => {
      res.write('data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] }) + '\n\n');
    };
    send({ role: 'assistant', content: '' });
    try {
      const out = await runUpstream(call, (evt) => {
        if (evt.type === 'text-delta' && typeof evt.text === 'string') {
          const piece = budget ? consumeText(budget, evt.text) : evt.text;
          if (piece) send({ content: piece });
        }
      });
      // OpenAI 流式工具调用：delta.tool_calls
      const calls = out.toolCalls || [];
      calls.forEach((c, i) => {
        send({
          tool_calls: [
            {
              index: i,
              id: c.id,
              type: 'function',
              function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) },
            },
          ],
        });
      });
      send({}, calls.length ? 'tool_calls' : 'stop');
      if (out.usage) {
        stats.totalTokensIn += out.usage.input_tokens || 0;
        stats.totalTokensOut += out.usage.output_tokens || 0;
      }
      if (out.credits) stats.totalCredits += out.credits.chargedCredits || 0;
      stats.completed += 1;
      bumpModel(model, true);
    } catch (err) {
      const f = upstreamFailure(err);
      res.write('data: ' + JSON.stringify({ error: { message: f.message, code: f.code } }) + '\n\n');
      stats.failed += 1;
      stats.upstreamErrors += 1;
      stats.lastError = { message: f.message, code: f.code, at: new Date().toISOString() };
      bumpModel(model, false);
    }
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }

  try {
    const out = await runUpstream(call, () => {});
    const usage = out.usage || {};
    if (out.usage) {
      stats.totalTokensIn += out.usage.input_tokens || 0;
      stats.totalTokensOut += out.usage.output_tokens || 0;
    }
    if (out.credits) stats.totalCredits += out.credits.chargedCredits || 0;
    const calls = out.toolCalls || [];
    const text = truncateText(out.text, call.clientMaxTokens);
    const finishReason = calls.length ? 'tool_calls' : out.finish === 'stop' ? 'stop' : out.finish || 'stop';
    const assistantMessage = { role: 'assistant', content: text };
    if (calls.length) {
      assistantMessage.tool_calls = calls.map((c) => ({
        id: c.id,
        type: 'function',
        function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) },
      }));
    }
    sendJson(res, 200, {
      id: 'chatcmpl-' + crypto.randomUUID(),
      object: 'chat.completion',
      created,
      model: model || 'unknown',
      choices: [
        {
          index: 0,
          message: assistantMessage,
          finish_reason: finishReason,
        },
      ],
      usage: {
        prompt_tokens: usage.input_tokens || 0,
        completion_tokens: usage.output_tokens || 0,
        total_tokens: (usage.input_tokens || 0) + (usage.output_tokens || 0),
      },
      bizos: {
        requestId: out.requestId,
        reasoning: out.reasoning || undefined,
        credits: out.credits
          ? { charged: out.credits.chargedCredits, remaining: out.credits.remainingCredits }
          : undefined,
      },
    });
    stats.completed += 1;
    bumpModel(model, true);
  } catch (err) {
    const f = upstreamFailure(err);
    sendOpenAiError(res, f.status, f.message, f.code);
    stats.failed += 1;
    stats.upstreamErrors += 1;
    stats.lastError = { message: f.message, code: f.code, at: new Date().toISOString() };
    bumpModel(model, false);
  }
}

async function handleAnthropicMessages(req, res) {
  const raw = await readBody(req);
  let payload;
  try {
    payload = JSON.parse(raw || '{}');
  } catch {
    sendAnthropicError(res, 400, '请求体不是合法 JSON');
    return;
  }

  stats.requests += 1;
  stats.lastRequestAt = new Date().toISOString();
  const model = typeof payload.model === 'string' ? payload.model : null;

  let call;
  try {
    call = await buildUpstreamCall(payload);
  } catch (err) {
    const f =
      err.code === 'MODEL_NOT_FOUND'
        ? { status: 404, code: 'model_not_found', message: err.message }
        : err.code === 'MODEL_NOT_AVAILABLE'
          ? { status: 403, code: 'model_not_available', message: err.message }
          : { status: 400, code: 'invalid_request_error', message: err.message };
    sendAnthropicError(res, f.status, err.message, 'invalid_request_error');
    stats.failed += 1;
    bumpModel(model, false);
    return;
  }

  const msgId = 'msg_' + crypto.randomUUID().replace(/-/g, '');

  if (payload.stream === true) {
    writeSse(res);
    const evt = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    evt('message_start', {
      type: 'message_start',
      message: {
        id: msgId, type: 'message', role: 'assistant', model: model || 'unknown',
        content: [], stop_reason: null, stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
    evt('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    const budget = createTextBudget(call.clientMaxTokens);
    try {
      const out = await runUpstream(call, (e) => {
        if (e.type === 'text-delta' && typeof e.text === 'string') {
          const piece = budget ? consumeText(budget, e.text) : e.text;
          if (piece) {
            evt('content_block_delta', {
              type: 'content_block_delta', index: 0,
              delta: { type: 'text_delta', text: piece },
            });
          }
        }
      });
      evt('content_block_stop', { type: 'content_block_stop', index: 0 });
      // Anthropic 工具调用：content_block_start(type=tool_use) → input_json_delta → content_block_stop
      const calls = out.toolCalls || [];
      calls.forEach((c, i) => {
        const idx = i + 1;
        evt('content_block_start', {
          type: 'content_block_start', index: idx,
          content_block: { type: 'tool_use', id: c.id, name: c.name, input: {} },
        });
        evt('content_block_delta', {
          type: 'content_block_delta', index: idx,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(c.arguments ?? {}) },
        });
        evt('content_block_stop', { type: 'content_block_stop', index: idx });
      });
      const usage = out.usage || {};
      evt('message_delta', {
        type: 'message_delta',
        delta: {
          stop_reason: calls.length ? 'tool_use' : out.finish === 'stop' ? 'end_turn' : out.finish || 'end_turn',
          stop_sequence: null,
        },
        usage: { output_tokens: usage.output_tokens || 0 },
      });
      evt('message_stop', { type: 'message_stop' });
      if (out.usage) {
        stats.totalTokensIn += out.usage.input_tokens || 0;
        stats.totalTokensOut += out.usage.output_tokens || 0;
      }
      if (out.credits) stats.totalCredits += out.credits.chargedCredits || 0;
      stats.completed += 1;
      bumpModel(model, true);
    } catch (err) {
      const f = upstreamFailure(err);
      evt('error', { type: 'error', error: { type: 'api_error', message: f.message } });
      stats.failed += 1;
      stats.upstreamErrors += 1;
      stats.lastError = { message: f.message, code: f.code, at: new Date().toISOString() };
      bumpModel(model, false);
    }
    res.end();
    return;
  }

  try {
    const out = await runUpstream(call, () => {});
    const usage = out.usage || {};
    const calls = out.toolCalls || [];
    const content = [{ type: 'text', text: truncateText(out.text, call.clientMaxTokens) }];
    for (const c of calls) {
      content.push({ type: 'tool_use', id: c.id, name: c.name, input: c.arguments ?? {} });
    }
    sendJson(res, 200, {
      id: msgId,
      type: 'message',
      role: 'assistant',
      model: model || 'unknown',
      content,
      stop_reason: calls.length ? 'tool_use' : out.finish === 'stop' ? 'end_turn' : out.finish || 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: usage.input_tokens || 0, output_tokens: usage.output_tokens || 0 },
      bizos: { requestId: out.requestId, credits: out.credits || undefined },
    });
    if (out.usage) {
      stats.totalTokensIn += out.usage.input_tokens || 0;
      stats.totalTokensOut += out.usage.output_tokens || 0;
    }
    if (out.credits) stats.totalCredits += out.credits.chargedCredits || 0;
    stats.completed += 1;
    bumpModel(model, true);
  } catch (err) {
    const f = upstreamFailure(err);
    sendAnthropicError(res, f.status, f.message, 'api_error');
    stats.failed += 1;
    stats.upstreamErrors += 1;
    stats.lastError = { message: f.message, code: f.code, at: new Date().toISOString() };
    bumpModel(model, false);
  }
}

async function handleModels(req, res) {
  try {
    const p = await getPool();
    const list = p ? await p.models() : await (await getUpstream()).models();
    // 仅暴露当前套餐真正可用的模型（available=false 表示需 Pro/更高套餐）
    const available = list.filter((m) => m.available !== false);
    sendJson(res, 200, {
      object: 'list',
      data: available.map((m) => ({
        id: m.id,
        object: 'model',
        created: Math.floor(Date.now() / 1000),
        owned_by: m.provider || 'bizos',
        display_name: m.name || m.id,
        context_window: m.contextWindow || null,
        available: true,
      })),
    });
  } catch (err) {
    const f = upstreamFailure(err);
    sendOpenAiError(res, f.status, f.message, f.code);
  }
}

// ---------------------------------------------------------------- server
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  if (pathname === '/healthz') {
    sendJson(res, 200, {
      ok: true,
      upstream: pool ? 'bizos-cloud-native-pool' : 'bizos-cloud-native',
      protocol: 'bizos.model.v1',
      version: '1.1.0',
      leaseReady: pool ? pool.size > 0 : Boolean(upstream?.lease),
      poolSize: pool ? pool.size : 0,
    });
    return;
  }

  if (pathname === '/admin/stats') {
    sendJson(res, 200, { ...stats, pool: pool ? pool.stats() : null });
    return;
  }

  if (pathname === '/admin/accounts') {
    const p = await getPool();
    sendJson(res, 200, { size: p ? p.size : 0, accounts: p ? p.list() : [] });
    return;
  }

  if (!checkAuth(req).ok) {
    sendJson(res, 401, {
      error: { message: '缺少或错误的 API Key', type: 'authentication_error', code: 'invalid_api_key' },
    });
    return;
  }

  try {
    if (pathname === '/v1/models' && req.method === 'GET') return await handleModels(req, res);
    if (pathname === '/v1/chat/completions' && req.method === 'POST') return await handleChatCompletions(req, res);
    if (pathname === '/v1/messages' && req.method === 'POST') return await handleAnthropicMessages(req, res);
    if (pathname === '/v1/completions' && req.method === 'POST') {
      sendOpenAiError(res, 400, '暂不支持 legacy completions，请用 /v1/chat/completions', 'unsupported_endpoint');
      return;
    }
    sendOpenAiError(res, 404, `未知路由 ${req.method} ${pathname}`, 'not_found');
  } catch (err) {
    if (!res.headersSent) sendOpenAiError(res, 500, err?.message || '内部错误', 'internal_error');
    else res.end();
  }
});

server.listen(PORT, HOST, async () => {
  console.log(`[bizos2api] listening on http://${HOST}:${PORT}`);
  console.log(`[bizos2api] auth: ${API_KEY ? 'API key required' : 'OPEN (no key)'}`);
  console.log('[bizos2api] upstream: BizOS cloud native channel (bizos.model.v1)');
  try {
    const p = await getPool();
    if (p) {
      const models = await p.models();
      console.log(`[bizos2api] 账号池就绪, ${p.size} 个账号, ${models.length} models`);
    } else {
      const up = await getUpstream();
      const models = await up.models();
      console.log(`[bizos2api] lease ok, ${models.length} models`);
    }
  } catch (err) {
    upstreamError = err;
    console.error('[bizos2api] 上游预热失败:', err.code || '', err.message);
  }
});

module.exports = { server };
