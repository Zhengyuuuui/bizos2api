'use strict';
/**
 * BizOS 设备证明（device proof）客户端。
 *
 * 逆向来源（Confirmed，见 docs/RECON.md）：
 *   app.asar → packages/device-identity/protocol.cjs（requestSigningPayload / signRequest）
 *   app.asar → packages/device-identity/native.cjs（helper 调用）
 *
 * 协议要点：
 *   - 签名算法：ECDSA P-256 / SHA-256，DER 编码
 *   - 公钥：X9.63 未压缩格式（0x04 || X || Y），base64
 *   - 私钥：macOS Keychain 硬件保护，不可导出；由随包 helper 代签
 *   - 待签 payload：JSON 数组（11 元素），UTF-8
 *       ["bizos.device-request.v1", origin, method, pathWithQuery,
 *        sha256hex(rawBody), sha256hex(bearerToken), requestId, deviceId,
 *        String(keyVersion), nonce, String(timestampUnixSec)]
 *   - 请求头：
 *       X-BizOS-Device-Id
 *       X-BizOS-Device-Key-Version
 *       X-BizOS-Device-Nonce      (base64url, 32 bytes)
 *       X-BizOS-Device-Timestamp  (unix 秒, 10-12 位数字)
 *       X-BizOS-Device-Signature  (base64 DER)
 *
 * helper 协议（stdin 单个 JSON，stdout 单个 JSON）：
 *   { action: "sign", origin, account_id, key_slot, message: base64 }
 *   → { ok: true, result: { signature, public_key, public_key_sha256, ... } }
 */

const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HELPER_REL = path.join(
  'bizos-device-identity',
  'BizOS Device Identity.app',
  'Contents',
  'MacOS',
  'bizos-device-identity'
);

const MAX_SIGNED_BODY_BYTES = 8 * 1024 * 1024;

function sha256hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

const HELPER_CANDIDATES = [
  '/Applications/BizOS.app/Contents/Resources',
  path.join(os.homedir(), 'Applications', 'BizOS.app', 'Contents', 'Resources'),
  path.join(os.homedir(), 'Downloads', 'BizOS.app', 'Contents', 'Resources'),
];

/** 探测本机 BizOS.app 的 Resources 目录（helper 在其中）。 */
function defaultHelperPath(appResources) {
  const explicit = appResources || process.env.BIZOS_APP_RESOURCES;
  if (explicit) return path.join(explicit, HELPER_REL);
  for (const base of HELPER_CANDIDATES) {
    const candidate = path.join(base, HELPER_REL);
    if (fs.existsSync(candidate)) return candidate;
  }
  return path.join(HELPER_CANDIDATES[0], HELPER_REL);
}

/**
 * 校验 origin 必须是规范 HTTPS origin（与 protocol.cjs::validateOrigin 一致）。
 */
function validateOrigin(origin) {
  if (typeof origin !== 'string' || !origin) {
    throw Object.assign(new Error('Canonical HTTPS origin required'), { code: 'DEVICE_PROTOCOL_INVALID' });
  }
  const u = new URL(origin);
  if (u.protocol !== 'https:' || u.origin !== origin || u.username || u.password) {
    throw Object.assign(new Error('Canonical HTTPS origin required'), { code: 'DEVICE_PROTOCOL_INVALID' });
  }
  return origin;
}

/**
 * 构造待签 payload（严格对齐 protocol.cjs::requestSigningPayload）。
 */
