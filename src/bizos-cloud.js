'use strict';
/**
 * BizOS 云端客户端（device-proof 通道）。
 *
 * 逆向来源（Confirmed，见 docs/RECON.md）：
 *   app.asar → packages/device-identity/session.cjs（DeviceSession.open / headers）
 *   app.asar → packages/device-identity/protocol.cjs（signChallenge / signRequest）
 *
 * 关键点：
 *   - 云端 /api/desktop/v1/* 的模型通道要求「设备证明」，纯 Bearer 会被拒：
 *       AUTH_INVALID: "A model-audience BizOS Agent lease is required."
 *       DEVICE_PROOF_REQUIRED: "The registered device proof was rejected."
 *   - 正规流程：
 *       1. GET  /api/desktop/v1/devices?workspace_id=…        → 找已登记设备
 *       2. POST /api/desktop/v1/devices/challenge  {workspace_id, purpose:"lease", device_id}
 *                                                        → challenge（signing_payload）
 *       3. 签名 challenge（bizos.device-challenge.v1）
 *       4. POST /api/desktop/v1/workspaces/{id}/device-gateway-lease
 *                      {device_id, challenge_id, signature}
 *                                                        → lease_token / business_agent_token
 *       5. 之后每个受保护请求带 device proof 头（bizos.device-request.v1）
 */

const crypto = require('node:crypto');
const { DeviceIdentity } = require('./bizos-device');

const DEVICE_PATHS = {
  enrollment_authorization_path: '/api/desktop/v1/devices/enrollment-authorization',
  challenge_path: '/api/desktop/v1/devices/challenge',
  register_path: '/api/desktop/v1/devices/register',
  devices_path: '/api/desktop/v1/devices',
};

/** challenge 结构校验（对齐 protocol.cjs::signChallenge）。 */
function validateChallenge(challenge, { origin, accountId, workspaceId, publicKeySha256, deviceId, purpose }) {
  if (!challenge || typeof challenge.challenge_id !== 'string' || !challenge.challenge_id) {
    throw Object.assign(new Error('Device challenge is invalid'), { code: 'DEVICE_CHALLENGE_INVALID' });
  }
  if (typeof challenge.signing_payload !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(challenge.signing_payload)) {
    throw Object.assign(new Error('Device challenge is invalid'), { code: 'DEVICE_CHALLENGE_INVALID' });
  }
  const expiresAt = typeof challenge.expires_at === 'number' ? challenge.expires_at * 1000 : Date.parse(challenge.expires_at);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    throw Object.assign(new Error('Device challenge expired'), { code: 'DEVICE_CHALLENGE_INVALID' });
  }
  const raw = Buffer.from(challenge.signing_payload, 'base64');
  if (!raw.length || raw.length > 0x10000) {
    throw Object.assign(new Error('Device challenge payload is invalid'), { code: 'DEVICE_CHALLENGE_INVALID' });
  }
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: false }).decode(raw));
  } catch {
    throw Object.assign(new Error('Challenge is not a device-v1 message'), { code: 'DEVICE_CHALLENGE_SCOPE_MISMATCH' });
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 0xb ||
    parsed.some((x) => typeof x !== 'string') ||
    parsed[0] !== 'bizos.device-challenge.v1' ||
    parsed[1] !== origin ||
    parsed[2] !== challenge.challenge_id ||
    parsed[3] !== purpose ||
    parsed[4] !== accountId ||
    parsed[5] !== workspaceId ||
    parsed[7] !== publicKeySha256 ||
    parsed[8] !== deviceId
  ) {
    throw Object.assign(new Error('Challenge domain, account, workspace, key or expiry mismatch'), {
      code: 'DEVICE_CHALLENGE_SCOPE_MISMATCH',
    });
  }
  return raw;
}

class BizOSCloud {
  /**
   * @param {{origin?: string, workspaceId: string, accountId: string, deviceId: string,
   *          token: string, helperPath?: string, keyVersion?: number,
   *          fetchImpl?: typeof fetch, proxy?: string}} opts
   */
  constructor(opts) {
    this.origin = opts.origin || 'https://bizos-ai.com';
    this.workspaceId = opts.workspaceId;
    this.accountId = opts.accountId;
    this.deviceId = opts.deviceId;
    this.token = opts.token;
    this.fetchImpl = opts.fetchImpl || fetch;
    this.keyVersion = opts.keyVersion || 1;
    this.identity = new DeviceIdentity({
      helperPath: opts.helperPath,
      origin: this.origin,
      accountId: this.accountId,
      deviceId: this.deviceId,
      keyVersion: this.keyVersion,
    });
    this.lease = null;
  }

