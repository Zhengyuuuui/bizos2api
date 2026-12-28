'use strict';
/**
 * bizos2api — 临时邮箱（Cloudflare Worker）客户端。
 *
 * 后端契约（2026-12-28 实测确认）：
 *
 *   管理员（请求头 x-admin-auth: <admin passkey>）
 *     POST /admin/new_address   {name, enablePrefix?, domain?}
 *                               -> {jwt, address, address_id}
 *     GET  /admin/address?limit&offset        -> {results:[...], count}
 *     GET  /admin/mails?limit&offset&address=  -> {results:[...], count}
 *     DELETE /admin/delete_address/{id}
 *
 *   邮箱用户（请求头 Authorization: Bearer <address jwt>）
 *     GET /api/mails?limit&offset -> {results:[...], count}
 *     GET /api/mail/{id}
 *     GET /api/settings
 *
 * 验证码提取：BizOS 邮件正文是 quoted-printable，验证码放在
 *   <span style="...font-size:32px...">NNNNNN</span>
 * 用「去标签 → 找 6 位数字」提取，但要避开邮件里的追踪链接里的假码，
 * 所以优先取 HTML 标签内的 6 位数字，取不到再退回纯文本。
 */

const crypto = require('node:crypto');

/** quoted-printable 解码（=XX → 字节，soft line break `=` 续行）。 */
function decodeQP(text) {
  const joined = text.replace(/=\r?\n/g, ''); // soft line break
  const bytes = [];
  for (let i = 0; i < joined.length; i++) {
    if (joined[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(joined.slice(i + 1, i + 3))) {
      bytes.push(parseInt(joined.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(joined.charCodeAt(i) & 0xff);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/** HTML 去标签 + 实体还原。 */
function htmlToText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n');
}

class TempMail {
  /**
   * @param {{base?: string, adminPasskey: string, domain?: string,
   *          fetchImpl?: typeof fetch, timeoutMs?: number}} opts
   */
  constructor(opts = {}) {
    this.base = (opts.base || 'https://yunex-temp-email.zysgm123.workers.dev').replace(/\/+$/, '');
    this.adminPasskey = opts.adminPasskey;
    this.domain = opts.domain || 'yunex.ccwu.cc';
    this.fetchImpl = opts.fetchImpl || fetch;
    this.timeoutMs = opts.timeoutMs || 30000;
  }

  async request(path, { method = 'GET', headers = {}, json } = {}) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(this.base + path, {
        method,
        headers: { accept: 'application/json', ...(json ? { 'content-type': 'application/json' } : {}), ...headers },
        body: json ? JSON.stringify(json) : undefined,
        signal: ac.signal,
      });
      const text = await res.text();
      let data = null;
      try {
        data = JSON.parse(text);
      } catch {
        /* 非 JSON */
      }
      return { status: res.status, data, text };
    } finally {
      clearTimeout(timer);
    }
  }

  adminHeaders() {
    return { 'x-admin-auth': this.adminPasskey };
  }

  /** 新建一个邮箱地址。 */
  async newAddress(name, domain = this.domain) {
    const local = name || crypto.randomBytes(6).toString('hex');
    const r = await this.request('/admin/new_address', {
      method: 'POST',
      headers: this.adminHeaders(),
      json: { name: local, enablePrefix: true, domain },
    });
    if (r.status !== 200 || !r.data || !r.data.address) {
      throw new Error(`new_address 失败 ${r.status}: ${(r.text || '').slice(0, 200)}`);
    }
    return { address: r.data.address, jwt: r.data.jwt, addressId: r.data.address_id };
  }

  /** 删除邮箱地址。 */
  async deleteAddress(addressId) {
    const r = await this.request(`/admin/delete_address/${addressId}`, {
      method: 'DELETE',
      headers: this.adminHeaders(),
    });
    return r.status === 200 || r.status === 204;
  }

  /** 列出某地址的邮件（管理员读）。 */
  async listMails(address, limit = 10, offset = 0) {
    const r = await this.request(`/admin/mails?limit=${limit}&offset=${offset}&address=${encodeURIComponent(address)}`, {
      headers: this.adminHeaders(),
    });
    if (r.status !== 200 || !r.data) return [];
    return r.data.results || [];
  }

  /** 用地址 JWT 读收件箱。 */
  async inbox(jwt, limit = 10, offset = 0) {
    const r = await this.request(`/api/mails?limit=${limit}&offset=${offset}`, {
      headers: { Authorization: `Bearer ${jwt}` },
    });
    if (r.status !== 200 || !r.data) return [];
    return r.data.results || [];
  }

  /**
   * 等待一封来自某发件人的新邮件，并提取验证码。
   * @param {string} address 邮箱地址
   * @param {string} jwt 地址 JWT
   * @param {{from?: string, timeoutMs?: number, pollMs?: number}} opts
   * @returns {Promise<{mail:object, code:string|null, text:string}>}
   */
  async waitForCode(address, jwt, opts = {}) {
    const from = opts.from || 'bizos';
    const timeoutMs = opts.timeoutMs || 120000;
    const pollMs = opts.pollMs || 3000;
    const deadline = Date.now() + timeoutMs;
    const seen = new Set();

    while (Date.now() < deadline) {
      const mails = await this.listMails(address, 20, 0);
      for (const m of mails) {
        if (seen.has(m.id)) continue;
        seen.add(m.id);
        const source = String(m.source || '').toLowerCase();
        if (from && !source.includes(from)) continue;
        const text = this.extractText(m.raw || '');
        const code = extractCode(m.raw || '', text);
        if (code) return { mail: m, code, text };
      }
      await sleep(pollMs);
    }
    throw new Error(`等待 ${from} 验证码超时（${timeoutMs}ms）`);
  }

  /** 邮件原文 → 可读文本（自动识别 quoted-printable）。 */
  extractText(raw) {
    if (!raw) return '';
    let s = raw;
    const qp = /Content-Transfer-Encoding:\s*quoted-printable/i.test(s);
    if (qp) {
      // 只对正文部分解码；正文一般在最后一个 header 空行之后
      const idx = s.search(/\r?\n\r?\n/);
      const head = idx >= 0 ? s.slice(0, idx) : '';
      const body = idx >= 0 ? s.slice(idx) : s;
      s = head + decodeQP(body);
    }
    const html = /<html|<body|<div|<span|<table/i.test(s);
    return html ? htmlToText(s) : s;
  }
}

/**
 * 从邮件原文里提取 6 位验证码。
 * 优先取 HTML 标签内的 6 位数字（BizOS 用的就是这个），
 * 其次取「验证码」附近标注的数字，最后退回纯文本里最常见的 6 位数字。
 */
function extractCode(raw, text = null) {
  const body = text ?? htmlToText(decodeQP(raw || ''));

  // 1) HTML 标签内的裸 6 位数字
  const inTag = [...body.matchAll(/>\s*(\d{6})\s*</g)].map((m) => m[1]);
  if (inTag.length) return inTag[inTag.length - 1];

  // 2) 标注型：「验证码：123456」/「Verification Code: 123456」
  const labelled = [
    /验证码[^0-9]{0,40}(\d{6})/,
    /Verification\s*Code[^0-9]{0,40}(\d{6})/i,
    /code[^0-9]{0,20}(\d{6})/i,
  ];
  for (const re of labelled) {
    const m = re.exec(body);
    if (m) return m[1];
  }

  // 3) 纯文本里的 6 位数字（取出现次数最多的）
  const all = [...body.matchAll(/(?<!\d)(\d{6})(?!\d)/g)].map((m) => m[1]);
  if (!all.length) return null;
  const freq = new Map();
  for (const c of all) freq.set(c, (freq.get(c) || 0) + 1);
  let best = null;
  let bestN = 0;
  for (const [c, n] of freq) {
    if (n > bestN) {
      best = c;
      bestN = n;
    }
  }
  return best;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

module.exports = { TempMail, extractCode, htmlToText, decodeQP };
