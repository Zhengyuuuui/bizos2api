'use strict';
/**
 * bizos2api — BizOS 设备登记（device enrollment）。
 *
 * 逆向来源（Confirmed，见 docs/RECON.md §5.4）：
 *   app.asar → packages/device-identity/session.cjs（open() 的登记分支）
 *   app.asar → packages/device-identity/protocol.cjs（challenge 载荷格式）
 *   app.asar → packages/device-identity/native.cjs（helper 协议）
 *
 * 完整链路（新账号没有已登记设备时必须走）：
 *
 *   1. helper ensure
 *        {action:"ensure", origin, account_id, key_slot}
 *        → {public_key, public_key_sha256, hardwareBacked:true, privateKeyExportable:false}
 *      密钥存在 Secure Enclave，按 (origin, account_id, key_slot) 分域，
 *      所以同一台机器可以为多个账号各建一把硬件密钥。
 *
 *   2. POST /api/desktop/v1/devices/enrollment-authorization
 *        {workspace_id, public_key, password}        （或 login_grant: bzg_…）
 *        → {enrollment_token: "bze_…", expires_at}
 *
 *   3. POST /api/desktop/v1/devices/challenge
 *        {workspace_id, purpose:"register", public_key, enrollment_token}
 *        → {challenge_id, signing_payload(base64)}
 *      signing_payload 解码后是 11 元素 JSON 数组：
 *        ["bizos.device-challenge.v1", origin, challenge_id, purpose,
 *         accountId, workspaceId, <64 hex>, publicKeySha256, deviceIdOrEmpty,
 *         String(expiresUnixSec), nonce]
 *
 *   4. helper sign（签 challenge 的原始字节）
 *
 *   5. POST /api/desktop/v1/devices/register
 *        {workspace_id, public_key, challenge_id, signature, label}
 *        → {device_id:"bzd_…", key_version, public_key_sha256, state:"active"}
 */

const { invokeHelper, defaultHelperPath } = require('./bizos-device');

const DEVICE_PATHS = {
  enrollmentAuthorization: '/api/desktop/v1/devices/enrollment-authorization',
  challenge: '/api/desktop/v1/devices/challenge',
  register: '/api/desktop/v1/devices/register',
  devices: '/api/desktop/v1/devices',
};

const ENROLLMENT_TOKEN_RE = /^bze_[A-Za-z0-9_-]{43}$/;
const DEVICE_ID_RE = /^bzd_[a-f0-9]{32}$/;

class BizOSDeviceEnroller {
  /**
   * @param {{origin?: string, helperPath?: string, fetchImpl?: typeof fetch,
   *          timeoutMs?: number}} opts
   */
  constructor(opts = {}) {
    this.origin = opts.origin || 'https://bizos-ai.com';
    this.helperPath = opts.helperPath || defaultHelperPath(opts.appResources);
    this.fetchImpl = opts.fetchImpl || fetch;
    this.timeoutMs = opts.timeoutMs || 30000;
  }

