'use strict';
/**
 * bizos2api — BizOS 账号注册脚本。
 *
 * 用法：
 *   node tools/register/register-account.js --count 1
 *   node tools/register/register-account.js --count 5 --out accounts.json
 *
 * 环境变量：
 *   YUNEX_API_BASE   临时邮箱 API（默认 https://yunex-temp-email.zysgm123.workers.dev）
 *   YUNEX_PASSKEY    临时邮箱管理员 passkey
 *   YUNEX_DOMAIN     临时邮箱域名（默认 yunex.ccwu.cc）
 *   BIZOS_ORIGIN     BizOS 网关（默认 https://bizos-ai.com）
 *   BIZOS_LANG       语言（zh / en，默认 zh）
 *
 * 流程（每号）：
 *   1. 临时邮箱建地址
 *   2. POST /api/account/register/send-code   → 发验证码
 *   3. 轮询收件箱，提取 6 位验证码
 *   4. POST /api/account/register/verify-code → 校验验证码
 *   5. POST /api/account/register/cowork      → 建号
 *   6. POST /api/account/login                → 换 access_token
 *
 * 手机号与姓名按主人要求随便填（服务端只校验格式，不发短信）。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { BizOSRegister } = require('../../src/bizos-register');
const { TempMail } = require('../../src/temp-mail');

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  return fallback;
}

const MAIL_BASE = process.env.YUNEX_API_BASE || 'https://yunex-temp-email.zysgm123.workers.dev';
const MAIL_PASSKEY = process.env.YUNEX_PASSKEY || '';
const MAIL_DOMAIN = process.env.YUNEX_DOMAIN || 'yunex.ccwu.cc';
const BIZOS_ORIGIN = process.env.BIZOS_ORIGIN || 'https://bizos-ai.com';
const LANG = process.env.BIZOS_LANG || 'zh';
const COUNT = Number(arg('count', '1'));
const OUT = arg('out', null);

/** 生成满足 BizOS 密码规则的随机密码。 */
function randomPassword() {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnpqrstuvwxyz';
  const digit = '23456789';
  const symbol = '!@#$%^&*?-_';
  const all = upper + lower + digit + symbol;
  const pick = (set) => set[crypto.randomInt(set.length)];
  const chars = [pick(upper), pick(lower), pick(digit), pick(symbol)];
  while (chars.length < 14) chars.push(pick(all));
  // Fisher-Yates
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

/** 随机手机号（格式合法即可，不发短信）。 */
function randomPhone() {
  const head = pick(['13', '15', '17', '18', '19']);
  let rest = '';
  for (let i = 0; i < 9; i++) rest += crypto.randomInt(10);
  return head + rest;
}

function pick(arr) {
  return arr[crypto.randomInt(arr.length)];
}

async function registerOne(mail, reg, index) {
  const tag = `[${index + 1}]`;
  const local = 'bz' + crypto.randomBytes(5).toString('hex');
  const box = await mail.newAddress(local, MAIL_DOMAIN);
  console.log(`${tag} 邮箱: ${box.address}`);

  const password = randomPassword();
  const fullName = pick(['测试', '用户', 'Tester']) + crypto.randomInt(100, 999);
  const phone = randomPhone();

  await reg.sendCode(box.address);
  console.log(`${tag} 验证码已发送`);

  const { code } = await mail.waitForCode(box.address, box.jwt, {
    from: 'bizos',
    timeoutMs: 120000,
    pollMs: 3000,
  });
  console.log(`${tag} 收到验证码 ${code}`);

  await reg.register({
    email: box.address,
    code,
    password,
    full_name: fullName,
    workspace_name: fullName,
    phone,
  });
  console.log(`${tag} 建号成功`);

  const accessToken = await reg.login(box.address, password);
  console.log(`${tag} 登录成功`);

  return {
    email: box.address,
    password,
    phone,
    full_name: fullName,
    workspace_name: fullName,
    address_id: box.addressId,
    access_token: accessToken,
  };
}

async function main() {
  if (!MAIL_PASSKEY) {
    console.error('缺少 YUNEX_PASSKEY');
    process.exit(1);
  }
  const mail = new TempMail({ base: MAIL_BASE, adminPasskey: MAIL_PASSKEY, domain: MAIL_DOMAIN });
  const reg = new BizOSRegister({ origin: BIZOS_ORIGIN, lang: LANG });

  const results = [];
  for (let i = 0; i < COUNT; i++) {
    try {
      const acc = await registerOne(mail, reg, i);
      results.push(acc);
    } catch (err) {
      console.error(`[${i + 1}] 失败: ${err.message}`);
      results.push({ error: err.message, code: err.code || null });
    }
  }

  const ok = results.filter((r) => !r.error);
  console.log(`\n完成 ${ok.length}/${COUNT}`);

  if (OUT) {
    const file = path.resolve(OUT);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(results, null, 2));
    console.log(`已写入 ${file}`);
  } else {
    console.log(JSON.stringify(results.map((r) => ({ email: r.email, password: r.password, error: r.error })), null, 2));
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
