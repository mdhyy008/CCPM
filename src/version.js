import { invoke } from "@tauri-apps/api/core";
import "./contextmenu.js";

const esc = (s) =>
  String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

const $ = (id) => document.getElementById(id);
const icon = (name) => `<svg class="icon"><use href="#i-${name}" /></svg>`;

const timeFmt = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const state = {
  info: null,
  current: null,
  installed: new Set(),
  stable: null,
  latest: null,
  history: [],
  historyLoaded: false,
  filter: "",
  installing: null,
  available: new Map(),
  checking: new Set(),
};

let checkGen = 0;

let busy = false;
let toastTimer = 0;

function toast(message) {
  const el = $("toast");
  el.textContent = message;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 2600);
}

function fmtSize(n) {
  if (!n) return "—";
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
  if (n >= 1048576) return `${(n / 1048576).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${n} B`;
}

function fmtTime(ms) {
  if (!ms) return "";
  return timeFmt.format(new Date(ms));
}

function row(label, value, extra = "") {
  return `<div class="vrow"><span class="vrow-label">${label}</span>${value}${extra}</div>`;
}

/* ---------------- 自定义弹窗 ---------------- */

let dialogResolve = null;

function dialog({ title, text = "", okText = "确定", cancelText = "取消", showCancel = true, danger = false }) {
  return new Promise((resolve) => {
    dialogResolve = resolve;
    $("dialog-title").textContent = title;
    $("dialog-text").textContent = text;
    $("dialog-text").classList.toggle("hidden", !text);
    const ok = $("dialog-ok");
    ok.textContent = okText;
    ok.classList.toggle("danger", danger);
    const cancel = $("dialog-cancel");
    cancel.textContent = cancelText;
    cancel.classList.toggle("hidden", !showCancel);
    $("dialog-overlay").classList.remove("hidden");
    ok.focus();
  });
}

function closeDialog(result) {
  if (!dialogResolve) return;
  $("dialog-overlay").classList.add("hidden");
  const resolve = dialogResolve;
  dialogResolve = null;
  resolve(result);
}

$("dialog-ok").addEventListener("click", () => closeDialog(true));
$("dialog-cancel").addEventListener("click", () => closeDialog(false));
$("dialog-overlay").addEventListener("click", (e) => {
  if (e.target === $("dialog-overlay")) closeDialog(false);
});

/* ---------------- 渲染 ---------------- */

function renderLocal(info) {
  const card = $("installed-card");
  const sub = $("vsub");
  state.info = info;
  if (!info) {
    card.innerHTML = `<div class="empty-line">读取失败</div>`;
    sub.textContent = "—";
    return;
  }
  state.current = info.current || null;
  state.installed = new Set((info.versions || []).map((v) => v.version));
  sub.textContent = info.installed ? `Claude Code ${info.current || ""}` : "Claude Code 未安装";

  const rows = [];
  rows.push(
    row("状态", `<span class="vrow-value">${info.installed ? "已安装" : "未安装"}</span>`)
  );
  if (info.installed && info.path) {
    rows.push(
      row(
        "路径",
        `<span class="vrow-value mono dir-link" data-open-dir title="双击打开目录">${esc(info.path)}</span>`
      )
    );
  }
  for (const v of info.versions || []) {
    const actions = v.active
      ? `<span class="badge">使用中</span>`
      : `<button class="btn" data-switch="${esc(v.version)}">${icon("switch")}切换</button>
         <button class="btn danger" data-remove="${esc(v.version)}">${icon("trash")}删除</button>`;
    rows.push(`<div class="vrow">
      <span class="vrow-value big">${esc(v.version)}</span>
      <span class="vmeta">${fmtSize(v.size)}${v.mtime ? ` · ${fmtTime(v.mtime)}` : ""}</span>
      <span class="vrow-actions">${actions}</span>
    </div>`);
  }
  card.innerHTML = rows.join("");
}

function renderVersions() {
  const card = $("version-card");
  const tags = new Map();
  if (state.stable) tags.set(state.stable, ["稳定版"]);
  if (state.latest) {
    const list = tags.get(state.latest) || [];
    if (!list.includes("最新版")) list.push("最新版");
    tags.set(state.latest, list);
  }

  const pinned = [...tags.keys()];
  const seen = new Set(pinned);
  const list = [...pinned];
  for (const v of state.history) {
    if (!seen.has(v)) {
      seen.add(v);
      list.push(v);
    }
  }

  const q = state.filter.trim().toLowerCase();
  const filtered = q ? list.filter((v) => v.toLowerCase().includes(q)) : list;

  if (!filtered.length) {
    card.innerHTML = state.historyLoaded
      ? `<div class="empty-line">没有匹配的版本</div>`
      : `<div class="loading"><span class="loader"></span>加载中</div>`;
    return;
  }

  card.innerHTML = filtered
    .map((v) => {
      const badges = (tags.get(v) || []).map((t) => `<span class="badge">${t}</span>`).join("");
      let action;
      if (v === state.installing) {
        action = `<button class="btn primary" disabled><span class="loader"></span></button>`;
      } else if (v === state.current) {
        action = `<span class="badge">使用中</span>`;
      } else if (state.installed.has(v)) {
        action = `<button class="btn" data-switch="${esc(v)}">${icon("switch")}切换</button>`;
      } else {
        action = `<button class="btn primary" data-install="${esc(v)}">${icon("download")}安装</button>`;
      }
      const avail = state.available.get(v);
      const dot =
        avail === true
          ? `<span class="v-dot ok" title="可下载"></span>`
          : avail === false
            ? `<span class="v-dot bad" title="不可下载"></span>`
            : `<span class="v-dot checking" title="检测中"></span>`;
      return `<div class="vrow">
        ${dot}
        <span class="vrow-value big">${esc(v)}</span>
        <span class="vrow-tags">${badges}</span>
        <span class="vrow-actions">${action}</span>
      </div>`;
    })
    .join("");
}

