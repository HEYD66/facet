'use strict';
// Chrome MV3 chrome.userScripts 兼容层：支持 register / update / unregister / getScripts /
// configureWorld / getWorldConfigurations / resetWorldConfiguration / execute。
// 底层复用实例网页已附加的 CDP 调试会话，在 MAIN 或隔离的 USER_SCRIPT 世界按 runAt 注入。
const fs = require('node:fs');
const path = require('node:path');
const { object, text } = require('./extension-compat-state.cjs');

const MAX_SCRIPTS_PER_EXT = 200;
const MAX_PATTERNS = 200;
const MAX_JS_ITEMS = 50;
const MAX_CODE_BYTES = 5 * 1024 * 1024;
const VALID_RUN_AT = new Set(['document_start', 'document_end', 'document_idle']);
const VALID_WORLDS = new Set(['USER_SCRIPT', 'MAIN']);

function globToRegexSource(glob) {
  return '^' + String(glob).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$';
}

function matchGlob(glob, url) {
  if (typeof glob !== 'string' || glob.length > 1000) return false;
  try {
    return new RegExp(globToRegexSource(glob), 'i').test(url);
  } catch {
    return false;
  }
}

function matchPatternToRegexSource(pattern) {
  if (pattern === '<all_urls>') return '^https?:\\/\\/.*$';
  const m = /^(\*|https?):\/\/([^/]+)(\/.*)$/.exec(pattern);
  if (!m) return null;
  const scheme = m[1] === '*' ? 'https?' : m[1];
  const hostRaw = m[2].toLowerCase();
  let host;
  if (hostRaw === '*') {
    host = '[^/]+';
  } else if (hostRaw.startsWith('*.')) {
    const base = hostRaw.slice(2).replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    host = '(?:[^/]+\\.)?' + base;
  } else {
    host = hostRaw.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  }
  const pathPart = m[3].replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return '^' + scheme + ':\\/\\/' + host + '(?::\\d+)?' + pathPart + '(?:#.*)?$';
}

function validateId(id, label = '脚本 ID') {
  const s = text(id, 200);
  if (!s || s.startsWith('_')) throw Error(label + '无效（不能为空或以 _ 开头）');
  return s;
}

function validateStringList(list, label, required = false) {
  if (list === undefined) {
    if (required) throw Error('缺少 ' + label);
    return undefined;
  }
  if (!Array.isArray(list) || (required && !list.length) || list.length > MAX_PATTERNS) {
    throw Error(label + '必须是非空数组且不超过 ' + MAX_PATTERNS + ' 项');
  }
  return list.map((item) => {
    const s = text(item, 1000);
    if (!s) throw Error(label + '包含空项');
    return s;
  });
}

function validateJsList(c, ctx, js, required = false) {
  if (js === undefined) {
    if (required) throw Error('缺少 js 脚本列表');
    return undefined;
  }
  if (!Array.isArray(js) || !js.length || js.length > MAX_JS_ITEMS) {
    throw Error('js 必须是非空数组且不超过 ' + MAX_JS_ITEMS + ' 项');
  }
  let totalBytes = 0;
  return js.map((item) => {
    const entry = object(item);
    const hasCode = typeof entry.code === 'string';
    const hasFile = typeof entry.file === 'string';
    if (hasCode === hasFile) throw Error('js 每项必须且只能指定 code 或 file');
    if (hasCode) {
      totalBytes += Buffer.byteLength(entry.code, 'utf8');
      if (totalBytes > MAX_CODE_BYTES) throw Error('用户脚本代码超过大小限制（5 MB）');
      return { code: entry.code };
    }
    const file = c.localFile(ctx, entry.file);
    const stat = fs.statSync(file);
    if (!stat.isFile()) throw Error('用户脚本文件不存在');
    totalBytes += stat.size;
    if (totalBytes > MAX_CODE_BYTES) throw Error('用户脚本文件超过大小限制（5 MB）');
    return { file: entry.file };
  });
}

function worldNameFor(extId, worldId) {
  return 'facet:userscript:' + extId + ':' + (worldId || 'default');
}

class CompatUserScripts {
  constructor(compat) {
    this.c = compat;
    this.pageHooks = new Map();
    this.docStartIds = new Map();
    this.syncSeq = 0;
  }

