'use strict';
/**
 * bizos2api — BizOS 工具名处理。
 *
 * 逆向 + 实测结论（详见 garage sessions/2026-12-27-bizos/RECON.md §5.4）：
 *
 * 服务端只校验一个正则（源码 packages/gateway/index.cjs）：
 *   Mt = /^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/
 * 实测确认：
 *   - 满足 Mt 的名字（`get_weather`、`a-b`、`get.weather`、`UPPER`）→ **原样通过并被模型选中**
 *   - 含空格 / `$` / `/` / `+` / `@` / 以数字或 `-` 开头 → 上游 400
 *     "tool names must be valid and unique."
 *   - 以 `bizos_wire_` 开头的名字 → 上游会**改写**（`tool_<safe>_<hash>`），哈希规则未知
 *   - 上游还会注入自己的内置工具（`bizos_find_tools` 等），客户端没声明过
 *
 * 所以网关的策略是：
 *   1. 满足 Mt → **原样发送**（不做任何改写）
 *   2. 不满足 Mt → 自己 sanitize 成一个满足 Mt、且**不以 `bizos_wire_` 开头**的名字，
 *      上游会原样返回，本地靠映射表还原。
 *      （早期版本用 `bizos_wire_<safe>_<sha256>` 兜底，结果被上游改写、
 *        且哈希规则反推不出来 —— 已废弃。）
 *   3. 上游返回 `bizos_*` 内置工具名 → 不还原，原样透传
 */

const crypto = require('node:crypto');

/** 服务端校验的工具名规则（源码 packages/gateway/index.cjs::Mt）。 */
const BUSINESS_RE = /^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$/;

/**
 * 客户端侧的 wire 规则（源码 packages/gateway/tool-name.cjs）。
 * 仅作参考：上游并不强制它，所以网关不主动套用。
 */
const WIRE_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

/** 旧版 wire 名形状：bizos_wire_<safe>_<16 hex>（上游会改写它，只用于识别）。 */
const WIRE_SHAPE_RE = /^bizos_wire_([A-Za-z0-9_]*)_([0-9a-f]{16})$/;

/** 上游内置工具名（服务端注入，客户端没声明过）。 */
const BUILTIN_TOOL_RE = /^bizos_[a-z][a-z0-9_]*$/;
const WIRE_HASH_SUFFIX_RE = /_[0-9a-f]{16}$/;

const MAX_NAME_LEN = 128; // Mt 的 {0,127}

/** 只保留字母数字下划线（旧 wire 规则用的 sanitize）。 */
const sanitize = (name) => String(name).replace(/[^A-Za-z0-9_]/g, '_');

/** 旧版 wire 截断规则（超过 36 字符时切到 36，并在最后一个 '_'（≥20）处断开）。 */
function truncate(name) {
  const s = sanitize(name);
  if (s.length <= 36) return s;
  const head = s.slice(0, 36);
  const last = head.lastIndexOf('_');
  return last >= 20 ? head.slice(0, last) : head;
}

/**
 * 把任意名字变成**满足 Mt** 的安全名。
 *
 * 规则：
 *   - 非法字符（空格 / $ / / / + / @ / 非 ASCII …）→ `_`
 *   - 首字符不是字母或下划线 → 前缀 `_`
 *   - 长度 > 128 → 截断到 128
 *   - 以 `bizos_wire_` 开头 → 改名（上游会改写 `bizos_wire_*`，改名才能原样返回）
 */
function safeName(name) {
  let s = String(name).replace(/[^A-Za-z0-9_.:-]/g, '_');
  if (!s) s = '_';
  if (!/^[A-Za-z_]/.test(s)) s = '_' + s;
  if (s.length > MAX_NAME_LEN) s = s.slice(0, MAX_NAME_LEN);
  if (s.startsWith('bizos_wire_')) s = 'bizos_wir_' + s.slice('bizos_wire_'.length);
  return s;
}

