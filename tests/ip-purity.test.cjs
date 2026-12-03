'use strict';
// 纯净度：IPPure 的回答怎么读、怎么存，以及界面怎么显示。不联网：服务的回答由测试给出。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const {PROVIDER, normalize, purityOf} = require('../src/main/ip-purity.cjs');
const {DiagnosticHistory} = require('../src/main/diagnostic-history.cjs');
const {buildDiagnosticBundle} = require('../src/main/diagnostic-bundle.cjs');

const now = () => Date.parse('2026-12-02T09:00:00Z');
const answer = {ip: '203.0.113.7', asn: 64500, asOrganization: 'Example Net', country: 'Japan', countryCode: 'JP', fraudScore: 11, isResidential: true, isBroadcast: false, userAgent: 'Facet/0.0.0'};

test('IPPure 的回答只取出口 IP、系数、住宅和广播四项', () => {
  assert.deepEqual(normalize(answer, now), {ip: '203.0.113.7', score: 11, residential: true, broadcast: false, provider: 'IPPure', queriedAt: '2026-12-02T09:00:00.000Z'});
  // 系数取整；没有说明住宅或广播时记为未知，不猜。
  assert.deepEqual(normalize({ip: '2001:db8::1', fraudScore: 49.6}, now), {ip: '2001:db8::1', score: 50, residential: null, broadcast: null, provider: 'IPPure', queriedAt: '2026-12-02T09:00:00.000Z'});
  assert.equal(normalize({...answer, fraudScore: 0}, now).score, 0);
  assert.equal(normalize({...answer, isResidential: 'yes', isBroadcast: 1}, now).residential, null);
});

test('没有有效出口 IP 或系数的回答不算结果', () => {
  for (const bad of [null, [], 'text', {}, {fraudScore: 10}, {ip: 'not-an-ip', fraudScore: 10}, {ip: 12345, fraudScore: 10}])
    assert.throws(() => normalize(bad), error => error.safeDiagnostic === 'IPPure 未返回有效的出口 IP');
  for (const score of [undefined, null, '11', NaN, -1, 101, Infinity])
    assert.throws(() => normalize({ip: '203.0.113.7', fraudScore: score}), error => error.safeDiagnostic === 'IPPure 未返回纯净度评分');
});

test('验证免费节点时只问一次 IPPure；问不到就没有纯净度，不报错', async () => {
  const asked = [];
  const found = await purityOf(async (url, timeoutMs) => { asked.push([url, timeoutMs]); return {status: 200, text: JSON.stringify(answer)}; }, {now});
  assert.deepEqual(asked, [[PROVIDER.url, 4000]]);
  assert.equal(PROVIDER.url, 'https://my.ippure.com/v1/info');
  assert.deepEqual([found.ip, found.score, found.residential, found.broadcast], ['203.0.113.7', 11, true, false]);
  assert.equal(await purityOf(async () => ({status: 429, text: '{}'})), null);
  assert.equal(await purityOf(async () => ({status: 200, text: '<html>challenge</html>'})), null);
  assert.equal(await purityOf(async () => ({status: 200, text: JSON.stringify({ip: '203.0.113.7'})})), null);
  assert.equal(await purityOf(async () => { throw Error('proxy closed'); }), null);
});

test('纯净度进检测历史：记系数、住宅和广播，最近记录带系数', () => {
  const history = new DiagnosticHistory(null), base = {sourceId: 's', name: '节点', kind: 'purity'};
  assert.equal(history.record({...base, ok: true, at: '2026-12-02T09:00:00.000Z', ...normalize(answer, now)}), true);
  assert.equal(history.record({...base, ok: false, at: '2026-12-02T09:01:00.000Z', error: 'IPPure 限流（HTTP 429），请稍后再查；不等于节点不可用（未回退直连）'}), true);
  assert.equal(history.record({...base, ok: false, at: '2026-12-02T09:02:00.000Z', error: '已取消'}), false);
  const row = history.list()[0].purity;
  assert.deepEqual([row.ok, row.total], [1, 2]);
  assert.deepEqual(row.lastOk, {at: '2026-12-02T09:00:00.000Z', ok: true, ip: '203.0.113.7', score: 11, residential: true, broadcast: false, queriedAt: '2026-12-02T09:00:00.000Z', provider: 'IPPure'});
  assert.equal(row.last.ok, false);
  assert.deepEqual(row.recent.map(item => [item.ok, item.score ?? null]), [[true, 11], [false, null]]);
  // 其他检测的记录不受影响。
  history.record({sourceId: 's', name: '节点', kind: 'ip', ok: true, at: '2026-12-02T09:03:00.000Z', ip: '203.0.113.7', countryCode: 'JP'});
  assert.equal(history.list()[0].ip.lastOk.countryCode, 'JP');
  assert.equal(history.list()[0].ip.lastOk.score, undefined);
});