  ensureState() {
    if (!this.c.state.data.userScripts || typeof this.c.state.data.userScripts !== 'object') {
      this.c.state.data.userScripts = {};
    }
    if (!this.c.state.data.userScriptWorlds || typeof this.c.state.data.userScriptWorlds !== 'object') {
      this.c.state.data.userScriptWorlds = {};
    }
  }

  scriptsOf(extId) {
    this.ensureState();
    const list = this.c.state.data.userScripts[extId];
    return Array.isArray(list) ? list : [];
  }

  worldsOf(extId) {
    this.ensureState();
    const map = this.c.state.data.userScriptWorlds[extId];
    return map && typeof map === 'object' ? map : {};
  }

  resolveContext(extId) {
    const cached = this.c.endpoints.get(extId);
    if (cached) return cached;
    const ses = this.c.host.runtime.session;
    const extension = ses?.extensions?.getExtension?.(extId);
    if (!extension || !this.c.host.allowed.has(path.resolve(extension.path))) return null;
    return { id: extension.id, extension, manifest: extension.manifest };
  }

  resolveSource(ctx, script) {
    const parts = [];
    for (const item of script.js || []) {
      if (typeof item.code === 'string') {
        parts.push(item.code);
      } else if (typeof item.file === 'string') {
        const file = this.c.localFile(ctx, item.file);
        parts.push(fs.readFileSync(file, 'utf8'));
      }
    }
    return parts.join('\n;\n');
  }

  scriptMatchesUrl(ctx, script, url) {
    if (typeof url !== 'string' || !/^https?:/i.test(url)) return false;
    if (!this.c.canOrigin(ctx, url)) return false;
    const matches = Array.isArray(script.matches) ? script.matches : [];
    if (!matches.some((p) => this.c.match(p, url))) return false;
    const excludeMatches = Array.isArray(script.excludeMatches) ? script.excludeMatches : [];
    if (excludeMatches.some((p) => this.c.match(p, url))) return false;
    const includeGlobs = Array.isArray(script.includeGlobs) ? script.includeGlobs : [];
    if (includeGlobs.length && !includeGlobs.some((g) => matchGlob(g, url))) return false;
    const excludeGlobs = Array.isArray(script.excludeGlobs) ? script.excludeGlobs : [];
    if (excludeGlobs.some((g) => matchGlob(g, url))) return false;
    return true;
  }

  normalizeScript(ctx, raw, existing = null) {
    const input = object(raw);
    const id = validateId(input.id, '脚本 ID');
    const matches = validateStringList(input.matches, 'matches', !existing);
    const excludeMatches = validateStringList(input.excludeMatches, 'excludeMatches', false);
    const includeGlobs = validateStringList(input.includeGlobs, 'includeGlobs', false);
    const excludeGlobs = validateStringList(input.excludeGlobs, 'excludeGlobs', false);
    const js = validateJsList(this.c, ctx, input.js, !existing);
    const runAt = input.runAt !== undefined ? String(input.runAt) : existing?.runAt || 'document_idle';
    if (!VALID_RUN_AT.has(runAt)) throw Error('runAt 无效：' + runAt);
    const world = input.world !== undefined ? String(input.world) : existing?.world || 'USER_SCRIPT';
    if (!VALID_WORLDS.has(world)) throw Error('world 无效：' + world);
    let worldId = existing?.worldId;
    if (input.worldId !== undefined) {
      if (input.worldId === '' || input.worldId === null) worldId = undefined;
      else worldId = validateId(input.worldId, 'worldId');
    }
    const allFrames = input.allFrames !== undefined ? input.allFrames === true : existing?.allFrames === true;

    const result = {
      id,
      matches: matches ?? existing.matches,
      js: js ?? existing.js,
      runAt,
      world,
      allFrames,
    };
    if (excludeMatches !== undefined ? excludeMatches.length : existing?.excludeMatches?.length) {
      result.excludeMatches = excludeMatches ?? existing.excludeMatches;
    }
    if (includeGlobs !== undefined ? includeGlobs.length : existing?.includeGlobs?.length) {
      result.includeGlobs = includeGlobs ?? existing.includeGlobs;
    }
    if (excludeGlobs !== undefined ? excludeGlobs.length : existing?.excludeGlobs?.length) {
      result.excludeGlobs = excludeGlobs ?? existing.excludeGlobs;
    }
    if (worldId) result.worldId = worldId;
    return result;
  }