  async post(path, body, token) {
    const headers = {
      accept: 'application/json',
      'content-type': 'application/json',
      'X-BizOS-Model-Catalog': 'mimo-v26-v1',
      'X-BizOS-Go-Models': 'mimo-hy4-v1',
      'X-BizOS-Catalog-Fields': 'gpt62-v1',
      'X-BizOS-Lang': 'zh',
    };
    if (token) headers.authorization = 'Bearer ' + token;
    const res = await this.fetchImpl(this.origin + path, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      redirect: 'error',
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* 非 JSON */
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

  /** 读取（或创建）本机 Secure Enclave 设备密钥。 */
  async ensureKey(accountId, keySlot = 'primary') {
    const result = await invokeHelper(
      this.helperPath,
      { action: 'ensure', origin: this.origin, account_id: accountId, key_slot: keySlot },
      { timeoutMs: this.timeoutMs }
    );
    if (!result || typeof result.public_key !== 'string') {
      throw Object.assign(new Error('设备 helper 未返回公钥'), { code: 'DEVICE_HELPER_RESPONSE_INVALID' });
    }
    return result;
  }

  /** 查询本机设备密钥状态（不创建）。 */
  async keyStatus(accountId, keySlot = 'primary') {
    return invokeHelper(
      this.helperPath,
      { action: 'status', origin: this.origin, account_id: accountId, key_slot: keySlot },
      { timeoutMs: this.timeoutMs }
    );
  }

  /** 服务端已登记的设备列表。 */
  async listDevices(workspaceId, token) {
    const headers = { accept: 'application/json' };
    if (token) headers.authorization = 'Bearer ' + token;
    const res = await this.fetchImpl(
      `${this.origin}${DEVICE_PATHS.devices}?workspace_id=${encodeURIComponent(workspaceId)}`,
      { headers, redirect: 'error' }
    );
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* 非 JSON */
    }
    if (!res.ok) {
      const err = new Error(json?.error?.message || json?.detail || `HTTP ${res.status}`);
      err.status = res.status;
      err.body = json || text;
      throw err;
    }
    return json?.devices || [];
  }

  /**
   * 完整登记一个设备。
   * @param {{workspaceId: string, accountId: string, token: string,
   *          password?: string, loginGrant?: string, label?: string,
   *          keySlot?: string, skipIfRegistered?: boolean}} args
   */
  async enroll(args) {
    const {
      workspaceId,
      accountId,
      token,
      password,
      loginGrant,
      label = 'BizOS Mac',
      keySlot = 'primary',
      skipIfRegistered = true,
    } = args;

    if (!password && !loginGrant) {
      throw Object.assign(new Error('设备登记需要账户密码或 login_grant'), { code: 'DEVICE_REAUTH_REQUIRED' });
    }

    // 已有同公钥的 active 登记就直接复用
    const key = await this.ensureKey(accountId, keySlot);
    if (skipIfRegistered) {
      const devices = await this.listDevices(workspaceId, token);
      const matched = devices.filter(
        (d) => d.public_key_sha256 === key.public_key_sha256 && d.state === 'active'
      );
      if (matched.length === 1) {
        return { ...matched[0], reused: true, public_key_sha256: key.public_key_sha256 };
      }
    }

    // 1. enrollment authorization
    const authBody = { workspace_id: workspaceId, public_key: key.public_key };
    if (password) authBody.password = password;
    else authBody.login_grant = loginGrant;
    const enroll = await this.post(DEVICE_PATHS.enrollmentAuthorization, authBody, token);
    if (
      typeof enroll?.enrollment_token !== 'string' ||
      !ENROLLMENT_TOKEN_RE.test(enroll.enrollment_token) ||
      !Number.isFinite(Date.parse(enroll.expires_at))
    ) {
      throw Object.assign(new Error('设备登记授权无效'), { code: 'DEVICE_ENROLLMENT_INVALID' });
    }

    // 2. challenge (purpose=register)
    const challenge = await this.post(
      DEVICE_PATHS.challenge,
      {
        workspace_id: workspaceId,
        purpose: 'register',
        public_key: key.public_key,
        enrollment_token: enroll.enrollment_token,
      },
      token
    );
    if (typeof challenge?.signing_payload !== 'string') {
      throw Object.assign(new Error('设备 challenge 无效'), { code: 'DEVICE_CHALLENGE_INVALID' });
    }
    const raw = Buffer.from(challenge.signing_payload, 'base64');
    if (!raw.length || raw.length > 0x10000) {
      throw Object.assign(new Error('设备 challenge 载荷无效'), { code: 'DEVICE_CHALLENGE_INVALID' });
    }

    // 3. 签名
    const signed = await invokeHelper(
      this.helperPath,
      {
        action: 'sign',
        origin: this.origin,
        account_id: accountId,
        key_slot: keySlot,
        message: raw.toString('base64'),
      },
      { timeoutMs: this.timeoutMs }
    );

    // 4. register
    const registration = await this.post(
      DEVICE_PATHS.register,
      {
        workspace_id: workspaceId,
        public_key: key.public_key,
        challenge_id: challenge.challenge_id,
        signature: signed.signature,
        label,
      },
      token
    );
    if (typeof registration?.device_id !== 'string' || !DEVICE_ID_RE.test(registration.device_id)) {
      throw Object.assign(new Error('设备登记结果无效'), { code: 'DEVICE_REGISTRATION_INVALID' });
    }
    return { ...registration, reused: false };
  }
}

module.exports = { BizOSDeviceEnroller, DEVICE_PATHS, ENROLLMENT_TOKEN_RE, DEVICE_ID_RE };
