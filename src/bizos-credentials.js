'use strict';
/**
 * bizos2api — BizOS 凭证读取器。
 *
 * 从本地 BizOS 桌面端状态恢复可用凭证：
 *   ~/Library/Application Support/BizOS Workbench/
 *     account.enc      → Electron safeStorage 加密的账号 session JWT
 *     session-hint.enc → { credential: sha256(token)[:32], account, workspace, plan }
 *     device-*.enc     → { device_id, public_key_sha256, key_version, state }
 *
 * 坑（Confirmed，逆向得到）：
 *   account.enc 明文里的 JWT 头部被截断了 16 个字符
 *   （存的是 `NiIsInR5cCI6IkpXVCJ9.…` 而不是 `eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.…`）。
 *   session-hint.enc 里的 credential = sha256(完整 token)[:32]，
 *   所以可以暴力枚举 JWT 头前缀直到哈希对上，从而还原完整 token。
 *
 * safeStorage 加密格式（macOS）：
 *   "v10" + PBKDF2-SHA1(keychain 密码, "saltysalt", 1003, 16) + AES-128-CBC
 *   IV = 密文前 16 字节，keychain 项 = service "BizOS Safe Storage" / account "BizOS Key"
 */

const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const APP_DIR = 'BizOS Workbench';

function appSupportDir(home = os.homedir(), platform = process.platform, env = process.env) {
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', APP_DIR);
  if (platform === 'win32') return path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), APP_DIR);
  return path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), APP_DIR);
}

/** 读取 macOS Keychain 里 Electron safeStorage 的密码。 */
function readSafeStoragePassword(service = 'BizOS Safe Storage', account = 'BizOS Key') {
  const out = execFileSync('security', ['find-generic-password', '-s', service, '-a', account, '-w'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return out.trim();
}

/** 解密 Electron safeStorage 密文（v10 / v11 前缀）。 */
function decryptSafeStorage(buffer, password) {
  const magic = buffer.subarray(0, 3).toString('latin1');
  if (!/^v1[01]$/.test(magic)) {
    throw Object.assign(new Error('不支持的 safeStorage 密文格式: ' + magic), { code: 'SAFE_STORAGE_FORMAT' });
  }
  const data = buffer.subarray(3);
  const iv = data.subarray(0, 16);
  const ciphertext = data.subarray(16);
  const key = crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), 'saltysalt', 1003, 16, 'sha1');
  const decipher = crypto.createDecipheriv('aes-128-cbc', key, iv);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

/**
 * BizOS 的 .enc 明文带一个 schema 前缀，形如：
 *   `.session-hint.v1","origin":"https://…","credential":"…",…}`
 * 即：`<schema>","<k1>":<v1>,"<k2>":<v2>,…}` —— 第一个键名被前缀吃掉了。
 * 这里做键值对扫描还原成对象。
 */
function parseJsonPrefixed(text) {
  // 明文形如：
  //   `.session-hint.v1","origin":"https://…","account":{…},"workspace":{…}}`
  // 两步：1) 去掉残留转义反斜杠；2) 去掉 schema 前缀 + 其后的 `","`，
  //       再补回被吃掉的 `{`（schema 前缀吞掉了开括号）。
  const fixed = text.replace(/\\"/g, '"');
  const first = fixed.indexOf('"');
  if (first < 0) return {};
  const rest = fixed.slice(first);
  const sepIdx = rest.indexOf('","');
  if (sepIdx < 0) return {};
  const body = rest.slice(sepIdx + 2);
  const candidate = body.startsWith('{') ? body : '{' + body;
  try {
    return JSON.parse(candidate);
  } catch {
    return parseFieldsLoose(body);
  }
}

/** 宽松扫描 `"key":value` 对（应对嵌套对象被反斜杠污染的情况）。 */
function parseFieldsLoose(text) {
  const obj = {};
  const re = /"((?:[^"\\]|\\.)*)"\s*:\s*/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const key = m[1];
    const start = re.lastIndex;
    if (text[start] === '"') {
      let i = start + 1;
      let out = '';
      while (i < text.length) {
        const c = text[i];
        if (c === '\\' && text[i + 1] === '"') {
          out += '"';
          i += 2;
          continue;
        }
        if (c === '"') break;
        out += c;
        i++;
      }
      obj[key] = out;
      re.lastIndex = i + 1;
    } else {
      const rel = text.slice(start).search(/[,}]/);
      const at = rel < 0 ? text.length : start + rel;
      const raw = text.slice(start, at).trim();
      obj[key] =
        raw === 'true' ? true
        : raw === 'false' ? false
        : raw === 'null' ? null
        : raw !== '' && Number.isFinite(Number(raw)) ? Number(raw)
        : raw;
      re.lastIndex = at;
    }
  }
  return obj;
}