  async call(ctx, method, args) {
    this.c.require(ctx, 'userScripts');
    this.ensureState();

    if (method === 'register') {
      const list = args[0];
      if (!Array.isArray(list) || !list.length) throw Error('scripts 必须是非空数组');
      const current = [...this.scriptsOf(ctx.id)];
      const seen = new Set(current.map((s) => s.id));
      for (const raw of list) {
        const next = this.normalizeScript(ctx, raw, null);
        if (seen.has(next.id)) throw Error('用户脚本 ID 重复：' + next.id);
        seen.add(next.id);
        current.push(next);
      }
      if (current.length > MAX_SCRIPTS_PER_EXT) throw Error('用户脚本数量超过上限（' + MAX_SCRIPTS_PER_EXT + '）');
      this.c.state.data.userScripts[ctx.id] = current;
      this.c.state.save();
      await this.syncAllDocumentStart();
      return;
    }

    if (method === 'update') {
      const list = args[0];
      if (!Array.isArray(list) || !list.length) throw Error('scripts 必须是非空数组');
      const current = [...this.scriptsOf(ctx.id)];
      for (const raw of list) {
        const id = validateId(object(raw).id, '脚本 ID');
        const idx = current.findIndex((s) => s.id === id);
        if (idx < 0) throw Error('未找到要更新的用户脚本：' + id);
        current[idx] = this.normalizeScript(ctx, raw, current[idx]);
      }
      this.c.state.data.userScripts[ctx.id] = current;
      this.c.state.save();
      await this.syncAllDocumentStart();
      return;
    }

    if (method === 'unregister') {
      const filter = args[0] !== undefined ? object(args[0]) : {};
      if (filter.ids !== undefined) {
        const ids = new Set(validateStringList(filter.ids, 'ids', false) || []);
        const current = this.scriptsOf(ctx.id);
        for (const id of ids) {
          if (!current.some((s) => s.id === id)) throw Error('未找到要注销的用户脚本：' + id);
        }
        this.c.state.data.userScripts[ctx.id] = current.filter((s) => !ids.has(s.id));
      } else {
        this.c.state.data.userScripts[ctx.id] = [];
      }
      this.c.state.save();
      await this.syncAllDocumentStart();
      return;
    }

    if (method === 'getScripts') {
      const filter = args[0] !== undefined ? object(args[0]) : {};
      const current = this.scriptsOf(ctx.id);
      if (filter.ids !== undefined) {
        const ids = new Set(validateStringList(filter.ids, 'ids', false) || []);
        return structuredClone(current.filter((s) => ids.has(s.id)));
      }
      return structuredClone(current);
    }

    if (method === 'configureWorld') {
      const props = object(args[0] || {});
      const worldId = props.worldId !== undefined && props.worldId !== '' ? validateId(props.worldId, 'worldId') : '';
      const config = {};
      if (worldId) config.worldId = worldId;
      if (props.csp !== undefined) config.csp = text(props.csp, 2000);
      if (props.messaging !== undefined) config.messaging = props.messaging === true;
      const worlds = { ...this.worldsOf(ctx.id) };
      worlds[worldId || 'default'] = config;
      this.c.state.data.userScriptWorlds[ctx.id] = worlds;
      this.c.state.save();
      return;
    }

    if (method === 'getWorldConfigurations') {
      return structuredClone(Object.values(this.worldsOf(ctx.id)));
    }

    if (method === 'resetWorldConfiguration') {
      const worldId = args[0] !== undefined && args[0] !== '' ? validateId(args[0], 'worldId') : '';
      const worlds = { ...this.worldsOf(ctx.id) };
      delete worlds[worldId || 'default'];
      this.c.state.data.userScriptWorlds[ctx.id] = worlds;
      this.c.state.save();
      return;
    }

    if (method === 'execute') {
      return this.execute(ctx, args[0]);
    }

    throw Error('不支持的 userScripts 接口：' + method);
  }

