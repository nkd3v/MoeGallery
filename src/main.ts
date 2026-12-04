import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { getCurrentWebview } from "@tauri-apps/api/webview";

interface ImageEntry {
  name: string;
  path: string;
  size: number;
}
interface FolderEntry {
  rel: string;
  path: string;
  images: ImageEntry[];
}
interface Item extends ImageEntry {
  folder: string; // relative folder path
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const openBtn = $<HTMLButtonElement>("open-btn");
const pathInput = $<HTMLInputElement>("path-input");
const filterInput = $<HTMLInputElement>("filter-input");
const sizeSlider = $<HTMLInputElement>("size-slider");
const statusEl = $("status");
const sidebar = $("sidebar");
const gallery = $("gallery");
const viewer = $("viewer");
const viewerStage = $("viewer-stage");
const viewerImg = $<HTMLImageElement>("viewer-img");
const viewerInfo = $("viewer-info");
const viewerFit = $<HTMLButtonElement>("viewer-fit");

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const thumbUrl = (p: string) => convertFileSrc(p, "thumb");
const fullUrl = (p: string) => convertFileSrc(p, "full");

let root = "";
let folders: FolderEntry[] = [];
let visible: Item[] = []; // flat list in display order, used by the viewer
let sections: { rel: string; el: HTMLElement }[] = [];
let viewerIndex = -1;
let fitMode = true;

// ---------- lazy thumbnail loading ----------
const lazy = new IntersectionObserver(
  (entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      const img = e.target as HTMLImageElement;
      img.src = img.dataset.src!;
      lazy.unobserve(img);
    }
  },
  { root: gallery, rootMargin: "1200px 0px" },
);

// ---------- loading a folder ----------
async function loadFolder(path: string) {
  path = path.trim().replace(/^"|"$/g, "");
  if (!path) return;
  statusEl.textContent = "Scanning…";
  const t0 = performance.now();
  try {
    const result = await invoke<FolderEntry[]>("scan_folder", { root: path });
    for (const f of result) f.images.sort((a, b) => collator.compare(a.name, b.name));
    result.sort((a, b) => collator.compare(a.rel, b.rel));
    root = path;
    folders = result;
    pathInput.value = path;
    localStorage.setItem("lastFolder", path);
    render();
    gallery.scrollTop = 0;
    const total = folders.reduce((n, f) => n + f.images.length, 0);
    statusEl.textContent = `${total.toLocaleString()} images · ${folders.length} folders · ${Math.round(performance.now() - t0)} ms`;
  } catch (err) {
    statusEl.textContent = String(err);
  }
}

// ---------- rendering ----------
function render() {
  lazy.disconnect();
  const q = filterInput.value.trim().toLowerCase();
  visible = [];
  sections = [];
  const frag = document.createDocumentFragment();

  for (const f of folders) {
    const folderMatch = q !== "" && f.rel.toLowerCase().includes(q);
    const imgs = q && !folderMatch ? f.images.filter((i) => i.name.toLowerCase().includes(q)) : f.images;
    if (imgs.length === 0) continue;

    const section = document.createElement("section");
    section.className = "folder";
    section.dataset.rel = f.rel;
    const h = document.createElement("h2");
    h.innerHTML = `<span class="folder-name"></span><span class="count">${imgs.length}</span>`;
    h.querySelector(".folder-name")!.textContent = f.rel || "(root)";
    h.title = f.path;
    section.appendChild(h);

    const grid = document.createElement("div");
    grid.className = "grid";
    for (const img of imgs) {
      const idx = visible.length;
      visible.push({ ...img, folder: f.rel });
      const tile = document.createElement("div");
      tile.className = "tile";
      tile.dataset.idx = String(idx);
      tile.title = `${img.name}\n${formatSize(img.size)}`;
      const el = document.createElement("img");
      el.decoding = "async";
      el.draggable = false;
      el.dataset.src = thumbUrl(img.path);
      lazy.observe(el);
      const name = document.createElement("span");
      name.className = "name";
      name.textContent = img.name;
      tile.append(el, name);
      grid.appendChild(tile);
    }
    section.appendChild(grid);
    frag.appendChild(section);
    sections.push({ rel: f.rel, el: section });
  }

  gallery.replaceChildren(frag);
  if (visible.length === 0) {
    gallery.innerHTML = `<div id="empty"><p>${folders.length ? "No images match the filter." : "No images found in this folder."}</p></div>`;
  }
  renderSidebar();
}

