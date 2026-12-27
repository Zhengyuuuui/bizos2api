'use strict';
/**
 * bizos2api — BizOS 工具名规范化（逆向自 packages/gateway/tool-name.cjs，Confirmed）。
 *
 * 上游对工具名有严格限制：
 *   - 业务侧必须匹配 Mt = /^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/
 *   - 上线时（wire）工具名还要满足 /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/ 且不能以 bizos_wire_ 开头，
 *     不满足就改写成 `bizos_wire_<safe>_<sha256(name)[0:16]>`
 *
 * 关键：**名字在往返中被改写了**，所以响应里的工具名必须映射回原始名，
 * 否则客户端拿到的 tool_calls[].function.name 与自己声明的名字对不上。
 *
 *   wireName(name)      → 上线名（发给上游的 tools[].name）
 *   canonicalName(wire)  → 原始名（把上游返回的名字还原成客户端声明的名字）
 */

const crypto = require('node:crypto');

/** 上游 wire 名的形状：bizos_wire_<safe>_<16 hex> */
const WIRE_RE = /^bizos_wire_([A-Za-z0-9_]*)_([0-9a-f]{16})$/;

/** 只保留字母数字下划线 */
const sanitize = (name) => String(name).replace(/[^A-Za-z0-9_]/g, '_');

/** 截断到 36 字符（0x24），并在最后一个 '_' 处切（若该位置 ≥ 20） */
function truncate(name) {
  const s = sanitize(name);
  if (s.length <= 36) return s;
  const head = s.slice(0, 36);
  const last = head.lastIndexOf('_');
  return last >= 20 ? head.slice(0, last) : head;
}

/** 计算上线名。 */
function wireName(name) {
  const s = String(name);
  if (/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(s) && !s.startsWith('bizos_wire_')) return s;
  const digest = crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
  return 'bizos_wire_' + truncate(s) + '_' + digest;
}

/**
 * 把上游返回的工具名还原成客户端声明的名字。
 * @param {string} wireName 上游返回的名字
 * @param {string[]} knownNames 本次请求声明的所有原始工具名
 * @returns {string} 还原后的名字；无法还原时原样返回
 */
function canonicalName(incoming, knownNames) {
  const names = Array.isArray(knownNames) ? knownNames : [];
  if (typeof incoming !== 'string') return incoming;

  // 直接命中
  if (names.includes(incoming)) return incoming;

  // 上游返回的是 bizos_wire_* 形式 → 反查
  if (incoming.startsWith('bizos_wire_')) {
    const exact = names.filter((n) => wireName(n) === incoming);
    if (exact.length === 1) return exact[0];

    const m = WIRE_RE.exec(incoming);
    if (m) {
      const [, safePart, hash] = m;
      const byHash = names.filter((n) => {
        const w = wireName(n);
        return w !== n && w.endsWith('_' + hash);
      });
      if (byHash.length === 1) return byHash[0];

      // 名称部分匹配（截断可能与原文不同）
      const bySafe = names.filter((n) => {
        const s = sanitize(n);
        return s !== safePart && (safePart.startsWith(s) || s.startsWith(safePart));
      });
      if (bySafe.length === 1) return bySafe[0];
    }
    return incoming;
  }

  // 上游返回普通名字，但可能是被截断/改写过的 → 用 sanitize 比对
  const sanitized = sanitize(incoming);
  const hit = names.filter((n) => n !== incoming && sanitize(n) === sanitized);
  if (hit.length === 1) return hit[0];
  return incoming;
}

/**
 * 建立「原始名 ↔ 上线名」双向映射表。
 * @param {Array<{name:string}>} tools
 */
function buildNameMap(tools) {
  const names = (tools || []).map((t) => t.name).filter((n) => typeof n === 'string');
  const map = new Map();
  for (const n of names) {
    if (!map.has(n)) map.set(n, wireName(n));
  }
  return {
    names,
    toWire(name) {
      return map.get(name) || wireName(name);
    },
    toCanonical(name) {
      return canonicalName(name, names);
    },
  };
}

module.exports = { wireName, canonicalName, buildNameMap, sanitize, truncate };
