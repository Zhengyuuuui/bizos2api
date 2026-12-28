'use strict';
/**
 * bizos2api — 多账号池。
 *
 * 背景（Confirmed）：
 *   BizOS Trial 账户**同时对话上限 = 1**（服务端原文：
 *   「本账户在所有设备上同时进行的对话已达上限（1 个），正在排队」）。
 *   要并发就得多个账号。
 *
 * 池里每一项是一个已注册设备 + lease 的账号：
 *   { email, accountId, workspaceId, deviceId, keySlot, keyVersion,
 *     publicKeySha256, token }
 *
 * 池文件：accounts.json（数组），敏感字段不要提交到 git。
 *
 * 调度：round-robin + per-account 串行闸门。
 *   每个账号同时只跑一个上游请求；不同账号可以并行。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { CloudUpstream } = require('./bizos-upstream-cloud');

class AccountPool {
  /**
   * @param {{accounts: Array, origin?: string, helperPath?: string,
   *          fetchImpl?: typeof fetch, defaultFile?: string}} opts
   */
  constructor(opts = {}) {
    this.origin = opts.origin || 'https://bizos-ai.com';
    this.helperPath = opts.helperPath;
    this.fetchImpl = opts.fetchImpl;
    this.accounts = (opts.accounts || []).map((a) => this._makeSlot(a));
    this.cursor = 0;
    this.byEmail = new Map(this.accounts.map((s) => [s.email, s]));
  }

  _makeSlot(a) {
    return {
      email: a.email,
      accountId: a.accountId,
      workspaceId: a.workspaceId,
      deviceId: a.deviceId,
      keySlot: a.keySlot || 'primary',
      keyVersion: a.key_version || a.keyVersion || 1,
      publicKeySha256: a.public_key_sha256 || a.publicKeySha256 || null,
      token: a.token || a.access_token,
      password: a.password || null,
      upstream: null,
      lease: null,
      leaseExpiresAt: 0,
      busy: 0,
      queued: 0,
      requests: 0,
      errors: 0,
      lastError: null,
      lastUsedAt: null,
      // 每账号串行队列：上游对单账号同时对话上限 = 1
      _chain: Promise.resolve(),
    };
  }

  get size() {
    return this.accounts.length;
  }

  list() {
    return this.accounts.map((s) => ({
      email: s.email,
      accountId: s.accountId,
      workspaceId: s.workspaceId,
      deviceId: s.deviceId,
      requests: s.requests,
      errors: s.errors,
      busy: s.busy,
      queued: s.queued,
      leaseReady: Boolean(s.lease),
      lastUsedAt: s.lastUsedAt,
      lastError: s.lastError,
    }));
  }

  /** 取下一个账号（round-robin，优先空闲的）。 */
  pick() {
    if (!this.accounts.length) return null;
    const n = this.accounts.length;
    for (let i = 0; i < n; i++) {
      const slot = this.accounts[(this.cursor + i) % n];
      if (slot.busy === 0) {
        this.cursor = (this.cursor + i + 1) % n;
        return slot;
      }
    }
    // 全忙：选排队最少的那个（它会等自己的串行队列）
    let best = this.accounts[0];
    for (const s of this.accounts) {
      if (s.queued < best.queued) best = s;
    }
    this.cursor = (this.accounts.indexOf(best) + 1) % n;
    return best;
  }

  /** 拿到（或创建）账号的上游客户端，并确保 lease 有效。 */
  async upstreamFor(slot) {
    if (!slot.upstream) {
      slot.upstream = new CloudUpstream({
        origin: this.origin,
        workspaceId: slot.workspaceId,
        accountId: slot.accountId,
        deviceId: slot.deviceId,
        token: slot.token,
        helperPath: this.helperPath,
        fetchImpl: this.fetchImpl,
      });
    }
    if (!slot.lease || Date.parse(slot.lease.expires_at) - 60000 <= Date.now()) {
      slot.lease = await slot.upstream.ensureLease();
      slot.leaseExpiresAt = Date.parse(slot.lease.expires_at);
    }
    return slot.upstream;
  }

  /** 模型目录（取第一个能拿到 lease 的账号）。 */
  async models() {
    const errors = [];
    for (const slot of this.accounts) {
      try {
        const up = await this.upstreamFor(slot);
        return up.models();
      } catch (err) {
        errors.push({ email: slot.email, message: err.message });
        slot.errors += 1;
        slot.lastError = err.message;
      }
    }
    const e = new Error(
      '所有账号都无法获取 lease: ' + errors.map((x) => `${x.email}: ${x.message}`).join('; ')
    );
    e.code = 'POOL_NO_LEASE';
    e.details = errors;
    throw e;
  }

  /**
   * 在池中执行一次上游调用。
   *
   * 单个账号并发上限 = 1，所以每个账号前面挂一个串行队列；
   * 不同账号之间并行。
   */
  async run(call, onEvent) {
    const slot = this.pick();
    if (!slot) {
      throw Object.assign(new Error('账号池为空'), { code: 'POOL_EMPTY' });
    }
    slot.queued += 1;
    // 挂到该账号的串行链上，保证同账号永远只有一个上游请求在飞
    const task = slot._chain.then(
      () => this._runOnSlot(slot, call, onEvent),
      () => this._runOnSlot(slot, call, onEvent)
    );
    // 链本身不能被 reject 打断
    slot._chain = task.then(
      () => {},
      () => {}
    );
    return task;
  }

  async _runOnSlot(slot, call, onEvent) {
    slot.queued -= 1;
    slot.busy += 1;
    slot.requests += 1;
    slot.lastUsedAt = new Date().toISOString();
    try {
      const up = await this.upstreamFor(slot);
      const out = await up.complete({ ...call, onEvent });
      return { ...out, accountEmail: slot.email };
    } catch (err) {
      slot.errors += 1;
      slot.lastError = err.message;
      // lease 失效 / 鉴权失败 → 清掉缓存，下次重新握手
      if (err.status === 401 || err.code === 'DEVICE_LEASE_UNBOUND' || err.code === 'AUTH_INVALID') {
        slot.lease = null;
        slot.leaseExpiresAt = 0;
      }
      throw err;
    } finally {
      slot.busy -= 1;
    }
  }

  /** 池内全部账号的 usage / credits 汇总。 */
  stats() {
    return {
      size: this.size,
      accounts: this.list(),
    };
  }
}