function renderSidebar() {
  const shown = new Set(sections.map((s) => s.rel));
  // Include ancestor folders (even without images) so the tree reads naturally.
  const all = new Set<string>();
  for (const rel of shown) {
    if (rel === "") { all.add(""); continue; }
    const parts = rel.split("/");
    for (let i = 1; i <= parts.length; i++) all.add(parts.slice(0, i).join("/"));
  }
  const sorted = [...all].sort((a, b) => collator.compare(a, b));
  const counts = new Map<string, number>();
  for (const v of visible) {
    // count images under each ancestor, recursively
    const parts = v.folder ? v.folder.split("/") : [];
    for (let i = 0; i <= parts.length; i++) {
      const key = parts.slice(0, i).join("/");
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }

  const frag = document.createDocumentFragment();
  const rootItem = document.createElement("a");
  rootItem.className = "tree-item root";
  rootItem.dataset.rel = "";
  rootItem.innerHTML = `<span class="label"></span><span class="count">${counts.get("") ?? 0}</span>`;
  rootItem.querySelector(".label")!.textContent = root.split(/[\\/]/).filter(Boolean).pop() ?? root;
  frag.appendChild(rootItem);
  for (const rel of sorted) {
    if (rel === "") continue;
    const depth = rel.split("/").length;
    const a = document.createElement("a");
    a.className = "tree-item" + (shown.has(rel) ? "" : " ancestor");
    a.dataset.rel = rel;
    a.style.paddingLeft = `${8 + depth * 14}px`;
    a.innerHTML = `<span class="label"></span><span class="count">${counts.get(rel) ?? 0}</span>`;
    a.querySelector(".label")!.textContent = rel.split("/").pop()!;
    a.title = rel;
    frag.appendChild(a);
  }
  sidebar.replaceChildren(frag);
  updateActiveSection();
}

sidebar.addEventListener("click", (e) => {
  const item = (e.target as HTMLElement).closest<HTMLElement>(".tree-item");
  if (!item) return;
  const rel = item.dataset.rel!;
  const target = rel === "" ? sections[0] : sections.find((s) => s.rel === rel || s.rel.startsWith(rel + "/"));
  if (target) gallery.scrollTo({ top: target.el.offsetTop, behavior: "auto" });
});

// Highlight the folder currently at the top of the gallery.
let scrollPending = false;
gallery.addEventListener("scroll", () => {
  if (scrollPending) return;
  scrollPending = true;
  requestAnimationFrame(() => {
    scrollPending = false;
    updateActiveSection();
  });
});
function updateActiveSection() {
  const top = gallery.scrollTop + 8;
  let current = sections[0]?.rel;
  for (const s of sections) {
    if (s.el.offsetTop <= top) current = s.rel;
    else break;
  }
  for (const a of sidebar.querySelectorAll<HTMLElement>(".tree-item.active")) a.classList.remove("active");
  if (current === undefined) return;
  const active = sidebar.querySelector<HTMLElement>(`.tree-item[data-rel="${CSS.escape(current)}"]`);
  if (active) {
    active.classList.add("active");
    const r = active.getBoundingClientRect();
    const sr = sidebar.getBoundingClientRect();
    if (r.top < sr.top || r.bottom > sr.bottom) active.scrollIntoView({ block: "nearest" });
  }
}

gallery.addEventListener("click", (e) => {
  const tile = (e.target as HTMLElement).closest<HTMLElement>(".tile");
  if (tile) openViewer(Number(tile.dataset.idx));
});

// ---------- viewer ----------
function openViewer(idx: number) {
  if (visible.length === 0) return;
  viewerIndex = (idx + visible.length) % visible.length;
  const item = visible[viewerIndex];
  viewer.hidden = false;
  viewerImg.src = fullUrl(item.path);
  viewerStage.scrollTo(0, 0);
  updateViewerInfo();
  // Preload neighbours for instant left/right navigation.
  for (const d of [1, -1, 2]) {
    const n = visible[(viewerIndex + d + visible.length) % visible.length];
    new Image().src = fullUrl(n.path);
  }
}

function updateViewerInfo() {
  const item = visible[viewerIndex];
  if (!item) return;
  const dims = viewerImg.naturalWidth ? ` · ${viewerImg.naturalWidth}×${viewerImg.naturalHeight}` : "";
  viewerInfo.textContent = `${viewerIndex + 1} / ${visible.length} · ${item.folder ? item.folder + "/" : ""}${item.name}${dims} · ${formatSize(item.size)}`;
  applyFit();
}

function applyFit() {
  viewer.classList.toggle("actual", !fitMode);
  viewerFit.textContent = fitMode ? "Fit" : "100%";
  const { naturalWidth: w, naturalHeight: h } = viewerImg;
  const scale = w && h ? Math.min(viewerStage.clientWidth / w, viewerStage.clientHeight / h) : 1;
  // Keep pixel art crisp when it is enlarged a lot.
  viewerImg.classList.toggle("pixelated", fitMode && scale >= 2);
}

viewerImg.addEventListener("load", updateViewerInfo);
viewerImg.addEventListener("click", () => {
  fitMode = !fitMode;
  applyFit();
});

function closeViewer() {
  viewer.hidden = true;
  viewerImg.removeAttribute("src");
  const tile = gallery.querySelector<HTMLElement>(`.tile[data-idx="${viewerIndex}"]`);
  tile?.scrollIntoView({ block: "nearest" });
  tile?.classList.add("last-viewed");
  setTimeout(() => tile?.classList.remove("last-viewed"), 1200);
}

$("viewer-prev").addEventListener("click", () => openViewer(viewerIndex - 1));
$("viewer-next").addEventListener("click", () => openViewer(viewerIndex + 1));
$("viewer-close").addEventListener("click", closeViewer);
viewerFit.addEventListener("click", () => {
  fitMode = !fitMode;
  applyFit();
});
$("viewer-reveal").addEventListener("click", () => {
  const item = visible[viewerIndex];
  if (item) revealItemInDir(item.path);
});
viewerStage.addEventListener("click", (e) => {
  if (e.target === viewerStage) closeViewer();
});
viewer.addEventListener("wheel", (e) => {
  if (!fitMode || e.ctrlKey) return;
  e.preventDefault();
  openViewer(viewerIndex + (e.deltaY > 0 ? 1 : -1));
}, { passive: false });

// ---------- toolbar ----------
openBtn.addEventListener("click", pickFolder);
async function pickFolder() {
  const dir = await open({ directory: true, defaultPath: root || undefined });
  if (typeof dir === "string") loadFolder(dir);
}
pathInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") loadFolder(pathInput.value);
});

