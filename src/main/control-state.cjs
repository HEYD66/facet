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
