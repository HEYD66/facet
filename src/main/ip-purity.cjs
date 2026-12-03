'use strict';
// IP purity ("纯净度"), asked through the node, so each service sees the node's exit IP and nothing else.
// Facet repeats the services' verdicts; it does not compute a score of its own.
//   score        IPPure coefficient, 0–100; lower is cleaner. null when only ip-api.com answered
//   residential  true: residential address, false: datacenter, null: not stated
//   broadcast    true: announced from another region (广播 IP), false: native (原生 IP), null: not stated
// IPPure's verdict is preferred; ip-api.com's is used only when IPPure gives none. ip-api.com tells hosting, proxy
// and mobile networks apart but gives no score and no native/broadcast verdict, so those stay null.
const net = require('node:net');

const PROVIDER = {id: 'ippure', name: 'IPPure', url: 'https://my.ippure.com/v1/info'};
// Free tier: no key, plain HTTP only, 45 requests a minute per exit IP.
const FALLBACK = {id: 'ip-api', name: 'ip-api.com', url: 'http://ip-api.com/json/?fields=status,message,query,proxy,hosting,mobile'};
const TIMEOUT_MS = 4000;

function invalid(message) {
  const error = Error(message);
  error.safeDiagnostic = message;
  return error;
}
const flag = value => (typeof value === 'boolean' ? value : null);
function normalize(data, now = Date.now) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || typeof data.ip !== 'string' || !net.isIP(data.ip)) throw invalid('IPPure 未返回有效的出口 IP');
  const score = data.fraudScore;
  if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 100) throw invalid('IPPure 未返回纯净度评分');
  return {ip: data.ip, score: Math.round(score), residential: flag(data.isResidential), broadcast: flag(data.isBroadcast), provider: PROVIDER.name, queriedAt: new Date(now()).toISOString()};
}
// A residential verdict from ip-api.com means "neither hosting nor proxy"; mobile networks count as residential.
function normalizeFallback(data, now = Date.now) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || data.status !== 'success') throw invalid('ip-api.com 未返回结果');
  if (typeof data.query !== 'string' || !net.isIP(data.query)) throw invalid('ip-api.com 未返回有效的出口 IP');
  const hosting = flag(data.hosting), proxy = flag(data.proxy), mobile = flag(data.mobile);
  if (hosting === null || proxy === null) throw invalid('ip-api.com 未返回机房或代理判断');
  return {ip: data.query, score: null, residential: !(hosting || proxy), broadcast: null, hosting, proxy, mobile, provider: FALLBACK.name, queriedAt: new Date(now()).toISOString()};
}
function read(provider, data, now = Date.now) {
  return provider.id === FALLBACK.id ? normalizeFallback(data, now) : normalize(data, now);
}
// ask(url, timeoutMs) resolves with {status, text}. Null when neither service gives a verdict: purity is
// extra information, and a node that passed its check stays usable without one.
// By default ip-api.com is asked only after IPPure gave nothing; with parallel both are asked at once
// (the free-node scan, where waiting matters more than the extra request), and IPPure still wins.
async function purityOf(ask, {timeoutMs = TIMEOUT_MS, now = Date.now, parallel = false} = {}) {
  const attempt = provider => Promise.resolve()
    .then(() => ask(provider.url, timeoutMs))
    .then(answer => (answer.status === 200 ? read(provider, JSON.parse(answer.text), now) : null))
    .catch(() => null);
  if (!parallel) return (await attempt(PROVIDER)) || attempt(FALLBACK);
  const preferred = attempt(PROVIDER), fallback = attempt(FALLBACK);
  return (await preferred) || fallback;
}
module.exports = {PROVIDER, FALLBACK, TIMEOUT_MS, normalize, normalizeFallback, read, purityOf};