/** 从文件加载账号池。 */
function loadPool(file, opts = {}) {
  const p = path.resolve(file);
  if (!fs.existsSync(p)) {
    throw Object.assign(new Error(`账号池文件不存在: ${p}`), { code: 'POOL_FILE_MISSING' });
  }
  const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
  const accounts = Array.isArray(raw) ? raw : raw.accounts;
  if (!Array.isArray(accounts)) {
    throw Object.assign(new Error('账号池文件格式应为数组或 {accounts:[…]}'), { code: 'POOL_FILE_INVALID' });
  }
  const usable = accounts.filter(
    (a) => a && a.email && (a.token || a.access_token) && a.workspaceId && a.accountId && a.deviceId
  );
  if (!usable.length) {
    throw Object.assign(new Error('账号池里没有可用账号（缺 token / workspaceId / accountId / deviceId）'), {
      code: 'POOL_FILE_INVALID',
    });
  }
  return new AccountPool({ ...opts, accounts: usable });
}

/** 生成一个账号池文件模板。 */
function poolTemplate() {
  return [
    {
      email: 'user@example.com',
      password: 'Passw0rd!example',
      accountId: '00000000-0000-0000-0000-000000000000',
      workspaceId: '00000000-0000-0000-0000-000000000000',
      deviceId: 'bzd_00000000000000000000000000000000',
      keySlot: 'primary',
      key_version: 1,
      public_key_sha256: '0000000000000000000000000000000000000000000000000000000000000000',
      token: '<paste-account-jwt-here>',
    },
  ];
}

module.exports = { AccountPool, loadPool, poolTemplate };