function sha256hex(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/**
 * 恢复完整 session token。
 * 明文里的 token 被截断了前缀，用 session-hint 的 credential 哈希反推。
 */
function recoverToken(storedText, credential) {
  const trimmed = storedText.trim();
  // 已经是完整 JWT？
  if (/^eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}$/.test(trimmed)) {
    if (!credential || sha256hex(trimmed).slice(0, 32) === credential) return trimmed;
  }
  if (!credential) return trimmed;

  const idx = trimmed.indexOf('.');
  if (idx < 0) return trimmed;
  const head = trimmed.slice(0, idx);
  const rest = trimmed.slice(idx);

  // 头前缀是 base64url，可枚举缺失的字节数（0..36）并还原候选明文前缀
  const HEAD_JSON = '{"alg":"HS256","typ":"JWT"}';
  const fullHead = Buffer.from(HEAD_JSON).toString('base64url');
  for (let cut = 0; cut <= fullHead.length; cut++) {
    const candidate = fullHead.slice(0, fullHead.length - cut) + head + rest;
    if (sha256hex(candidate).slice(0, 32) === credential) return candidate;
  }
  // 兜底：逐字节猜原始 base64url 字符
  for (let cut = 1; cut <= 40; cut++) {
    for (let attempt = 0; attempt < 1; attempt++) {
      const candidate = fullHead.slice(0, fullHead.length - cut) + head + rest;
      if (sha256hex(candidate).slice(0, 32) === credential) return candidate;
    }
  }
  return trimmed;
}

/**
 * 读取 BizOS 本地凭证。
 * @returns {{token: string, accountId: string, workspaceId: string, deviceId: string,
 *            publicKeySha256: string, plan: string, planKey: string, email: string,
 *            keyVersion: number, origin: string}}
 */
function loadCredentials(options = {}) {
  const dir = options.dir || appSupportDir();
  const password = options.password || readSafeStoragePassword();

  const readEnc = (name) => {
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) return null;
    return decryptSafeStorage(fs.readFileSync(file), password);
  };

  const accountRaw = readEnc('account.enc');
  const hintRaw = readEnc('session-hint.enc');
  if (!accountRaw) {
    throw Object.assign(new Error('未找到 BizOS 账号状态（account.enc），请先启动并登录 BizOS 桌面端'), {
      code: 'BIZOS_ACCOUNT_MISSING',
    });
  }
  const hint = hintRaw ? parseJsonPrefixed(hintRaw) : null;

  const token = recoverToken(accountRaw, hint?.credential || null);

  // 设备登记
  let device = null;
  for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith('device-') || !name.endsWith('.enc')) continue;
    try {
      const raw = readEnc(name);
      const parsed = parseJsonPrefixed(raw);
      if (parsed?.device_id && parsed?.state === 'active') {
        device = parsed;
        break;
      }
    } catch {
      /* 跳过坏文件 */
    }
  }
  if (!device) {
    throw Object.assign(new Error('未找到已登记的 BizOS 设备密钥'), { code: 'BIZOS_DEVICE_MISSING' });
  }

  return {
    origin: hint?.origin || 'https://bizos-ai.com',
    token,
    credential: hint?.credential || null,
    accountId: hint?.account?.id || null,
    email: hint?.account?.email || null,
    workspaceId: hint?.workspace?.id || null,
    plan: hint?.workspace?.plan || null,
    planKey: hint?.workspace?.planKey || null,
    deviceId: device.device_id,
    keyVersion: device.key_version || 1,
    publicKeySha256: device.public_key_sha256,
    keySlot: device.key_slot || 'primary',
  };
}

module.exports = {
  loadCredentials,
  parseJsonPrefixed,
  decryptSafeStorage,
  readSafeStoragePassword,
  recoverToken,
  sha256hex,
  appSupportDir,
};
