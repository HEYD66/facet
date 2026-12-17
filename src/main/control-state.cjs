'use strict';
const {isDeepStrictEqual: equal} = require('node:util');

// One baseline per control document. API and explicit snapshot requests stay full.
// The library is a read-only projection whose identity changes on invalidation.
class ControlState {
  constructor(contents) {
    this.contents = contents;
    this.reset = () => { this.previous = null; };
    contents.on?.('did-start-loading', this.reset);
    contents.on?.('did-finish-load', this.reset);
  }
  dispose() {
    this.contents.removeListener?.('did-start-loading', this.reset);
    this.contents.removeListener?.('did-finish-load', this.reset);
    this.reset();
  }
  // A changing document title does not invalidate proxy, environment or
  // diagnostic state. Validate every affected tab before changing any baseline.
  titles(ids,rows,runtimes) {
    const previous = this.previous?.instances;
    if (!previous || previous.length !== rows.length ||
        rows.some((row,i)=>row.id !== previous[i].id)) return false;
    const titles = [];
    for (const id of ids) {
      const index = rows.findIndex(row=>row.id===id);
      const old = previous[index], runtime = runtimes.get(id);
      if (old?.status!=='running' || runtime?.status!=='running' || !Array.isArray(old.tabs) ||
          old.activeTabId!==runtime.activeTabId || old.tabs.length!==runtime.tabs?.size) return false;
      const changes = [];
      let position = 0;
      for (const live of runtime.tabs.values()) {
        const tab = old.tabs[position++];
        if (tab.id!==live.id || live.url!==tab.url) return false;
        const title = live.title || (live.url==='about:blank'?'新标签页':'');
        if (tab.title!==title) changes.push([tab.id,title]);
      }
      const title = runtime.title || '';
      if (changes.length || old.title!==title) titles.push({index,id,title,changes});
    }
    if (!titles.length) return true;
    try {
      this.contents.send('core:state-delta',{changes:{},titles});
      for (const {index,title,changes} of titles) {
        const row = previous[index];
        row.title = title;
        for (const [id,value] of changes) row.tabs.find(t=>t.id===id).title=value;
      }
      return true;
    } catch (error) {
      this.reset();
      throw error;
    }
  }
  // Only for an explicit browser selection. Loading a new control document or
  // changing the list invalidates the positional baseline used by the preload.
  select(activeId, rows) {
    const previous = this.previous;
    if (!previous || previous.instances.length !== rows.length ||
        rows.some((row,i)=>row.id !== previous.instances[i].id)) return false;
    if (previous.activeId === activeId) return true;
    try {
      this.contents.send('core:state-delta',{changes:{activeId}});
      previous.activeId = activeId;
      return true;
    } catch (error) {
      this.reset();
      throw error;
    }
  }
  send(state) {
    const previous = this.previous;
    if (!previous) {
      const {library, ...rest} = state;
      this.contents.send('core:state',state);
      this.previous = {...structuredClone(rest),library};
      return;
    }
    const changes = {};
    for (const [key,value] of Object.entries(state)) {
      if (key === 'library' ? previous.library !== value : !equal(previous[key],value)) changes[key] = value;
    }
    if (!Object.keys(changes).length) return;
    // Once IDs or order change send the whole list to establish a fresh index.
    const rows = changes.instances;
    let updates;
    if (rows && rows.length === previous.instances.length && rows.every((r,i)=>r.id === previous.instances[i].id)) {
      updates = [];
      rows.forEach((row,i) => { if (!equal(row,previous.instances[i])) updates.push([i,row]); });
      delete changes.instances;
    }
    try {
      this.contents.send('core:state-delta',{changes,updates});
      for (const [key,value] of Object.entries(changes)) previous[key] = key === 'library' ? value : structuredClone(value);
      for (const [i,row] of updates || []) previous.instances[i] = structuredClone(row);
    } catch (error) {
      this.reset();
      throw error;
    }
  }
}
module.exports = {ControlState};
