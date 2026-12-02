'use strict';
// IP purity ("纯净度"): one question to IPPure, asked through the node. The answer describes the address
// the request came from, so the service sees the node's exit IP and nothing else. Facet repeats IPPure's
// verdict; it does not compute a score of its own.
//   score        IPPure coefficient, 0–100; lower is cleaner
//   residential  true: residential address, false: datacenter, null: not stated
//   broadcast    true: announced from another region (广播 IP), false: native (原生 IP), null: not stated
const net = require('node:net');

const PROVIDER = {id: 'ippure', name: 'IPPure', url: 'https://my.ippure.com/v1/info'};
const TIMEOUT_MS = 4000;

function invalid(message) {
  const error = Error(message);
  error.safeDiagnostic = message;
  return error;
}
function normalize(data, now = Date.now) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || typeof data.ip !== 'string' || !net.isIP(data.ip)) throw invalid('IPPure 未返回有效的出口 IP');
  const score = data.fraudScore;
  if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 100) throw invalid('IPPure 未返回纯净度评分');
  const flag = value => (typeof value === 'boolean' ? value : null);
  return {ip: data.ip, score: Math.round(score), residential: flag(data.isResidential), broadcast: flag(data.isBroadcast), provider: PROVIDER.name, queriedAt: new Date(now()).toISOString()};
}
// ask(url, timeoutMs) resolves with {status, text}. Null when the service gives no score: the score is
// extra information, and a node that passed its check stays usable without one.
async function purityOf(ask, {timeoutMs = TIMEOUT_MS, now = Date.now} = {}) {
  try {
    const answer = await ask(PROVIDER.url, timeoutMs);
    if (answer.status !== 200) return null;
    return normalize(JSON.parse(answer.text), now);
  } catch { return null; }
}
module.exports = {PROVIDER, TIMEOUT_MS, normalize, purityOf};
