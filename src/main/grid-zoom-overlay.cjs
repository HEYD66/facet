"use strict";
// 实时宫格放大时的原生遮罩与标题栏浮层：叠在 gridClip 之上、被放大实例之下。
// 背景实例无需 setVisible(false)，放大与还原全程不触发背景页的 visibilitychange。
const { WebContentsView } = require("electron");
const path = require("node:path");
const ALLOWED_ACTS = new Set(["unzoom", "reload", "stop", "start", "open"]);

class GridZoomOverlay {
  constructor(window, notify) {
    this.window = window;
    this.notify = notify;
    this.view = null;
    this.ready = null;
    this.open = false;
    this.boundsKey = "";
    this.renderKey = "";
  }
  ensure() {
    if (this.view && !this.view.webContents.isDestroyed()) return this.view;
    const view = new WebContentsView({
      webPreferences: {
        preload: path.join(__dirname, "overlay-preload.cjs"),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        backgroundThrottling: false,
        partition: "persist:arena-core-controls",
      },
    });
    view.setBackgroundColor("#00000000");
    view.setVisible(false);
    const wc = view.webContents;
    wc.setWindowOpenHandler(() => ({ action: "deny" }));
    wc.on("will-navigate", (event) => event.preventDefault());
    wc.on("before-input-event", (event, input) => {
      if (input.type === "keyDown" && input.key === "Escape" && this.open) {
        event.preventDefault();
        this.notify({ type: "unzoom" });
      }
    });
    wc.on("render-process-gone", () => {
      this.open = false;
      this.boundsKey = "";
      this.renderKey = "";
      this.view = null;
    });
    this.view = view;
    this.ready = wc.loadFile(path.join(__dirname, "../renderer/grid-zoom-overlay.html")).catch(() => {});
    return view;
  }
  warm() {
    if (this.window.isDestroyed() || (this.view && !this.view.webContents.isDestroyed())) return;
    this.ensure();
  }
  updateMetrics(id, text, title) {
    if (!this.open || !this.view || this.view.webContents.isDestroyed()) return;
    this.view.webContents.send("overlay:metrics", {
      id: String(id || ""),
      text: String(text || ""),
      title: String(title || ""),
    });
  }
  show(viewport, data) {
    if (!viewport || !data || this.window.isDestroyed()) return false;
    const html = String(data.html || "");
    if (!html || html.length > 200000) return false;
    const attrs = {};
    for (const [k, v] of Object.entries(data.attrs || {})) {
      if (/^(class|style|data-[a-z0-9-]+)$/.test(k)) attrs[k] = String(v).slice(0, 4000);
    }
    const box = data.box && {
      x: Math.round(Number(data.box.x)),
      y: Math.round(Number(data.box.y)),
      width: Math.round(Number(data.box.width)),
      height: Math.round(Number(data.box.height)),
    };
    if (!box || !Object.values(box).every(Number.isFinite) || box.width < 40 || box.height < 40) return false;

    const view = this.ensure();
    const bounds = {
      x: Math.round(viewport.x),
      y: Math.round(viewport.y),
      width: Math.max(1, Math.round(viewport.width)),
      height: Math.max(1, Math.round(viewport.height)),
    };
    const wasOpen = this.open;
    const bKey = JSON.stringify(bounds);
    const rPayload = { html, attrs, box };
    const rKey = JSON.stringify(rPayload);

    if (!wasOpen) {
      this.window.contentView.addChildView(view);
      this.boundsKey = "";
    }
    if (bKey !== this.boundsKey) {
      view.setBounds(bounds);
      this.boundsKey = bKey;
    }
    if (!wasOpen) {
      view.setVisible(true);
      require("./background-rendering.cjs").resume(view.webContents);
      this.open = true;
    }
    if (!wasOpen || rKey !== this.renderKey) {
      this.renderKey = rKey;
      Promise.resolve(this.ready).then(() => {
        if (this.view === view && this.open && !view.webContents.isDestroyed()) {
          view.webContents.send("overlay:render", rPayload);
        }
      });
    }
    return !wasOpen;
  }
  receive(sender, msg) {
    if (!this.view || sender !== this.view.webContents || !this.open || !msg || typeof msg !== "object") return;
    if (msg.type === "unzoom") {
      this.notify({ type: "unzoom" });
      return;
    }
    if (msg.type === "act" && typeof msg.act === "string" && ALLOWED_ACTS.has(msg.act)) {
      this.notify({ type: "act", act: msg.act });
      return;
    }
    if (msg.type === "vol-click" || msg.type === "vol-menu") {
      this.notify({ type: msg.type });
    }
  }
  hide() {
    if (!this.open) return;
    this.open = false;
    this.boundsKey = "";
    try {
      this.view?.setVisible(false);
    } catch {}
  }
  destroy() {
    this.open = false;
    this.boundsKey = "";
    this.renderKey = "";
    const view = this.view;
    this.view = null;
    if (!view) return;
    try {
      this.window.contentView.removeChildView(view);
    } catch {}
    try {
      if (!view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false });
    } catch {}
  }
}

module.exports = { GridZoomOverlay };