function requestSigningPayload({
  origin,
  method,
  pathWithQuery,
  rawBody = '',
  bearerToken,
  requestId,
  deviceId,
  keyVersion,
  nonce = crypto.randomBytes(0x20).toString('base64url'),
  timestamp = Math.floor(Date.now() / 1000),
}) {
  validateOrigin(origin);
  if (typeof method !== 'string' || !/^[A-Z]+$/.test(method)) {
    throw Object.assign(new Error('Invalid protected request target'), { code: 'DEVICE_PROTOCOL_INVALID' });
  }
  if (typeof pathWithQuery !== 'string' || !pathWithQuery.startsWith('/') || pathWithQuery.startsWith('//') || /[#\r\n\\]/.test(pathWithQuery)) {
    throw Object.assign(new Error('Invalid protected request target'), { code: 'DEVICE_PROTOCOL_INVALID' });
  }
  if (typeof rawBody !== 'string') {
    throw Object.assign(new Error('Raw UTF-8 request body is required'), { code: 'DEVICE_PROTOCOL_INVALID' });
  }
  if (Buffer.byteLength(rawBody) > MAX_SIGNED_BODY_BYTES) {
    throw Object.assign(new Error('Request body is over the 8 MiB device-signed limit'), {
      code: 'DEVICE_REQUEST_TOO_LARGE',
    });
  }
  if (typeof bearerToken !== 'string' || !bearerToken) {
    throw Object.assign(new Error('Bearer token is required'), { code: 'DEVICE_BEARER_REQUIRED' });
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(requestId || '') || requestId.length > 0xc0) {
    throw Object.assign(new Error('Invalid request ID'), { code: 'DEVICE_PROTOCOL_INVALID' });
  }
  if (!/^bzd_[a-f0-9]{32}$/.test(deviceId || '')) {
    throw Object.assign(new Error('Invalid device ID'), { code: 'DEVICE_PROTOCOL_INVALID' });
  }
  if (!Number.isSafeInteger(keyVersion) || keyVersion < 1) {
    throw Object.assign(new Error('Invalid key version'), { code: 'DEVICE_PROTOCOL_INVALID' });
  }
  if (!Number.isSafeInteger(timestamp) || !/^\d{10,12}$/.test(String(timestamp))) {
    throw Object.assign(new Error('Invalid timestamp'), { code: 'DEVICE_PROTOCOL_INVALID' });
  }
  if (typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(nonce) || Buffer.from(nonce, 'base64url').length !== 0x20) {
    throw Object.assign(new Error('Invalid nonce'), { code: 'DEVICE_PROTOCOL_INVALID' });
  }

  const payload = [
    'bizos.device-request.v1',
    origin,
    method,
    pathWithQuery,
    sha256hex(Buffer.from(rawBody, 'utf8')),
    sha256hex(Buffer.from(bearerToken, 'utf8')),
    requestId,
    deviceId,
    String(keyVersion),
    nonce,
    String(timestamp),
  ];

  return { payload: Buffer.from(JSON.stringify(payload), 'utf8'), nonce, timestamp, deviceId, keyVersion };
}

/** 调用 native helper 执行一次操作。 */
function invokeHelper(helperPath, request, { timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(helperPath, [], {
      env: { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' },
      maxBuffer: 0x20000,
      timeout: timeoutMs,
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('error', (e) =>
      reject(Object.assign(new Error('Device helper could not start'), { code: 'DEVICE_HELPER_UNAVAILABLE', cause: e }))
    );
    child.on('close', () => {
      let parsed;
      try {
        parsed = JSON.parse(out);
      } catch {
        return reject(
          Object.assign(new Error('Device helper returned no valid response'), { code: 'DEVICE_HELPER_RESPONSE_INVALID' })
        );
      }
      if (parsed?.ok !== true) {
        const e = parsed?.error || {};
        return reject(
          Object.assign(new Error(e.message || 'Device operation failed'), {
            code: e.code || 'DEVICE_HELPER_FAILED',
            osStatus: Number.isInteger(e.osStatus) ? e.osStatus : null,
          })
        );
      }
      resolve(parsed.result);
    });
    child.stdin.end(JSON.stringify(request));
  });
}

class DeviceIdentity {
  /**
   * @param {{helperPath?: string, origin: string, accountId: string, deviceId: string,
   *          keyVersion?: number, keySlot?: string, timeoutMs?: number}} opts
   */
  constructor(opts) {
    this.helperPath = opts.helperPath || defaultHelperPath();
    this.origin = validateOrigin(opts.origin);
    this.accountId = opts.accountId;
    this.deviceId = opts.deviceId;
    this.keyVersion = opts.keyVersion || 1;
    this.keySlot = opts.keySlot || 'primary';
    this.timeoutMs = opts.timeoutMs || 15000;
    this.cached = null;
  }

  /** 读取本机设备公钥状态。 */
  async status() {
    const result = await invokeHelper(
      this.helperPath,
      { action: 'status', origin: this.origin, account_id: this.accountId, key_slot: this.keySlot },
      { timeoutMs: this.timeoutMs }
    );
    this.cached = result;
    return result;
  }

  /**
   * 对任意原始字节签名（用于 challenge 签名）。
   * @param {Buffer} raw 待签字节
   * @returns {Promise<{signature: string, public_key: string, public_key_sha256: string}>}
   */
  async signMessage(raw) {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8');
    const result = await invokeHelper(
      this.helperPath,
      {
        action: 'sign',
        origin: this.origin,
        account_id: this.accountId,
        key_slot: this.keySlot,
        message: buf.toString('base64'),
      },
      { timeoutMs: this.timeoutMs }
    );
    if (!result || typeof result.signature !== 'string') {
      throw Object.assign(new Error('Device helper returned no signature'), { code: 'DEVICE_HELPER_RESPONSE_INVALID' });
    }
    return result;
  }

  /**
   * 为一个请求生成 device proof 头。
   * @returns {Promise<Record<string,string>>} 请求头
   */
  async signRequest({ method, pathWithQuery, rawBody = '', bearerToken, requestId = crypto.randomUUID() }) {
    const prepared = requestSigningPayload({
      origin: this.origin,
      method,
      pathWithQuery,
      rawBody,
      bearerToken,
      requestId,
      deviceId: this.deviceId,
      keyVersion: this.keyVersion,
    });

    const result = await invokeHelper(
      this.helperPath,
      {
        action: 'sign',
        origin: this.origin,
        account_id: this.accountId,
        key_slot: this.keySlot,
        message: prepared.payload.toString('base64'),
      },
      { timeoutMs: this.timeoutMs }
    );

    if (!result || typeof result.signature !== 'string') {
      throw Object.assign(new Error('Device helper returned no signature'), { code: 'DEVICE_HELPER_RESPONSE_INVALID' });
    }

    return {
      'X-BizOS-Device-Id': prepared.deviceId,
      'X-BizOS-Device-Key-Version': String(prepared.keyVersion),
      'X-BizOS-Device-Nonce': prepared.nonce,
      'X-BizOS-Device-Timestamp': String(prepared.timestamp),
      'X-BizOS-Device-Signature': result.signature,
    };
  }
}

module.exports = {
  DeviceIdentity,
  requestSigningPayload,
  invokeHelper,
  validateOrigin,
  sha256hex,
  defaultHelperPath,
  HELPER_REL,
  MAX_SIGNED_BODY_BYTES,
};
