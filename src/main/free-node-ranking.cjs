'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {atomic} = require('./json-storage.cjs');
const {catalog, shuffle} = require('./free-node-catalog.cjs');

const day = 86400000;
const fields = ['attempts', 'loaded', 'elapsed', 'eligible', 'fresh', 'checked', 'passed', 'retested', 'survived'];
const empty = () => Object.fromEntries(fields.map(key => [key, 0]));
function add(out, row) {
  for (const key of fields) if (Number.isSafeInteger(row[key]) && row[key] >= 0) out[key] += row[key];
  return out;
}
// Priors keep a single lucky probe from displacing a consistently good list.
function score(source, s) {
  const prior = source.strong ? 0.45 : 0.15;
  return 35 * (s.passed + 8 * prior) / (s.checked + 8)
    + 25 * (s.survived + 4) / (s.retested + 5)
    + 15 * (s.loaded + 2) / (s.attempts + 3)
    + 15 * (s.fresh + 15) / (s.eligible + 30)
    + 10 * Math.max(0, 1 - (s.elapsed + 4000) / (s.attempts + 1) / 10000);
}

class Ranking {
  constructor(dir, now = Date.now()) {
    this.file = path.join(dir, 'free-node-stats.json');
    this.today = Math.floor(now / day);
    this.history = new Map();
    this.stats = new Map();
    let rows = {};
    try { rows = JSON.parse(fs.readFileSync(this.file, 'utf8')) || {}; } catch {}
    for (const source of catalog) {
      const days = {};
      for (let d = this.today - 6; d <= this.today; d++) {
        const row = rows[source.id]?.[d];
        if (row) days[d] = add(empty(), row);
      }
      this.history.set(source.id, days);
      this.stats.set(source.id, empty());
    }
  }
  rounds(kinds, random = Math.random) {
    const eligible = catalog.filter(s => s.kind === 'mixed' || kinds.includes(s.kind));
    const ranked = shuffle(eligible, random).map(source => {
      const totals = Object.values(this.history.get(source.id)).reduce(add, empty());
      return {...source, score: score(source, totals)};
    }).sort((a, b) => b.score - a.score);
    const take = (size, explore) => {
      const group = ranked.splice(0, size - explore);
      while (ranked.length && group.length < size) group.push(...ranked.splice(Math.floor(random() * ranked.length), 1));
      return group;
    };
    return [take(15, 2), take(20, 4), ranked].filter(group => group.length);
  }
  save() {
    for (const [id, row] of this.stats) {
      if (!row.attempts) continue;
      const days = this.history.get(id);
      add(days[this.today] ||= empty(), row);
    }
    atomic(this.file, Object.fromEntries(this.history), {backup: false});
  }
}
module.exports = {Ranking, score};
