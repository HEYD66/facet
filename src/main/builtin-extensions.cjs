'use strict';
// 千面内置扩展清单与一键安装/更新：位于 resources/builtin-extensions/，随安装包一同分发。
const fs = require('node:fs');
const path = require('node:path');
const { app } = require('electron');
const { resourcePath } = require('./app-paths.cjs');
const { extensionIcon } = require('./extension-catalog.cjs');

const BUILTINS = [
  {
    id: 'facet-userscripts',
    dir: 'facet-userscripts',
    tag: '油猴脚本',
    summary: '基于千面 chrome.userScripts 接口的自研轻量脚本管理器：支持粘贴或导入 .user.js，自动解析 @match/@include/@exclude/@run-at，按实例隔离运行。',
  },
  {
    id: 'linguist-compact',
    dir: 'linguist-compact',
    tag: '网页翻译',
    summary: 'Linguist 7.1.0 千面适配版：支持整页翻译、恢复原文、划词翻译与多网页标签自动跟随，已修复 Electron 高级设置入口。',
  },
];

const iconCache = new Map();

function builtinFolder(entry) {
  return resourcePath(app, 'builtin-extensions', entry.dir);
}

function readManifest(folder) {
  try {
    const file = path.join(folder, 'manifest.json');
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function findInstalled(catalog, entry, manifestName) {
  const folder = path.resolve(builtinFolder(entry));
  return (
    catalog.data.items.find((x) => x.builtinId === entry.id) ||
    catalog.data.items.find((x) => x.source && path.resolve(x.source) === folder) ||
    (manifestName ? catalog.data.items.find((x) => x.name === manifestName) : null) ||
    null
  );
}

function listBuiltinExtensions(catalog) {
  const out = [];
  for (const entry of BUILTINS) {
    const folder = builtinFolder(entry);
    const manifest = readManifest(folder);
    if (!manifest) continue;
    if (!iconCache.has(entry.id)) {
      iconCache.set(entry.id, extensionIcon(folder));
    }
    const existing = findInstalled(catalog, entry, manifest.name);
    const missing = existing ? catalog.data.items.some((x) => x.id === existing.id) && require('./extension-catalog.cjs').missingFiles(catalog.folder(existing.id)).length > 0 : false;
    out.push({
      id: entry.id,
      tag: entry.tag,
      name: String(manifest.name || entry.id),
      version: String(manifest.version || '1.0.0'),
      description: entry.summary || String(manifest.description || ''),
      icon: iconCache.get(entry.id) || null,
      installed: !!existing,
      installedId: existing?.id || null,
      installedVersion: existing?.version || null,
      needsRepair: missing,
    });
  }
  return out;
}

async function installBuiltinExtension(controller, builtinId) {
  const entry = BUILTINS.find((x) => x.id === builtinId);
  if (!entry) throw Error('未找到指定的内置扩展');
  const folder = builtinFolder(entry);
  const manifest = readManifest(folder);
  if (!manifest) throw Error('内置扩展文件缺失：' + entry.dir);

  const catalog = controller.extensions.catalog;
  const existing = findInstalled(catalog, entry, manifest.name);
  const staged = catalog.stage(folder, existing?.id || null);
  staged.builtinId = entry.id;

  if (!existing) {
    catalog.accept(staged);
    controller.workspace.log('application', `已安装内置扩展「${staged.name}」(${staged.version})`, 'INFO');
    controller.emit();
    return { installed: true, updated: false, id: staged.id, name: staged.name, version: staged.version };
  }

  // 原地替换已安装版本：若此前有运行中实例启用了它，先停再替换并自动恢复运行。
  const affected = controller.store
    .list()
    .filter((x) => catalog.enabled(x.id).includes(existing.id));
  const runningIds = affected
    .filter((x) => ['running', 'starting'].includes(controller.runtimes.get(x.id)?.status))
    .map((x) => x.id);

  for (const id of runningIds) {
    await controller.stopInner(id);
  }
  let replaced;
  try {
    replaced = catalog.replace(existing.id, staged);
    // 持久化 builtinId 标记
    catalog.commit({
      ...catalog.data,
      items: catalog.data.items.map((x) => (x.id === existing.id ? { ...x, builtinId: entry.id } : x)),
    });
  } catch (err) {
    catalog.discard(staged);
    throw err;
  }

  const restarted = [];
  const restartFailed = [];
  if (!controller.disposing) {
    for (const id of runningIds) {
      try {
        await controller.startInner(id);
        restarted.push(controller.store.get(id).name);
      } catch (err) {
        restartFailed.push({ id, name: controller.store.get(id).name, error: err.message });
      }
    }
  }

  controller.workspace.log('application', `已更新内置扩展「${replaced.name}」(${replaced.version})`, 'INFO');
  controller.emit();
  return {
    installed: true,
    updated: true,
    id: existing.id,
    name: replaced.name,
    version: replaced.version,
    restarted,
    restartFailed,
  };
}

module.exports = { BUILTINS, listBuiltinExtensions, installBuiltinExtension };
