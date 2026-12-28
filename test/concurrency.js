'use strict';
/**
 * bizos2api 并发测试：验证多账号池能否真正并行。
 * 用法： node test/concurrency.js [baseUrl] [并发数]
 */
const BASE = process.argv[2] || 'http://127.0.0.1:8787';
const KEY = process.env.BIZOS2API_KEY || '';
const N = Number(process.argv[3] || 8);

function headers() {
  return { 'content-type': 'application/json', ...(KEY ? { authorization: 'Bearer ' + KEY } : {}) };
}

(async () => {
  const mr = await fetch(BASE + '/v1/models', { headers: headers() });
  const models = (await mr.json()).data || [];
  const model = models[0]?.id;
  if (!model) {
    console.error('没有可用模型');
    process.exit(1);
  }
  console.log(`模型: ${model}，并发 ${N}`);

  const t0 = Date.now();
  const results = await Promise.all(
    Array.from({ length: N }, (_, i) =>
      fetch(BASE + '/v1/chat/completions', {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: `reply with exactly: C${i}` }],
        }),
      })
        .then(async (r) => {
          const j = await r.json();
          return {
            i,
            status: r.status,
            text: j.choices?.[0]?.message?.content || '',
            err: j.error?.message || null,
          };
        })
        .catch((e) => ({ i, status: 0, text: '', err: e.message }))
    )
  );
  const dt = (Date.now() - t0) / 1000;
  const ok = results.filter((r) => r.status === 200 && r.text);
  console.log(`\n用时 ${dt.toFixed(1)}s，成功 ${ok.length}/${N}`);
  for (const r of results) {
    console.log(`  [${r.i}] ${r.status} ${r.status === 200 ? JSON.stringify(r.text.slice(0, 40)) : r.err}`);
  }

  const sr = await fetch(BASE + '/admin/stats');
  const s = await sr.json();
  console.log('\n按账号分布:', JSON.stringify(s.byAccount || {}));
  console.log('排队:', s.queuedRequests || 0, '失败:', s.failed);
  process.exit(ok.length === N ? 0 : 1);
})();