let filterTimer = 0;
filterInput.addEventListener("input", () => {
  clearTimeout(filterTimer);
  filterTimer = window.setTimeout(render, 150);
});

function setThumbSize(px: number) {
  px = Math.max(64, Math.min(320, px));
  sizeSlider.value = String(px);
  document.documentElement.style.setProperty("--thumb", `${px}px`);
  localStorage.setItem("thumbSize", String(px));
}
sizeSlider.addEventListener("input", () => setThumbSize(Number(sizeSlider.value)));
gallery.addEventListener("wheel", (e) => {
  if (!e.ctrlKey) return;
  e.preventDefault();
  setThumbSize(Number(sizeSlider.value) + (e.deltaY < 0 ? 16 : -16));
}, { passive: false });

document.addEventListener("keydown", (e) => {
  if (!viewer.hidden) {
    switch (e.key) {
      case "Escape": closeViewer(); break;
      case "ArrowRight": case "ArrowDown": case "PageDown": case " ": openViewer(viewerIndex + 1); break;
      case "ArrowLeft": case "ArrowUp": case "PageUp": case "Backspace": openViewer(viewerIndex - 1); break;
      case "Home": openViewer(0); break;
      case "End": openViewer(visible.length - 1); break;
      case "f": case "F": fitMode = !fitMode; applyFit(); break;
      default: return;
    }
    e.preventDefault();
    return;
  }
  if (e.ctrlKey && e.key.toLowerCase() === "o") { e.preventDefault(); pickFolder(); }
  else if (e.ctrlKey && e.key.toLowerCase() === "f") { e.preventDefault(); filterInput.focus(); filterInput.select(); }
  else if (e.key === "Escape" && document.activeElement === filterInput) { filterInput.value = ""; render(); filterInput.blur(); }
});

window.addEventListener("resize", () => { if (!viewer.hidden) applyFit(); });

// Drop a folder onto the window to open it.
getCurrentWebview().onDragDropEvent((event) => {
  const p = event.payload;
  if (p.type === "enter" || p.type === "over") document.body.classList.add("dragging");
  else document.body.classList.remove("dragging");
  if (p.type === "drop" && p.paths.length) loadFolder(p.paths[0]);
});

function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// ---------- startup ----------
setThumbSize(Number(localStorage.getItem("thumbSize") ?? 160));
(async () => {
  const arg = await invoke<string | null>("initial_path");
  const start = arg ?? localStorage.getItem("lastFolder");
  if (start) loadFolder(start);
})();
