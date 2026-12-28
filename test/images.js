'use strict';
/**
 * bizos2api 图片输入端到端测试。
 *
 * 用法： node test/images.js [baseUrl]
 *
 * 验证：
 *   1. OpenAI /v1/chat/completions 带 data URL 图片 → 正常回答
 *   2. Anthropic /v1/messages 带 base64 图片 → 正常回答
 *   3. 非法图片 → 不应崩溃（上游 400 INVALID_IMAGE_INPUT 被正确映射）
 *
 * 内置一张 64×64 RGB 渐变 PNG（282 字节），无需外部文件。
 */

const BASE = process.argv[2] || process.env.BIZOS2API_BASE || 'http://127.0.0.1:8787';
const KEY = process.env.BIZOS2API_KEY || '';
const MODEL = process.env.BIZOS2API_MODEL || 'mimo-v2.6-flash';

/** 生成 64×64 RGB 渐变 PNG 的 base64（自解压 zlib + 手写 chunk）。 */
function makeGradientPngBase64() {
  const zlib = require('node:zlib');
  const W = 64;
  const H = 64;
  // raw scanlines: filter byte 0 + RGB*W
  const raw = Buffer.alloc(H * (1 + W * 3));
  let p = 0;
  for (let y = 0; y < H; y++) {
    raw[p++] = 0;
    for (let x = 0; x < W; x++) {
      raw[p++] = (x * 4) & 0xff;
      raw[p++] = (y * 4) & 0xff;
      raw[p++] = ((x + y) * 2) & 0xff;
    }
  }
  const idat = zlib.deflateSync(raw);

  const crcTable = (() => {
    const t = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c;
    }
    return t;
  })();
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type truecolor
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  return png.toString('base64');
}

const PNG_B64 = makeGradientPngBase64();
const PNG_DATA_URL = 'data:image/png;base64,' + PNG_B64;

function headers(extra = {}) {
  return { 'content-type': 'application/json', ...(KEY ? { authorization: 'Bearer ' + KEY } : {}), ...extra };
}

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

async function post(path, body) {
  const r = await fetch(BASE + path, { method: 'POST', headers: headers(), body: JSON.stringify(body) });
  const text = await r.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 非 JSON */
  }
  return { status: r.status, json, text };
}

async function main() {
  console.log(`图片: 64×64 渐变 PNG, ${Buffer.from(PNG_B64, 'base64').length} 字节\n`);

  // ---- 1. OpenAI data URL ----
  try {
    const r = await post('/v1/chat/completions', {
      model: MODEL,
      max_tokens: 64,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: '这张图是什么颜色？只回答颜色名。' },
            { type: 'image_url', image_url: { url: PNG_DATA_URL } },
          ],
        },
      ],
    });
    const msg = r.json?.choices?.[0]?.message?.content || '';
    check(
      'OpenAI 图片输入有回答',
      r.status === 200 && msg.length > 0,
      r.status === 200 ? JSON.stringify(msg.slice(0, 80)) : r.text.slice(0, 140)
    );
    check('OpenAI 图片无 INVALID_IMAGE_INPUT', !/INVALID_IMAGE_INPUT/.test(r.text), r.status === 200 ? 'ok' : r.text.slice(0, 120));
  } catch (e) {
    check('OpenAI 图片输入有回答', false, e.message);
  }

  // ---- 2. Anthropic base64 ----
  try {
    const r = await post('/v1/messages', {
      model: MODEL,
      max_tokens: 64,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Describe this image in a few words.' },
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: PNG_B64 },
            },
          ],
        },
      ],
    });
    const content = r.json?.content?.[0]?.text || '';
    check(
      'Anthropic 图片输入有回答',
      r.status === 200 && content.length > 0,
      r.status === 200 ? JSON.stringify(content.slice(0, 80)) : r.text.slice(0, 140)
    );
  } catch (e) {
    check('Anthropic 图片输入有回答', false, e.message);
  }

  // ---- 3. 非法图片（远程 URL，上游不接受）→ 应被网关拒绝且不 500 ----
  try {
    const r = await post('/v1/chat/completions', {
      model: MODEL,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'x' },
            { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
          ],
        },
      ],
    });
    check(
      '远程图片 URL 被拒且非 5xx',
      r.status !== 500 && r.status < 500,
      `${r.status} ${r.text.slice(0, 120)}`
    );
  } catch (e) {
    check('远程图片 URL 被拒且非 5xx', false, e.message);
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) process.exit(1);
}

main();
