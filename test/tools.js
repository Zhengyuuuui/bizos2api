'use strict';
/**
 * bizos2api 工具调用（function calling）端到端测试。
 *
 * 用法： node test/tools.js [baseUrl]
 *
 * 验证：
 *   1. OpenAI /v1/chat/completions 带 tools → 返回 tool_calls
 *   2. Anthropic /v1/messages 带 tools      → 返回 tool_use
 *   3. OpenAI 回填 {role:"tool"} → 正常文本回复
 *   4. Anthropic 回填 {type:"tool_result"} → 正常文本回复
 */

const BASE = process.argv[2] || process.env.BIZOS2API_BASE || 'http://127.0.0.1:8787';
const KEY = process.env.BIZOS2API_KEY || '';
const MODEL = process.env.BIZOS2API_MODEL || 'mimo-v2.6-flash';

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
    /* 保留原文 */
  }
  return { status: r.status, json, text };
}

const OPENAI_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'get_weather',
      description: 'Get the current weather for a city',
      parameters: {
        type: 'object',
        properties: { city: { type: 'string' } },
        required: ['city'],
      },
    },
  },
];

const ANTHROPIC_TOOLS = [
  {
    name: 'get_weather',
    description: 'Get the current weather for a city',
    input_schema: {
      type: 'object',
      properties: { city: { type: 'string' } },
      required: ['city'],
    },
  },
];

async function main() {
  const prompt = 'What is the weather in Shanghai? Use the tool.';

  // ---- 1. OpenAI tool_calls ----
  let openaiCall = null;
  try {
    const r = await post('/v1/chat/completions', {
      model: MODEL,
      messages: [{ role: 'user', content: prompt }],
      tools: OPENAI_TOOLS,
    });
    const calls = r.json?.choices?.[0]?.message?.tool_calls || [];
    openaiCall = calls[0] || null;
    check(
      'OpenAI 返回 tool_calls',
      r.status === 200 && calls.length === 1 && openaiCall?.function?.name === 'get_weather',
      calls.length ? `${calls[0].id} ${calls[0].function.name}(${calls[0].function.arguments})` : r.text.slice(0, 120)
    );
    check(
      'OpenAI finish_reason=tool_calls',
      r.json?.choices?.[0]?.finish_reason === 'tool_calls',
      String(r.json?.choices?.[0]?.finish_reason)
    );
  } catch (e) {
    check('OpenAI 返回 tool_calls', false, e.message);
  }

  // ---- 2. Anthropic tool_use ----
  let anthropicCall = null;
  try {
    const r = await post('/v1/messages', {
      model: MODEL,
      messages: [{ role: 'user', content: prompt }],
      tools: ANTHROPIC_TOOLS,
    });
    const use = (r.json?.content || []).find((c) => c.type === 'tool_use');
    anthropicCall = use || null;
    check(
      'Anthropic 返回 tool_use',
      r.status === 200 && Boolean(use) && use?.name === 'get_weather',
      use ? `${use.id} ${use.name}(${JSON.stringify(use.input)})` : r.text.slice(0, 120)
    );
    check('Anthropic stop_reason=tool_use', r.json?.stop_reason === 'tool_use', String(r.json?.stop_reason));
  } catch (e) {
    check('Anthropic 返回 tool_use', false, e.message);
  }

  // ---- 3. OpenAI 回填 tool 结果 ----
  if (openaiCall) {
    try {
      const r = await post('/v1/chat/completions', {
        model: MODEL,
        messages: [
          { role: 'user', content: prompt },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: openaiCall.id,
                type: 'function',
                function: openaiCall.function,
              },
            ],
          },
          { role: 'tool', tool_call_id: openaiCall.id, content: 'Shanghai: 28C, sunny' },
        ],
        tools: OPENAI_TOOLS,
      });
      const text = r.json?.choices?.[0]?.message?.content || '';
      check('OpenAI tool 结果回填后有文本回复', r.status === 200 && text.length > 0, JSON.stringify(text).slice(0, 80));
    } catch (e) {
      check('OpenAI tool 结果回填后有文本回复', false, e.message);
    }
  }

  // ---- 4. Anthropic 回填 tool_result ----
  if (anthropicCall) {
    try {
      const r = await post('/v1/messages', {
        model: MODEL,
        messages: [
          { role: 'user', content: prompt },
          { role: 'assistant', content: [{ type: 'tool_use', id: anthropicCall.id, name: anthropicCall.name, input: anthropicCall.input }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: anthropicCall.id, content: 'Shanghai: 28C, sunny' }] },
        ],
        tools: ANTHROPIC_TOOLS,
      });
      const text = (r.json?.content || []).find((c) => c.type === 'text')?.text || '';
      check('Anthropic tool_result 回填后有文本回复', r.status === 200 && text.length > 0, JSON.stringify(text).slice(0, 80));
    } catch (e) {
      check('Anthropic tool_result 回填后有文本回复', false, e.message);
    }
  }

  // ---- 5. 带特殊字符的工具名（点号）应原样透传 ----
  // 上游实测不强制 wire 字符集，`get.weather` 原样返回并被模型选中。
  try {
    const dotted = [
      {
        type: 'function',
        function: {
          name: 'get.weather',
          description: 'Get the current weather for a city',
          parameters: {
            type: 'object',
            properties: { city: { type: 'string' } },
            required: ['city'],
          },
        },
      },
    ];
    const r = await post('/v1/chat/completions', {
      model: MODEL,
      messages: [{ role: 'user', content: prompt }],
      tools: dotted,
    });
    const calls = r.json?.choices?.[0]?.message?.tool_calls || [];
    const name = calls[0]?.function?.name;
    check(
      '点号工具名原样透传',
      r.status === 200 && calls.length >= 1 && name === 'get.weather',
      calls.length ? `${calls[0].id} ${name}` : r.text.slice(0, 120)
    );
  } catch (e) {
    check('点号工具名原样透传', false, e.message);
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
