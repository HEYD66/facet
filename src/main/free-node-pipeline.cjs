'use strict';
const path = require('node:path');
const {setTimeout: sleep} = require('node:timers/promises');
const {Ranking} = require('./free-node-ranking.cjs');
const {signature, kindOf, candidatesFrom, pickCandidates, shuffle} = require('./free-node-catalog.cjs');

async function scan(service, settings, found, rejection) {
  const {controller, state} = service;
  const ranking = new Ranking(controller.dir);
  const rounds = ranking.rounds(settings.kinds);
  const stop = new AbortController();
  const signal = AbortSignal.any([service.abort.signal, stop.signal]);
  const seen = new Set(controller.library.data.sources.flatMap(source => source.nodes.map(signature)));
  const reserve = [], owners = new WeakMap();
  const checks = {fast: 1, balanced: 2, stable: 3}[settings.mode];
  let failure;

  async function download(source, row, signal, pool) {
    const start = Date.now(), stats = ranking.stats.get(source.id);
    let nodes;
    for (const url of source.urls) {
      if (signal.aborted) break;
      try {
        const text = await service.fetchText(url, signal);
        await new Promise(resolve => setImmediate(resolve));
        if (signal.aborted) break;
        const parsed = candidatesFrom(text, source);
        if (parsed.length) { nodes = parsed; break; }
      } catch {}
    }
    if (signal.aborted) { row.state = 'cancelled'; return; }
    stats.attempts++;
    stats.elapsed += Date.now() - start;
    row.state = nodes ? 'ok' : 'failed';
    if (!nodes) return;
    stats.loaded++;
    row.candidates = nodes.length;
    const fresh = [];
    for (const node of shuffle(nodes)) {
      if (!settings.kinds.includes(kindOf(node))) continue;
      stats.eligible++;
      const key = signature(node);
      if (seen.has(key)) continue;
      seen.add(key);
      stats.fresh++;
      if (fresh.length < settings.limit) {
        fresh.push(node);
        owners.set(node, stats);
      }
    }
    if (fresh.length) pool.push({source, nodes: fresh});
  }

  function onResult(candidate, result) {
    if (signal.aborted) return;
    const stats = owners.get(candidate.node);
    stats.checked++;
    state.checked++;
    if (result.ok || result.reason === 'unstable') {
      stats.passed++;
      state.firstPassed++;
      if (checks > 1) {
        stats.retested++;
        state.retested++;
        if (result.ok) { stats.survived++; state.stable++; }
      }
    }
    if (result.ok) {
      const reason = rejection(result, settings.filter);
      if (reason) {
        state.filtered++;
        state.filteredBy[reason]++;
      } else {
        found.push({candidate, ...result});
        state.usable = found.length;
        state[kindOf(result.node)]++;
        if (found.length >= settings.target) stop.abort();
      }
    }
    service.changed();
  }

  // A round reserves part of the candidate budget for later sources. Unused
  // candidates backfill a later round only after its own lists are exhausted.
  async function round(group, ceiling) {
    const pool = [];
    const downloadsDone = new AbortController();
    const downloading = AbortSignal.any([signal, downloadsDone.signal]);
    const rows = group.map(source => ({name: source.name, state: 'loading', candidates: 0}));
    state.sources.push(...rows);
    service.changed();
    let cursor = 0, pending = group.length, wake;
    const notify = () => { wake?.(); wake = null; };
    const pull = async () => {
      while (!downloading.aborted && cursor < group.length) {
        const i = cursor++;
        await download(group[i], rows[i], downloading, pool);
        pending--;
        notify();
        service.changed();
      }
    };
    const active = new Set();
    const verify = async batch => {
      await service.verify(batch.map(node => ({node})), {
        checks, binary: controller.binary, root: path.join(controller.dir, 'diagnostic-runtime'), signal,
        prepare: (node, cancel) => controller.nodeNetwork.prepare(node, cancel),
        done: () => signal.aborted, onResult
      });
    };
    const fail = error => {
      if (!signal.aborted) { failure = error; stop.abort(); }
      notify();
    };
    const downloads = Array.from({length: Math.min(group.length, 8)}, () => pull().catch(fail));
    signal.addEventListener('abort', notify, {once: true});
    try {
      while (!signal.aborted && state.total < ceiling) {
        if (!pool.length && !pending && reserve.length) pool.push(...reserve.splice(0));
        if (active.size >= service.parallel || !pool.length) {
          if (!pool.length && !pending) break;
          await new Promise(resolve => { wake = resolve; });
          continue;
        }
        // Briefly collect adjacent arrivals instead of giving a single fast list every slot.
        if (pending && pool.length < 5) await sleep(200, undefined, {signal}).catch(() => {});
        if (signal.aborted) break;
        const size = Math.min(service.batchSize, ceiling - state.total);
        const batch = pickCandidates(pool.map(q => q.nodes), pool.map(q => q.source), settings.kinds, size);
        const taken = new Set(batch);
        for (let i = pool.length - 1; i >= 0; i--) {
          pool[i].nodes = pool[i].nodes.filter(node => !taken.has(node));
          if (!pool[i].nodes.length) pool.splice(i, 1);
        }
        if (!batch.length) break;
        state.total += batch.length;
        if (state.total === settings.limit) downloadsDone.abort();
        state.stage = 'verify';
        service.changed();
        const work = verify(batch).catch(fail).finally(() => { active.delete(work); notify(); });
        active.add(work);
      }
    } catch (error) { fail(error); }
    finally {
      await Promise.all(active);
      downloadsDone.abort();
      await Promise.all(downloads);
      reserve.push(...pool);
      signal.removeEventListener('abort', notify);
      for (const row of rows) if (row.state === 'loading') row.state = 'cancelled';
    }
    if (failure) throw failure;
  }

  for (const [index, group] of rounds.entries()) {
    if (signal.aborted || state.total >= settings.limit) break;
    state.round = index + 1;
    const fraction = index === rounds.length - 1 ? 1 : [0.4, 0.75][index];
    await round(group, Math.ceil(settings.limit * fraction));
  }
  service.abort.signal.throwIfAborted();
  if (!controller.disposing && !service.closing) {
    try { ranking.save(); } catch { state.scoreSaveFailed = true; }
  }
  if (!state.total) throw Error(state.sources.some(source => source.state === 'ok') ? '这批公开列表里没有新的候选节点，请稍后再试' : '公开节点列表全部下载失败，请检查网络后重试');
}
module.exports = {scan};
