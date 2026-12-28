'use strict';
/**
 * bizos2api — BizOS 账号注册客户端。
 *
 * 逆向来源：packages/gateway/index.cjs
 *   sendRegistrationCode → POST /api/account/register/send-code
 *   registerAccount       → POST /api/account/register/verify-code
 *                           POST /api/account/register/cowork
 *
 * 注册三步：
 *   1. send-code    {email, product?, lang?}      → 发邮箱验证码
 *   2. verify-code  {email, code, lang?}          → 校验验证码（一次性，10 分钟有效）
 *   3. cowork       {email, password, full_name, workspace_name, phone,
 *                    agree_terms, invite_code?, referral_code?, lang?} → 建号
 *
 * 必填字段（服务端 422 实测确认）：email / password / full_name / workspace_name / phone
 * 密码规则：8-128 位，且必须同时含大写、小写、数字、特殊符号
 *
 * 请求头（桌面端固定）：
 *   X-BizOS-Lang: zh | en
 *   X-BizOS-Model-Catalog: mimo-v26-v1
 *   X-BizOS-Go-Models: mimo-hy4-v1
 *   X-BizOS-Catalog-Fields: gpt62-v1
 *
 * 账号创建后用 /api/account/login 换 access_token（JWT）。
 */

const DEFAULT_ORIGIN = 'https://bizos-ai.com';

const BASE_HEADERS = {
  accept: 'application/json',
  'X-BizOS-Model-Catalog': 'mimo-v26-v1',
  'X-BizOS-Go-Models': 'mimo-hy4-v1',
  'X-BizOS-Catalog-Fields': 'gpt62-v1',
};

/** 密码规则（与服务端正则一致）。 */
const PASSWORD_RE =
  /^(?=[\s\S]{8,128}$)(?=[\s\S]*[A-Z])(?=[\s\S]*[a-z])(?=[\s\S]*[0-9])(?=[\s\S]*[^A-Za-z0-9\s])/;

class BizOSRegister {
  /**
   * @param {{origin?: string, lang?: 'zh'|'en', product?: string,
   *          fetchImpl?: typeof fetch, timeoutMs?: number}} opts
   */
  constructor(opts = {}) {
    this.origin = (opts.origin || DEFAULT_ORIGIN).replace(/\/+$/, '');
    this.lang = opts.lang || 'zh';
    this.product = opts.product || 'work';
    this.fetchImpl = opts.fetchImpl || fetch;
    this.timeoutMs = opts.timeoutMs || 30000;
  }

  headers(extra = {}) {
    return {
      ...BASE_HEADERS,
      'content-type': 'application/json',
      'X-BizOS-Lang': this.lang,
      origin: this.origin,
      referer: this.origin + '/',
      ...extra,
    };
  }