test('导出的诊断包带上纯净度记录', () => {
  const history = new DiagnosticHistory(null);
  history.record({sourceId: 's', name: '节点', kind: 'purity', ok: true, at: '2026-12-02T09:00:00.000Z', ...normalize(answer, now)});
  const bundle = buildDiagnosticBundle({versions: {}, instances: []}, [], {rows: []}, new Date('2026-12-02T10:00:00Z'), {history: history.list()});
  const text = JSON.stringify(bundle);
  assert(/"purity":\{"ok":1,"total":1/.test(text), text.slice(0, 400));
  assert(/"score":11/.test(text) && /"residential":true/.test(text) && /"broadcast":false/.test(text));
});

test('界面：系数分三档上色，文字写系数、住宅或机房、原生或广播', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/library.js'), 'utf8');
  const start = source.indexOf('function purityLevel('), end = source.indexOf('function nodeStats(');
  assert(start > 0 && end > start, 'library.js 里没有找到纯净度的显示代码');
  const context = vm.createContext({});
  vm.runInContext(source.slice(start, end), context);
  assert.deepEqual([0, 25, 26, 50, 51, 100].map(score => context.purityLevel(score)), ['good', 'good', 'fair', 'fair', 'bad', 'bad']);
  assert.equal(context.purityText({score: 11, residential: true, broadcast: false}), '11% · 住宅 · 原生');
  assert.equal(context.purityText({score: 63, residential: false, broadcast: true}), '63% · 机房 · 广播');
  assert.equal(context.purityText({score: 40, residential: null, broadcast: null}), '40%');
  assert.equal(context.purityDetail({score: 11, residential: true, broadcast: false, ip: '203.0.113.7'}), 'IPPure 系数 11%（越低越纯净） / 住宅 IP / 原生 IP / 203.0.113.7');
});

test('IPPure 没回答时改问 ip-api.com：只认机房和代理，没有系数，也不判断原生', async () => {
  const {FALLBACK, normalizeFallback} = require('../src/main/ip-purity.cjs');
  assert.equal(FALLBACK.url, 'http://ip-api.com/json/?fields=status,message,query,proxy,hosting,mobile');
  assert.deepEqual(normalizeFallback({status: 'success', query: '203.0.113.8', proxy: false, hosting: false, mobile: true}, now), {ip: '203.0.113.8', score: null, residential: true, broadcast: null, hosting: false, proxy: false, mobile: true, provider: 'ip-api.com', queriedAt: '2026-12-02T09:00:00.000Z'});
  assert.equal(normalizeFallback({status: 'success', query: '203.0.113.8', proxy: false, hosting: true, mobile: false}, now).residential, false);
  assert.equal(normalizeFallback({status: 'success', query: '203.0.113.8', proxy: true, hosting: false}, now).residential, false);
  for (const bad of [null, [], {status: 'fail', message: 'private range'}, {status: 'success', query: 'x', proxy: false, hosting: false}, {status: 'success', query: '203.0.113.8', hosting: false}])
    assert.throws(() => normalizeFallback(bad));
  const asked = [];
  const found = await purityOf(async url => { asked.push(url); return url === PROVIDER.url ? {status: 429, text: ''} : {status: 200, text: JSON.stringify({status: 'success', query: '203.0.113.8', proxy: false, hosting: true, mobile: false})}; }, {now});
  assert.deepEqual(asked, [PROVIDER.url, FALLBACK.url]);
  assert.deepEqual([found.provider, found.score, found.residential, found.broadcast], ['ip-api.com', null, false, null]);
  const first = [];
  await purityOf(async url => { first.push(url); return {status: 200, text: JSON.stringify(answer)}; });
  assert.deepEqual(first, [PROVIDER.url], 'IPPure 回答了就不再问 ip-api.com');
});

test('界面：只有 ip-api.com 的结果时写“无系数”，不按系数上色', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/library.js'), 'utf8');
  const start = source.indexOf('function purityLevel('), end = source.indexOf('function nodeStats(');
  const context = vm.createContext({});
  vm.runInContext(source.slice(start, end), context);
  assert.equal(context.purityLevel(null), 'unscored');
  assert.equal(context.purityText({score: null, residential: false, broadcast: null, provider: 'ip-api.com'}), '无系数 · 机房');
  assert.equal(context.purityText({score: null, residential: true, broadcast: null, mobile: true}), '无系数 · 住宅 · 手机网络');
  assert.equal(context.purityDetail({score: null, residential: false, broadcast: null, ip: '203.0.113.8', provider: 'ip-api.com'}), 'ip-api.com 判断（没有系数，也不判断原生/广播） / 机房 IP / 203.0.113.8');
});

test('the free-node scan asks both services at once and still prefers IPPure', async () => {
  const fallbackAnswer = {status: 200, text: JSON.stringify({status: 'success', query: '203.0.113.7', proxy: false, hosting: true, mobile: false})};
  const asked = [];
  const found = await purityOf(async url => {
    asked.push(url);
    if (url !== PROVIDER.url) return fallbackAnswer;
    await new Promise(resolve => setTimeout(resolve, 30));
    return {status: 200, text: JSON.stringify({ip: '203.0.113.7', fraudScore: 12, isResidential: true, isBroadcast: false})};
  }, {parallel: true});
  assert.equal(asked.length, 2, 'both asked before either answered');
  assert.deepEqual([found.provider, found.score], ['IPPure', 12]);
  const fallback = await purityOf(async url => (url === PROVIDER.url ? {status: 429, text: ''} : fallbackAnswer), {parallel: true});
  assert.deepEqual([fallback.provider, fallback.score, fallback.residential], ['ip-api.com', null, false]);
});
