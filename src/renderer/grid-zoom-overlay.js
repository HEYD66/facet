"use strict";
const scrim = document.getElementById("scrim");
const host = document.getElementById("host");

window.facetOverlay?.onRender?.((data) => {
  const root = document.documentElement;
  for (const attr of [...root.attributes]) {
    if (attr.name !== "lang") root.removeAttribute(attr.name);
  }
  for (const [k, v] of Object.entries(data?.attrs || {})) {
    root.setAttribute(k, v);
  }
  const box = data?.box;
  if (box) {
    Object.assign(host.style, {
      left: box.x + "px",
      top: box.y + "px",
      width: box.width + "px",
      height: box.height + "px",
    });
  }
  host.innerHTML = String(data?.html || "");
});

window.facetOverlay?.onMetrics?.((data) => {
  if (!data?.id) return;
  for (const el of host.querySelectorAll(".grid-res[data-res-id]")) {
    if (el.dataset.resId !== data.id) continue;
    if (el.textContent !== data.text) el.textContent = data.text;
    el.title = data.title || "";
  }
});

scrim.addEventListener("click", () => {
  window.facetOverlay?.send({ type: "unzoom" });
});

host.addEventListener("click", (e) => {
  const vol = e.target.closest?.("[data-vol]");
  if (vol) {
    e.preventDefault();
    window.facetOverlay?.send({ type: "vol-click" });
    return;
  }
  const act = e.target.closest?.("[data-grid-act]");
  if (act) {
    e.preventDefault();
    window.facetOverlay?.send({ type: "act", act: act.dataset.gridAct || "" });
  }
});

host.addEventListener("contextmenu", (e) => {
  const vol = e.target.closest?.("[data-vol]");
  if (vol) {
    e.preventDefault();
    window.facetOverlay?.send({ type: "vol-menu" });
  }
});

host.addEventListener("dblclick", (e) => {
  const head = e.target.closest?.(".grid-zoom-head");
  if (!head || e.target.closest("button,select,input,a")) return;
  window.facetOverlay?.send({ type: "unzoom" });
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    e.preventDefault();
    window.facetOverlay?.send({ type: "unzoom" });
  }
});
