'use strict';
/**
 * bizos2api 工具名处理单元测试（不需要网络）。
 * 用法： node test/tool-name.js
 */
const {
  wireName,
  canonicalName,
  buildNameMap,
  safeName,
  isBuiltinToolName,
  BUSINESS_RE,
} = require('../src/bizos-tool-name');

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

function main() {
  // ---- 满足服务端正则的名字 → 原样发送（上游实测原样接受） ----
  for (const n of ['get_weather', 'get.weather', 'a-b', 'a_b', 'a:b', 'UPPER', 'Get_Weather2', '_x']) {
    check(`wireName(${n}) 原样`, wireName(n) === n, wireName(n));
  }

  // ---- 不满足的 → 兜底名必须仍满足服务端正则，且不能以 bizos_wire_ 开头 ----
  const illegal = ['has space', '1abc', '-lead', 'probe$ok', 'probe/ok', 'probe+ok', 'probe@ok', '名字', 'x'.repeat(200)];
  for (const n of illegal) {
    const w = wireName(n);
    check(
      `wireName(${JSON.stringify(n).slice(0, 16)}) 合法兜底`,
      BUSINESS_RE.test(w) && !w.startsWith('bizos_wire_'),
      w
    );
  }

  // 兜底名不能为空，也不能超 128
  check('兜底名非空', wireName('名字').length > 0, wireName('名字'));
  check('兜底名长度 ≤ 128', wireName('x'.repeat(300)).length <= 128, String(wireName('x'.repeat(300)).length));

  // 已是 bizos_wire_ 形态的名字要避开（上游会改写它）
  const ww = wireName('bizos_wire_zzz');
  check('兜底避开 bizos_wire_ 前缀', !ww.startsWith('bizos_wire_'), ww);

  // ---- canonicalName：直接命中 ----
  const names = ['get_weather', 'get.weather', 'has space'];
  check('canonical 直接命中', canonicalName('get_weather', names) === 'get_weather');

  // ---- canonicalName：内置工具原样透传 ----
  check('canonical 内置工具原样透传', canonicalName('bizos_find_tools', names) === 'bizos_find_tools');
  check(
    'canonical 内置工具不被误还原',
    canonicalName('bizos_find_tools', ['bizos_find_tools_x']) === 'bizos_find_tools'
  );
  check('isBuiltinToolName 识别内置', isBuiltinToolName('bizos_find_tools'));
  check('isBuiltinToolName 排除 wire', !isBuiltinToolName('bizos_wire_a_1111111111111111'));

  // ---- canonicalName：兜底名还原 ----
  const nm = buildNameMap([{ name: 'has space' }]);
  const w3 = nm.toWire('has space');
  check('兜底名可还原', nm.toCanonical(w3) === 'has space', `${w3} → ${nm.toCanonical(w3)}`);

  // ---- canonicalName：无法还原时原样返回 ----
  check('canonical 未知名原样', canonicalName('mystery_tool', names) === 'mystery_tool');

  // ---- buildNameMap 往返 ----
  const nm2 = buildNameMap([{ name: 'get.weather' }, { name: 'a_b' }]);
  check(
    'nameMap 往返一致',
    nm2.toCanonical(nm2.toWire('get.weather')) === 'get.weather',
    `${nm2.toWire('get.weather')} → ${nm2.toCanonical(nm2.toWire('get.weather'))}`
  );

  // ---- sanitize 后的重名要能区分 ----
  const nm3 = buildNameMap([{ name: 'a b' }, { name: 'a.b' }]);
  check(
    '重名不冲突',
    nm3.toWire('a b') !== nm3.toWire('a.b'),
    `${nm3.toWire('a b')} vs ${nm3.toWire('a.b')}`
  );
  check('重名都能还原', nm3.toCanonical(nm3.toWire('a b')) === 'a b' && nm3.toCanonical(nm3.toWire('a.b')) === 'a.b');

  // ---- BUSINESS_RE 行为符合源码 ----
  check('BUSINESS_RE 接受点号', BUSINESS_RE.test('get.weather'));
  check('BUSINESS_RE 接受连字符', BUSINESS_RE.test('a-b'));
  check('BUSINESS_RE 拒绝空格', !BUSINESS_RE.test('has space'));
  check('BUSINESS_RE 拒绝数字开头', !BUSINESS_RE.test('1abc'));
  check('BUSINESS_RE 拒绝 $', !BUSINESS_RE.test('probe$ok'));

  // ---- safeName 的直接性质 ----
  check('safeName 非 ASCII → _', safeName('名字') === '__', safeName('名字'));
  check('safeName 数字开头 → 前缀 _', safeName('1abc') === '_1abc', safeName('1abc'));

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) process.exit(1);
}

main();
