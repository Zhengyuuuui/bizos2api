'use strict';
/** 随机值生成（BizOS 注册字段）。 */

const crypto = require('node:crypto');

const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER = 'abcdefghijkmnpqrstuvwxyz';
const DIGIT = '23456789';
const SYMBOL = '!@#$%^&*?-_';
const ALL = UPPER + LOWER + DIGIT + SYMBOL;

function pick(arr) {
  return arr[crypto.randomInt(arr.length)];
}

/** 满足 BizOS 密码规则的随机密码（8-128 位，含大小写+数字+特殊符号）。 */
function randomPassword() {
  const chars = [pick(UPPER), pick(LOWER), pick(DIGIT), pick(SYMBOL)];
  while (chars.length < 14) chars.push(pick(ALL));
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

/** 随机手机号（格式合法即可，服务端不发短信）。 */
function randomPhone() {
  return pick(['13', '15', '17', '18', '19']) + Array.from({ length: 9 }, () => crypto.randomInt(10)).join('');
}

/** 随机姓名。 */
function randomName() {
  return pick(['测试', '用户', 'Tester']) + crypto.randomInt(100, 999);
}

/** 邮箱本地部分。 */
function randomLocal(prefix = 'bz') {
  return prefix + crypto.randomBytes(5).toString('hex');
}

module.exports = { randomPassword, randomPhone, randomName, randomLocal, pick };