async function loadLocal() {
  const info = await invoke("claude_local_info").catch(() => null);
  renderLocal(info);
  renderVersions();
}

async function loadRemote() {
  const remote = await invoke("claude_remote_versions").catch(() => null);
  state.stable = remote?.stable || null;
  state.latest = remote?.latest || null;
  renderVersions();
}

async function loadHistory() {
  const list = await invoke("claude_remote_history").catch(() => []);
  state.history = Array.isArray(list) ? list : [];
  state.historyLoaded = true;
  renderVersions();
}

function allVersions() {
  const set = new Set();
  if (state.stable) set.add(state.stable);
  if (state.latest) set.add(state.latest);
  for (const v of state.history) set.add(v);
  return [...set];
}

async function checkAvailability() {
  const gen = ++checkGen;
  state.checking.clear();
  const pending = allVersions().filter(
    (v) => !state.available.has(v) && !state.checking.has(v)
  );
  pending.forEach((v) => state.checking.add(v));
  if (pending.length) renderVersions();
  const CHUNK = 24;
  for (let i = 0; i < pending.length; i += CHUNK) {
    if (gen !== checkGen) break;
    const chunk = pending.slice(i, i + CHUNK);
    try {
      const res = await invoke("claude_check_versions", { versions: chunk });
      for (const [v, ok] of Object.entries(res || {})) {
        state.available.set(v, !!ok);
      }
    } catch {
      chunk.forEach((v) => state.available.set(v, false));
    }
    chunk.forEach((v) => state.checking.delete(v));
    if (gen === checkGen) renderVersions();
  }
}

async function refresh() {
  await Promise.all([loadLocal(), loadRemote(), loadHistory()]);
  checkAvailability();
}

/* ---------------- 操作 ---------------- */

async function installVersion(version) {
  if (busy) return;
  let dir = null;
  if (!state.info?.installed) {
    dir = await invoke("claude_choose_dir").catch(() => null);
    if (!dir) return;
    const ok = await dialog({
      title: "安装目录",
      text: dir,
      okText: "安装",
    });
    if (!ok) return;
  }
  busy = true;
  state.installing = version;
  renderVersions();
  try {
    const resolved = await invoke("claude_install_version", { version, dir });
    toast(`已安装 ${resolved}`);
    await loadLocal();
  } catch (err) {
    toast(String(err ?? err));
  } finally {
    state.installing = null;
    renderVersions();
    busy = false;
  }
}

async function switchVersion(version) {
  if (busy) return;
  busy = true;
  toast(`正在切换到 ${version}`);
  try {
    await invoke("claude_switch_version", { version });
    await loadLocal();
    await dialog({
      title: "切换完成",
      text: `已切换到 ${version}，已打开的 Claude Code 会话需要重新打开后才会使用新版本`,
      okText: "知道了",
      showCancel: false,
    });
  } catch (err) {
    toast(String(err ?? err));
  } finally {
    busy = false;
  }
}

async function removeVersion(version) {
  const ok = await dialog({
    title: "删除版本",
    text: `删除版本 ${version}？`,
    okText: "删除",
    danger: true,
  });
  if (!ok || busy) return;
  busy = true;
  toast(`正在删除 ${version}`);
  try {
    await invoke("claude_remove_version", { version });
    toast("已删除");
    await loadLocal();
  } catch (err) {
    toast(String(err ?? err));
  } finally {
    busy = false;
  }
}

$("installed-card").addEventListener("click", (e) => {
  const sw = e.target.closest("[data-switch]");
  if (sw) {
    switchVersion(sw.dataset.switch);
    return;
  }
  const rm = e.target.closest("[data-remove]");
  if (rm) removeVersion(rm.dataset.remove);
});

$("installed-card").addEventListener("dblclick", (e) => {
  if (e.target.closest("[data-open-dir]")) {
    invoke("claude_open_dir").catch((err) => toast(String(err ?? err)));
  }
});

$("version-card").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-install]");
  if (btn) {
    installVersion(btn.dataset.install);
    return;
  }
  const sw = e.target.closest("[data-switch]");
  if (sw) switchVersion(sw.dataset.switch);
});

$("version-search").addEventListener("input", (e) => {
  state.filter = e.target.value;
  renderVersions();
});

$("reload").addEventListener("click", async () => {
  const btn = $("reload");
  btn.classList.add("spinning");
  await refresh();
  setTimeout(() => btn.classList.remove("spinning"), 350);
});

refresh();