  /** 裸 HTTP（走代理时由 NODE_EXTRA_CA_CERTS / 代理环境处理）。 */
  async raw(path, { method = 'GET', body, headers = {}, token = this.token } = {}) {
    const h = {
      accept: 'application/json',
      'X-BizOS-Model-Catalog': 'mimo-v26-v1',
      'X-BizOS-Go-Models': 'mimo-hy4-v1',
      'X-BizOS-Catalog-Fields': 'gpt62-v1',
      ...headers,
    };
    if (token) h.authorization = 'Bearer ' + token;
    let payload;
    if (body !== undefined) {
      payload = typeof body === 'string' ? body : JSON.stringify(body);
      h['content-type'] = 'application/json';
    }
    const res = await this.fetchImpl(this.origin + path, { method, headers: h, body: payload, redirect: 'error' });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* 非 JSON 响应 */
    }
    if (!res.ok) {
      const err = new Error(json?.error?.message || json?.detail || `HTTP ${res.status}`);
      err.status = res.status;
      err.code = json?.error?.code || null;
      err.body = json || text;
      throw err;
    }
    return json;
  }

  /** 带 device proof 头的受保护请求。 */
  async signed(path, { method = 'POST', body, token = this.token, extraHeaders = {} } = {}) {
    const rawBody = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
    const requestId = crypto.randomUUID();
    const proof = await this.identity.signRequest({
      method,
      pathWithQuery: path,
      rawBody,
      bearerToken: token,
      requestId,
    });
    const headers = {
      accept: 'application/json',
      'X-BizOS-Model-Catalog': 'mimo-v26-v1',
      'X-BizOS-Go-Models': 'mimo-hy4-v1',
      'X-BizOS-Catalog-Fields': 'gpt62-v1',
      'X-Request-Id': requestId,
      ...extraHeaders,
      ...proof,
    };
    if (token) headers.authorization = 'Bearer ' + token;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await this.fetchImpl(this.origin + path, {
      method,
      headers,
      body: body === undefined ? undefined : rawBody,
      redirect: 'error',
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* 非 JSON 响应 */
    }
    if (!res.ok) {
      const err = new Error(json?.error?.message || json?.detail || `HTTP ${res.status}`);
      err.status = res.status;
      err.code = json?.error?.code || null;
      err.body = json || text;
      throw err;
    }
    return json;
  }

  /**
   * 打开设备会话：查设备 → challenge → 签 → device-gateway-lease。
   * @returns {Promise<object>} lease
   */
  async open() {
    const status = await this.identity.status();
    if (!status.exists) {
      throw Object.assign(new Error('本机没有可用的设备密钥'), { code: 'DEVICE_REAUTH_REQUIRED' });
    }
    if (status.public_key_sha256 !== this.identity.cached?.public_key_sha256) {
      // 缓存刷新
    }
    this.publicKeySha256 = status.public_key_sha256;

    let binding = null;
    const devices = await this.raw(`${DEVICE_PATHS.devices_path}?workspace_id=${encodeURIComponent(this.workspaceId)}`);
    if (Array.isArray(devices?.devices)) {
      const matched = devices.devices.filter(
        (d) => d.public_key_sha256 === this.publicKeySha256 && d.state === 'active'
      );
      if (matched.length > 1) {
        throw Object.assign(new Error('设备公钥对应多个登记'), { code: 'DEVICE_REGISTRATION_INVALID' });
      }
      if (matched.length === 1) binding = matched[0];
    }

    if (!binding) {
      throw Object.assign(
        new Error('本机设备未在服务端登记（需重新登录以登记设备）'),
        { code: 'DEVICE_REAUTH_REQUIRED' }
      );
    }
    if (binding.device_id !== this.deviceId) {
      // 跟随服务端登记
      this.deviceId = binding.device_id;
      this.identity.deviceId = binding.device_id;
      this.identity.keyVersion = binding.key_version;
      this.keyVersion = binding.key_version;
    }

    const challenge = await this.raw(DEVICE_PATHS.challenge_path, {
      method: 'POST',
      body: { workspace_id: this.workspaceId, purpose: 'lease', device_id: binding.device_id },
    });

    const raw = validateChallenge(challenge, {
      origin: this.origin,
      accountId: this.accountId,
      workspaceId: this.workspaceId,
      publicKeySha256: this.publicKeySha256,
      deviceId: binding.device_id,
      purpose: 'lease',
    });

    const signed = await this.identity.signMessage(raw);
    if (signed.public_key_sha256 !== this.publicKeySha256) {
      throw Object.assign(new Error('Challenge signing key mismatch'), { code: 'DEVICE_PUBLIC_KEY_INVALID' });
    }

    const lease = await this.raw(
      `/api/desktop/v1/workspaces/${encodeURIComponent(this.workspaceId)}/device-gateway-lease`,
      {
        method: 'POST',
        body: { device_id: binding.device_id, challenge_id: challenge.challenge_id, signature: signed.signature },
      }
    );

    const db = lease?.device_binding;
    if (
      db?.schema !== 'bizos.device-binding.v1' ||
      db.algorithm !== 'p256-sha256' ||
      db.device_id !== binding.device_id ||
      db.key_version !== binding.key_version ||
      db.public_key_sha256 !== binding.public_key_sha256
    ) {
      throw Object.assign(new Error('运行授权未绑定当前设备'), { code: 'DEVICE_LEASE_UNBOUND' });
    }

    this.lease = lease;
    return lease;
  }
}

module.exports = { BizOSCloud, validateChallenge, DEVICE_PATHS };
