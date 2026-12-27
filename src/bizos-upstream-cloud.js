'use strict';
/**
 * bizos2api — BizOS 云端 native 模型通道客户端。
 *
 * 上游：POST https://bizos-ai.com/api/desktop/v1/model/stream
 * 协议：bizos.model.v1，SSE。
 *
 * 鉴权链：
 *   account JWT  →  device-gateway-lease (bzm_ lease_token)  →  每请求 device proof 头
 *
 * 逆向来源：app.asar packages/device-identity/{protocol,session,native}.cjs、
 *           packages/gateway/index.cjs。
 */

const crypto = require('node:crypto');
const { BizOSCloud } = require('./bizos-cloud');

const STREAM_PATH = '/api/desktop/v1/model/stream';
const STREAM_FEATURES = 'tool-preview-1,work-status-1';

class CloudUpstream {
  /**
   * @param {{origin?: string, workspaceId: string, accountId: string, deviceId: string,
   *          token: string, helperPath?: string, fetchImpl?: typeof fetch}} opts
   */
  constructor(opts) {
    this.origin = opts.origin || 'https://bizos-ai.com';
    this.cloud = new BizOSCloud({
      origin: this.origin,
      workspaceId: opts.workspaceId,
      accountId: opts.accountId,
      deviceId: opts.deviceId,
      token: opts.token,
      helperPath: opts.helperPath,
      fetchImpl: opts.fetchImpl,
    });
    this.lease = null;
    this.leaseExpiresAt = 0;
    this.catalog = null;
  }

  /** 确保 lease 有效（过期或缺失时重新取）。 */
  async ensureLease() {
    if (this.lease && Date.parse(this.lease.expires_at) - 60000 > Date.now()) return this.lease;
    this.lease = await this.cloud.open();
    this.leaseExpiresAt = Date.parse(this.lease.expires_at);
    return this.lease;
  }

  /** 模型目录。 */
  async models() {
    if (this.catalog) return this.catalog;
    const lease = await this.ensureLease();
    this.catalog = lease.model_catalog?.models || [];
    return this.catalog;
  }

  /**
   * 发起一次模型请求。
   * @param {{messages: Array, system?: string, modelId?: string, sessionId?: string,
   *          maxTokens?: number, reasoningEffort?: string, purpose?: string,
   *          onEvent?: (evt:object)=>void, signal?: AbortSignal}} req
   * @returns {Promise<{text:string, reasoning:string, usage:object|null, credits:object|null,
   *                    finish:string|null, requestId:string, events:object[]}>}
   */
  async complete(req) {
    const {
      messages,
      system,
      modelId,
      sessionId = crypto.randomBytes(16).toString('hex'),
      maxTokens,
      reasoningEffort,
      purpose,
      tools,
      onEvent = () => {},
      signal,
    } = req;

    const lease = await this.ensureLease();
    const body = {
      protocol: 'bizos.model.v1',
      messages: messages.map((m) => ({
        role: m.role,
        content: Array.isArray(m.content)
          ? m.content
          : [{ type: 'text', text: String(m.content ?? '') }],
      })),
      sessionId,
    };
    if (system) body.system = system;
    if (modelId) body.modelId = modelId;
    if (maxTokens) body.maxTokens = maxTokens;
    if (reasoningEffort) body.reasoningEffort = reasoningEffort;
    if (purpose) body.purpose = purpose;
    // 工具定义：服务端只接受 {name, description, parameters(JSON schema)}
    if (Array.isArray(tools) && tools.length) {
      body.tools = tools.map((t) => ({
        name: t.name,
        description: t.description || '',
        parameters: t.parameters || t.input_schema || t.inputSchema || { type: 'object', properties: {} },
      }));
    }

    const raw = JSON.stringify(body);
    const requestId = crypto.randomUUID();
    const proof = await this.cloud.identity.signRequest({
      method: 'POST',
      pathWithQuery: STREAM_PATH,
      rawBody: raw,
      bearerToken: lease.lease_token,
      requestId,
    });

    const headers = {
      accept: 'text/event-stream',
      'content-type': 'application/json',
      authorization: 'Bearer ' + lease.lease_token,
      'Idempotency-Key': requestId,
      'X-Request-Id': requestId,
      'X-BizOS-Stream-Features': STREAM_FEATURES,
      'X-BizOS-Context-Window': String(lease.context_window),
      'X-BizOS-Agent-Protocol': lease.agent.protocol,
      'X-BizOS-Agent-Id': lease.agent.id,
      'X-BizOS-Service-Origin': this.origin,
      ...proof,
    };

    const res = await this.cloud.fetchImpl(this.origin + STREAM_PATH, {
      method: 'POST',
      headers,
      body: raw,
      redirect: 'error',
      signal,
    });

    if (!res.ok) {
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        /* 非 JSON */
      }
      const err = new Error(json?.error?.message || json?.detail || `HTTP ${res.status}`);
      err.status = res.status;
      err.code = json?.error?.code || null;
      err.body = json || text;
      throw err;
    }

