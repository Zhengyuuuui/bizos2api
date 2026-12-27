'use strict';
/**
 * bizos2api 冒烟测试。
 * 用法： node test/smoke.js [baseUrl]
 * 默认 http://127.0.0.1:8787
 */

const BASE = process.argv[2] || process.env.BIZOS2API_BASE || 'http://127.0.0.1:8787';
const KEY = process.env.BIZOS2API_KEY || '';

function authHeaders(extra = {}) {
  return { 'content-type': 'application/json', ...(KEY ? { authorization: 'Bearer ' + KEY } : {}), ...extra };
}

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

async function main() {
  // 1. healthz
  try {
    const r = await fetch(BASE + '/healthz');
    const j = await r.json();
    check('healthz', r.ok && j.ok === true, JSON.stringify(j));
  } catch (e) {
    check('healthz', false, e.message);
    return;
  }

  // 2. models
  let modelId = null;
  try {
    const r = await fetch(BASE + '/v1/models', { headers: authHeaders() });
    const j = await r.json();
    modelId = j.data?.[0]?.id || null;
    check('GET /v1/models', r.ok && Array.isArray(j.data) && j.data.length > 0, `${j.data?.length} 个模型`);
  } catch (e) {
    check('GET /v1/models', false, e.message);
  }

  if (!modelId) return;

  // 3. chat completion
  try {
    const r = await fetch(BASE + '/v1/chat/completions', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        model: modelId,
        messages: [{ role: 'user', content: 'reply with exactly: SMOKE1' }],
      }),
    });
    const j = await r.json();
    const text = j.choices?.[0]?.message?.content || '';
    check('POST /v1/chat/completions', r.ok && text.length > 0, JSON.stringify(text).slice(0, 60));
  } catch (e) {
    check('POST /v1/chat/completions', false, e.message);
  }

  // 4. chat completion stream
  try {
    const r = await fetch(BASE + '/v1/chat/completions', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        model: modelId,
        stream: true,
        messages: [{ role: 'user', content: 'say OK' }],
      }),
    });
    const text = await r.text();
    check(
      'POST /v1/chat/completions (stream)',
      r.ok && text.includes('data:') && text.includes('[DONE]'),
      `${text.length} 字节`
    );
  } catch (e) {
    check('POST /v1/chat/completions (stream)', false, e.message);
  }

  // 5. anthropic messages
  try {
    const r = await fetch(BASE + '/v1/messages', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        model: modelId,
        messages: [{ role: 'user', content: 'reply with exactly: SMOKE2' }],
      }),
    });
    const j = await r.json();
    const text = j.content?.[0]?.text || '';
    check('POST /v1/messages', r.ok && text.length > 0, JSON.stringify(text).slice(0, 60));
  } catch (e) {
    check('POST /v1/messages', false, e.message);
  }

  // 6. stats
  try {
    const r = await fetch(BASE + '/admin/stats');
    const j = await r.json();
    check('GET /admin/stats', r.ok && typeof j.requests === 'number', `requests=${j.requests} ok=${j.completed}`);
  } catch (e) {
    check('GET /admin/stats', false, e.message);
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
