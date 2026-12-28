'use strict';
/**
 * bizos2api — 注册并登记设备，产出账号池文件。
 *
 * 用法：
 *   node tools/register/register-pool.js --count 5 --out accounts.json
 *
 * 每个账号的完整流程：
 *   1. 临时邮箱建地址
 *   2. POST /api/account/register/send-code     → 发验证码
 *   3. 轮询收件箱提取验证码
 *   4. POST /api/account/register/verify-code   → 校验验证码
 *   5. POST /api/account/register/cowork        → 建号
 *   6. POST /api/account/login                  → 换 access_token
 *   7. GET  /api/account/me                     → 取 accountId / workspaceId
 *   8. helper ensure                            → 建 Secure Enclave 设备密钥
 *   9. enrollment-authorization → challenge → sign → devices/register
 *                                               → 设备登记，拿到 deviceId
 *   10. 写进账号池文件
 *
 * 环境变量：
 *   YUNEX_API_BASE / YUNEX_PASSKEY / YUNEX_DOMAIN
 *   BIZOS_ORIGIN / BIZOS_LANG
 */

const fs = require('node:fs');
const path = require('node:path');
const { BizOSRegister } = require('../../src/bizos-register');
const { TempMail } = require('../../src/temp-mail');
const { BizOSDeviceEnroller } = require('../../src/bizos-device-enroll');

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
const OUT = arg('out', 'accounts.json');
const SKIP_ENROLL = process.argv.includes('--skip-enroll');

const { randomPassword, randomPhone, randomName, randomLocal } = require('./gen');

async function registerOne(mail, reg, enroller, index) {
  const tag = `[${index + 1}]`;
  const box = await mail.newAddress(randomLocal('bz'), MAIL_DOMAIN);
  console.log(`${tag} 邮箱: ${box.address}`);

  const password = randomPassword();
  const fullName = randomName();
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

  const token = await reg.login(box.address, password);
  console.log(`${tag} 登录成功`);

  const me = await reg.get('/api/account/me', token);
  const accountId = me.accountNo;
  const workspaceId = me.workspaceId;
  console.log(`${tag} account=${accountId.slice(0, 8)}… workspace=${workspaceId.slice(0, 8)}…`);

  if (SKIP_ENROLL) {
    return {
      email: box.address,
      password,
      phone,
      full_name: fullName,
      accountId,
      workspaceId,
      token,
      address_id: box.addressId,
      deviceId: null,
    };
  }

  const reg2 = await enroller.enroll({
    workspaceId,
    accountId,
    token,
    password,
    label: 'BizOS Mac',
  });
  console.log(`${tag} 设备登记成功 ${reg2.device_id}${reg2.reused ? ' (复用)' : ''}`);

  return {
    email: box.address,
    password,
    phone,
    full_name: fullName,
    accountId,
    workspaceId,
    deviceId: reg2.device_id,
    keySlot: 'primary',
    key_version: reg2.key_version || 1,
    public_key_sha256: reg2.public_key_sha256,
    token,
    address_id: box.addressId,
  };
}

async function main() {
  if (!MAIL_PASSKEY) {
    console.error('缺少 YUNEX_PASSKEY');
    process.exit(1);
  }
  const mail = new TempMail({ base: MAIL_BASE, adminPasskey: MAIL_PASSKEY, domain: MAIL_DOMAIN });
  const reg = new BizOSRegister({ origin: BIZOS_ORIGIN, lang: LANG });
  const enroller = new BizOSDeviceEnroller({ origin: BIZOS_ORIGIN });

  const results = [];
  for (let i = 0; i < COUNT; i++) {
    try {
      results.push(await registerOne(mail, reg, enroller, i));
    } catch (err) {
      console.error(`[${i + 1}] 失败: ${err.message}`);
      results.push({ error: err.message, code: err.code || null, status: err.status || null });
    }
  }

  const ok = results.filter((r) => !r.error);
  console.log(`\n完成 ${ok.length}/${COUNT}`);

  const file = path.resolve(OUT);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(ok, null, 2));
  fs.chmodSync(file, 0o600);
  console.log(`已写入 ${file}（权限 600）`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