    return this.readSse(res, onEvent);
  }

  /** 解析 SSE 流，汇总文本 / reasoning / usage / credits。 */
  async readSse(res, onEvent) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let text = '';
    let reasoning = '';
    let usage = null;
    let credits = null;
    let finish = null;
    const events = [];
    const blocks = new Map();
    const toolCalls = new Map(); // key = tool call id（preview 与 block-end 的 index 不同，需按 id 去重）

    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) return;
      const payload = trimmed.slice(5).trim();
      if (payload === '[DONE]') return;
      let evt;
      try {
        evt = JSON.parse(payload);
      } catch {
        return;
      }
      events.push(evt);
      onEvent(evt);

      switch (evt.type) {
        case 'text-delta':
          if (typeof evt.text === 'string') text += evt.text;
          break;
        case 'reasoning-summary-delta':
          if (typeof evt.text === 'string') reasoning += evt.text;
          break;
        case 'block-end':
          if (evt.block?.type === 'text' && typeof evt.block.text === 'string') {
            blocks.set(evt.index, evt.block.text);
          } else if (evt.block?.type === 'tool-call') {
            // 最终工具调用（权威版本，覆盖 preview / delta）
            toolCalls.set(evt.block.id, {
              id: evt.block.id,
              name: evt.block.name,
              arguments: evt.block.arguments,
            });
          }
          break;
        case 'tool-preview-ready':
          // 预览阶段的工具调用，block-end 未到达时兜底（按 id 去重）
          if (!toolCalls.has(evt.id)) {
            toolCalls.set(evt.id, {
              id: evt.id,
              name: evt.name,
              arguments: evt.arguments,
            });
          }
          break;
        case 'usage':
          usage = evt.usage || null;
          break;
        case 'credits':
          credits = evt.credits || null;
          break;
        case 'finish':
          finish = evt.reason?.kind || null;
          break;
        default:
          break;
      }
    };

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        handleLine(line);
      }
    }
    if (buffer) handleLine(buffer);

    // 优先用 block-end 的完整文本（避免 delta 丢失）
    if (blocks.size) {
      const joined = [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, t]) => t).join('');
      if (joined.length >= text.length) text = joined;
    }

    // 工具调用：按 id 去重后输出，arguments 统一成对象
    const calls = [...toolCalls.values()].map((c) => {
      let args = {};
      try {
        args = typeof c.arguments === 'string' ? JSON.parse(c.arguments) : c.arguments || {};
      } catch {
        args = {};
      }
      return { id: c.id, name: c.name, arguments: args };
    });

    return {
      text,
      reasoning,
      toolCalls: calls,
      usage,
      credits,
      finish,
      requestId: events.find((e) => e.requestId)?.requestId || null,
      events,
    };
  }
}

module.exports = { CloudUpstream, STREAM_PATH, STREAM_FEATURES };