  async execute(ctx, raw) {
    const input = object(raw);
    const target = object(input.target);
    const row = this.c.tabs.get(target.tabId);
    const wc = row.wc;
    const url = wc.getURL();
    if (!/^https?:/i.test(url)) throw Error('仅允许在 HTTP/HTTPS 网页执行用户脚本');
    this.c.origin(ctx, url);
    const js = validateJsList(this.c, ctx, input.js, true);
    const world = input.world !== undefined ? String(input.world) : 'USER_SCRIPT';
    if (!VALID_WORLDS.has(world)) throw Error('world 无效：' + world);
    const worldId = input.worldId ? validateId(input.worldId, 'worldId') : undefined;
    const source = this.resolveSource(ctx, { js });
    const outcome = await this.evalInPage(wc, ctx.id, source, world, worldId, null);
    return [{ frameId: 0, ...outcome }];
  }

  buildDocumentStartWrapper(ctx, script, source) {
    const origins = [...this.c.required(ctx), ...this.c.granted(ctx).origins]
      .filter((p) => p === '<all_urls>' || p.includes('://'))
      .map(matchPatternToRegexSource)
      .filter(Boolean);
    const matches = (script.matches || []).map(matchPatternToRegexSource).filter(Boolean);
    const excludeMatches = (script.excludeMatches || []).map(matchPatternToRegexSource).filter(Boolean);
    const includeGlobs = (script.includeGlobs || []).map(globToRegexSource);
    const excludeGlobs = (script.excludeGlobs || []).map(globToRegexSource);
    const cfg = JSON.stringify({
      allFrames: script.allFrames === true,
      origins,
      matches,
      excludeMatches,
      includeGlobs,
      excludeGlobs,
    });
    return `(function(){try{const __u=String(location&&location.href||'');if(!/^https?:/i.test(__u))return;const __c=${cfg};if(!__c.allFrames&&window!==window.top)return;const __test=(arr,u)=>arr.some(s=>new RegExp(s,'i').test(u));if(!__test(__c.origins,__u))return;if(!__test(__c.matches,__u))return;if(__c.excludeMatches.length&&__test(__c.excludeMatches,__u))return;if(__c.includeGlobs.length&&!__test(__c.includeGlobs,__u))return;if(__c.excludeGlobs.length&&__test(__c.excludeGlobs,__u))return;}catch{return;}\n${source}\n})();`;
  }

  async syncDocumentStart(wc) {
    if (this.c.closed || !wc || wc.isDestroyed() || !wc.debugger.isAttached()) return;
    const seq = ++this.syncSeq;
    const oldIds = this.docStartIds.get(wc) || [];
    this.docStartIds.set(wc, []);
    for (const identifier of oldIds) {
      await wc.debugger.sendCommand('Page.removeScriptToEvaluateOnNewDocument', { identifier }).catch(() => {});
    }
    if (this.c.closed || wc.isDestroyed() || !wc.debugger.isAttached()) return;
    this.ensureState();
    const added = [];
    let pageEnabled = false;
    for (const [extId, scripts] of Object.entries(this.c.state.data.userScripts || {})) {
      if (!Array.isArray(scripts) || !scripts.length) continue;
      const ctx = this.resolveContext(extId);
      if (!ctx || !this.c.has(ctx, 'userScripts')) continue;
      for (const script of scripts) {
        if (script.runAt !== 'document_start') continue;
        let source;
        try {
          source = this.resolveSource(ctx, script);
        } catch {
          continue;
        }
        if (!pageEnabled) {
          await wc.debugger.sendCommand('Page.enable').catch(() => {});
          pageEnabled = true;
        }
        const wrapped = this.buildDocumentStartWrapper(ctx, script, source);
        const params = { source: wrapped };
        if (script.world !== 'MAIN') {
          params.worldName = worldNameFor(extId, script.worldId);
        }
        try {
          const res = await wc.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', params);
          if (res?.identifier) added.push(res.identifier);
        } catch {}
      }
    }
    if (!wc.isDestroyed() && seq <= this.syncSeq) {
      const prev = this.docStartIds.get(wc) || [];
      this.docStartIds.set(wc, [...prev, ...added]);
    }
  }

  async syncAllDocumentStart() {
    await Promise.all([...this.pageHooks.keys()].map((wc) => this.syncDocumentStart(wc).catch(() => {})));
  }