  /** 底层 POST。返回 {status, json}，不抛 HTTP 错误。 */
  async post(path, body, extraHeaders = {}) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(this.origin + path, {
        method: 'POST',
        headers: this.headers(extraHeaders),
        body: JSON.stringify(body),
        redirect: 'error',
        credentials: 'omit',
        signal: ac.signal,
      });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        /* 非 JSON */
      }
      return { status: res.status, json, text };
    } finally {
      clearTimeout(timer);
    }
  }

  /** 裸 GET（带 Bearer token）。返回 {status, json}。 */
  async get(path, token) {
    const headers = this.headers();
    if (token) headers.authorization = 'Bearer ' + token;
    const res = await this.fetchImpl(this.origin + path, {
      method: 'GET',
      headers,
      redirect: 'error',
      credentials: 'omit',
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* 非 JSON */
    }
    if (!res.ok) {
      throw Object.assign(new Error(detailOf({ status: res.status, json, text })), {
        code: 'REQUEST_FAILED',
        status: res.status,
      });
    }
    return json;
  }

  /** 第 1 步：发送邮箱验证码。 */
  async sendCode(email) {
    const addr = String(email || '').trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(addr)) {
      throw Object.assign(new Error('请输入有效邮箱'), { code: 'INVALID_INPUT' });
    }
    const body = { email: addr, lang: this.lang };
    if (this.product === 'work' || this.product === 'code') body.product = this.product;
    const r = await this.post('/api/account/register/send-code', body);
    if (r.status !== 200) {
      throw Object.assign(new Error(detailOf(r)), { code: 'SEND_CODE_FAILED', status: r.status });
    }
    return r.json;
  }

  /**
   * 第 2+3 步：校验验证码并建号。
   * @param {{email:string, code:string, password:string, full_name?:string,
   *          workspace_name?:string, phone?:string, invite_code?:string}} args
   */
  async register(args) {
    const email = String(args.email || '').trim().toLowerCase();
    const code = String(args.code || '').trim();
    const password = String(args.password || '');
    if (!email || !code) {
      throw Object.assign(new Error('缺少邮箱或验证码'), { code: 'INVALID_INPUT' });
    }
    if (!PASSWORD_RE.test(password)) {
      throw Object.assign(
        new Error('密码至少 8 位，须包含大写字母、小写字母、数字和特殊符号。'),
        { code: 'INVALID_INPUT' }
      );
    }
    const fullName = String(args.full_name || args.name || '').trim();
    const workspaceName = String(args.workspace_name || args.name || '').trim();
    const phone = String(args.phone || '').trim();
    const inviteCode = String(args.invite_code || '').trim();
    const referralCode = String(args.referral_code || '').trim().toUpperCase();

    const base = { email, lang: this.lang };
    if (this.product === 'work' || this.product === 'code') base.product = this.product;

    // 2. 校验验证码
    const vr = await this.post('/api/account/register/verify-code', { ...base, code });
    if (vr.status !== 200) {
      throw Object.assign(new Error(detailOf(vr)), { code: 'VERIFY_CODE_FAILED', status: vr.status });
    }

    // 3. 建号
    const body = {
      ...base,
      password,
      full_name: fullName,
      workspace_name: workspaceName,
      phone,
      agree_terms: true,
    };
    if (inviteCode) body.invite_code = inviteCode;
    if (referralCode) body.referral_code = referralCode;

    const cr = await this.post('/api/account/register/cowork', body);
    if (cr.status !== 200) {
      throw Object.assign(new Error(detailOf(cr)), { code: 'REGISTER_FAILED', status: cr.status });
    }
    return cr.json;
  }

  /** 用邮箱密码登录，换 access_token。 */
  async login(email, password) {
    const addr = String(email || '').trim().toLowerCase();
    const r = await this.post('/api/account/login', {
      identifier: addr,
      email: addr,
      password,
      lang: this.lang,
    });
    if (r.status !== 200) {
      throw Object.assign(new Error(detailOf(r)), { code: 'LOGIN_FAILED', status: r.status });
    }
    if (!r.json || typeof r.json.access_token !== 'string') {
      throw Object.assign(new Error('登录响应格式无效'), { code: 'INVALID_TOKEN' });
    }
    return r.json.access_token;
  }

  /** 建号后直接登录，返回 {email, password, access_token, account}。 */
  async registerAndLogin(args) {
    await this.register(args);
    const accessToken = await this.login(args.email, args.password);
    return { email: args.email, password: args.password, access_token: accessToken };
  }
}

/** 从错误响应里取出可读信息。 */
function detailOf(r) {
  if (!r) return '未知错误';
  if (r.json && typeof r.json.detail === 'string') return r.json.detail;
  if (r.json && Array.isArray(r.json.detail)) {
    return r.json.detail.map((d) => `${(d.loc || []).join('.')}: ${d.msg}`).join('; ');
  }
  if (r.json && r.json.message) return r.json.message;
  return (r.text || '').slice(0, 300) || `HTTP ${r.status}`;
}

module.exports = { BizOSRegister, PASSWORD_RE, BASE_HEADERS, DEFAULT_ORIGIN };