function isBuiltinToolName(name) {
  if (typeof name !== 'string') return false;
  if (!BUILTIN_TOOL_RE.test(name)) return false;
  if (name.startsWith('bizos_wire_')) return false;
  if (WIRE_HASH_SUFFIX_RE.test(name)) return false;
  return true;
}

/**
 * 计算「发给上游的名字」。
 *
 * 满足 Mt → 原样（上游实测原样接受并被模型选中）。
 * 但 `bizos_wire_` 前缀的名字会被上游改写，所以要改名。
 * 其余 → safeName() 兜底（上游原样返回，本地靠映射表还原）。
 */
function wireName(name) {
  const s = String(name);
  if (s.startsWith('bizos_wire_')) return safeName(s);
  if (BUSINESS_RE.test(s)) return s;
  return safeName(s);
}

/**
 * 把上游返回的工具名还原成客户端声明的名字。
 * @param {string} incoming 上游返回的名字
 * @param {string[]} knownNames 本次请求声明的所有原始工具名
 * @returns {string} 还原后的名字；无法还原时原样返回
 */
function canonicalName(incoming, knownNames) {
  const names = Array.isArray(knownNames) ? knownNames : [];
  if (typeof incoming !== 'string') return incoming;

  // ① 直接命中
  if (names.includes(incoming)) return incoming;

  // ② 上游注入了自己的内置工具 → 原样透传，不还原
  if (isBuiltinToolName(incoming)) return incoming;

  // ③ sanitize 后比对（网关的兜底名就是 safeName，形状会变）
  const safe = safeName(incoming);
  const bySafe = names.filter((n) => safeName(n) === safe);
  if (bySafe.length === 1) return bySafe[0];

  // ④ 上游返回旧版 bizos_wire_* 形态 → 按名称段前缀匹配
  if (incoming.startsWith('bizos_wire_')) {
    const m = WIRE_SHAPE_RE.exec(incoming);
    if (m) {
      const [, safePart] = m;
      const byPrefix = names.filter((n) => {
        const s = sanitize(n);
        return s !== safePart && (safePart.startsWith(s) || s.startsWith(safePart));
      });
      if (byPrefix.length === 1) return byPrefix[0];
    }
    return incoming;
  }

  // ⑤ 名称段前缀匹配（上游可能截断）
  const byPrefix = names.filter((n) => {
    const s = safeName(n);
    return s !== incoming && s !== safe && (incoming.startsWith(s) || s.startsWith(incoming));
  });
  if (byPrefix.length === 1) return byPrefix[0];

  return incoming;
}

/**
 * 建立「原始名 ↔ 发给上游的名字」双向映射表。
 *
 * 会处理 sanitize 后的重名（加 _2 / _3 后缀）。
 * @param {Array<{name:string}>} tools
 */
function buildNameMap(tools) {
  const names = (tools || []).map((t) => t.name).filter((n) => typeof n === 'string');
  const forward = new Map(); // 原始名 → 上线名
  const reverse = new Map(); // 上线名 → 原始名
  const used = new Set();

  for (const n of names) {
    if (forward.has(n)) continue;
    let wire = wireName(n);
    let i = 2;
    while (used.has(wire)) {
      const suffix = '_' + i++;
      wire = wireName(n).slice(0, MAX_NAME_LEN - suffix.length) + suffix;
    }
    used.add(wire);
    forward.set(n, wire);
    reverse.set(wire, n);
  }

  return {
    names,
    toWire(name) {
      return forward.get(name) || wireName(name);
    },
    toCanonical(name) {
      if (reverse.has(name)) return reverse.get(name);
      return canonicalName(name, names);
    },
  };
}

module.exports = {
  wireName,
  canonicalName,
  buildNameMap,
  sanitize,
  truncate,
  safeName,
  isBuiltinToolName,
  BUSINESS_RE,
  WIRE_RE,
  WIRE_SHAPE_RE,
  BUILTIN_TOOL_RE,
  sha256hex: (s) => crypto.createHash('sha256').update(String(s)).digest('hex'),
};