  async evalInPage(wc, extId, source, world, worldId, frameId) {
    if (this.c.closed || !wc || wc.isDestroyed() || !wc.debugger.isAttached()) return { error: '页面不可用' };
    try {
      let contextId;
      if (world !== 'MAIN') {
        let targetFrameId = frameId;
        if (!targetFrameId) {
          const tree = await wc.debugger.sendCommand('Page.getFrameTree');
          targetFrameId = tree?.frameTree?.frame?.id;
        }
        if (!targetFrameId) return { error: '无法获取目标框架' };
        const created = await wc.debugger.sendCommand('Page.createIsolatedWorld', {
          frameId: targetFrameId,
          worldName: worldNameFor(extId, worldId),
          grantUniveralAccess: false,
        });
        contextId = created?.executionContextId;
      }
      const params = {
        expression: source,
        returnByValue: true,
        awaitPromise: false,
        ...(contextId ? { contextId } : {}),
      };
      const evaluated = await wc.debugger.sendCommand('Runtime.evaluate', params);
      if (evaluated?.exceptionDetails) {
        const msg = evaluated.exceptionDetails.exception?.description || evaluated.exceptionDetails.text || '脚本执行异常';
        return { error: String(msg) };
      }
      return { result: evaluated?.result?.value };
    } catch (error) {
      return { error: String(error?.message || error) };
    }
  }

  async runForPhase(wc, phase) {
    if (this.c.closed || !wc || wc.isDestroyed() || !wc.debugger.isAttached()) return;
    this.ensureState();
    const entries = Object.entries(this.c.state.data.userScripts || {});
    if (!entries.length) return;
    const mainUrl = wc.getURL();
    let allFrameList = null;

    const getFrames = async () => {
      if (allFrameList) return allFrameList;
      const out = [];
      try {
        const tree = await wc.debugger.sendCommand('Page.getFrameTree');
        const walk = (node, isMain) => {
          if (!node?.frame) return;
          out.push({ id: node.frame.id, url: node.frame.url || '', isMain });
          for (const child of node.childFrames || []) walk(child, false);
        };
        walk(tree?.frameTree, true);
      } catch {}
      allFrameList = out;
      return out;
    };

    for (const [extId, scripts] of entries) {
      if (!Array.isArray(scripts) || !scripts.length) continue;
      const ctx = this.resolveContext(extId);
      if (!ctx || !this.c.has(ctx, 'userScripts')) continue;
      for (const script of scripts) {
        if (script.runAt !== phase) continue;
        let source;
        try {
          source = this.resolveSource(ctx, script);
        } catch {
          continue;
        }
        if (!script.allFrames) {
          if (!this.scriptMatchesUrl(ctx, script, mainUrl)) continue;
          await this.evalInPage(wc, extId, source, script.world, script.worldId, null);
        } else {
          const frames = await getFrames();
          for (const frame of frames) {
            if (!this.scriptMatchesUrl(ctx, script, frame.url)) continue;
            if (script.world === 'MAIN' && !frame.isMain) continue;
            await this.evalInPage(wc, extId, source, script.world, script.worldId, frame.id);
          }
        }
      }
    }
  }

  bindPage(wc) {
    if (this.c.closed || !wc || wc.isDestroyed() || this.pageHooks.has(wc)) return;
    const onDomReady = () => { void this.runForPhase(wc, 'document_end'); };
    const onDidFinishLoad = () => { void this.runForPhase(wc, 'document_idle'); };
    wc.on('dom-ready', onDomReady);
    wc.on('did-finish-load', onDidFinishLoad);
    this.pageHooks.set(wc, { onDomReady, onDidFinishLoad });
    void this.syncDocumentStart(wc);
  }

  unbindPage(wc) {
    const hooks = this.pageHooks.get(wc);
    if (!hooks) return;
    this.pageHooks.delete(wc);
    const oldIds = this.docStartIds.get(wc) || [];
    this.docStartIds.delete(wc);
    if (!wc.isDestroyed()) {
      wc.removeListener('dom-ready', hooks.onDomReady);
      wc.removeListener('did-finish-load', hooks.onDidFinishLoad);
      if (wc.debugger.isAttached()) {
        for (const identifier of oldIds) {
          wc.debugger.sendCommand('Page.removeScriptToEvaluateOnNewDocument', { identifier }).catch(() => {});
        }
      }
    }
  }

  close() {
    for (const wc of [...this.pageHooks.keys()]) {
      this.unbindPage(wc);
    }
    this.docStartIds.clear();
  }
}

module.exports = { CompatUserScripts, matchGlob, matchPatternToRegexSource };
