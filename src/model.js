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

const state = {
  model: "",
  fastModel: "",
  baseUrl: "",
  hasToken: false,
  lastUsed: "",
  profiles: [],
  activeId: "",
  editingId: "",
  settings: { env: {} },
  models: [],
};

const MANAGED_ENV_KEYS = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
];

let busy = false;
let toastTimer = 0;
let tokenVisible = false;
let previewEditing = false;
let modelTarget = "f-model";
let fetchingModels = false;

function toast(message) {
  const el = $("toast");
  el.textContent = message;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 2600);
}

function initial(name) {
  const s = String(name || "").trim();
  return s ? s[0].toUpperCase() : "C";
}

/* ---------------- 自绘确认弹窗 ---------------- */

let dialogResolve = null;

function dialog({ title, text = "", okText = "确定" }) {
  return new Promise((resolve) => {
    dialogResolve = resolve;
    $("dialog-title").textContent = title;
    $("dialog-text").textContent = text;
    $("dialog-ok").textContent = okText;
    $("dialog-overlay").classList.remove("hidden");
    $("dialog-ok").focus();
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

/* ---------------- 列表 ---------------- */

function renderSub() {
  const active = state.profiles.find((p) => p.id === state.activeId);
  $("vsub").textContent =
    active && active.id !== "__current__"
      ? `当前 ${active.name}`
      : state.model
        ? `当前模型 ${state.model}`
        : "未配置模型";
}

function renderProfiles() {
  const card = $("profiles-card");
  if (!state.profiles.length) {
    card.innerHTML = `<div class="empty-line">还没有保存的供应商</div>`;
    return;
  }
  card.innerHTML = state.profiles
    .map((p) => {
      const current = p.id === "__current__";
      const active = p.id === state.activeId;
      const detail = [p.model, p.base_url].filter(Boolean).map(esc).join(" · ");
      return `<div class="profile-card${active ? " active" : ""}" data-id="${esc(p.id)}">
        <span class="avatar">${esc(initial(p.name))}</span>
        <div class="profile-info">
          <div class="profile-name">${esc(p.name)}${active ? `<span class="badge">使用中</span>` : ""}</div>
          ${detail ? `<div class="profile-detail mono" title="${esc(detail)}">${detail}</div>` : ""}
          ${p.remark ? `<div class="profile-remark" title="${esc(p.remark)}">${esc(p.remark)}</div>` : ""}
        </div>
        <div class="profile-actions">
          ${active || current ? "" : `<button class="btn" data-apply="${esc(p.id)}">${icon("switch")}切换</button>`}
          <button class="icon-btn small" data-copy="${esc(p.id)}" title="复制">${icon("copy")}</button>
          ${current ? "" : `<button class="icon-btn small" data-edit="${esc(p.id)}" title="编辑">${icon("edit")}</button>
          <button class="icon-btn small danger" data-del="${esc(p.id)}" title="删除">${icon("trash")}</button>`}
        </div>
      </div>`;
    })
    .join("");
}

async function load() {
  try {
    const res = await invoke("model_state");
    state.model = res.model || "";
    state.fastModel = res.fast_model || "";
    state.baseUrl = res.base_url || "";
    state.hasToken = !!res.has_token;
    state.lastUsed = res.last_used || "";
    state.profiles = res.profiles || [];
    state.activeId = res.active_id || "";
    state.settings = res.settings || { env: {} };
    renderSub();
    renderProfiles();
  } catch (err) {
    toast(String(err ?? err));
  }
}

/* ---------------- 编辑 ---------------- */

function setView(view) {
  const editing = view === "editor";
  $("list-view").classList.toggle("hidden", editing);
  $("editor-view").classList.toggle("hidden", !editing);
  $("editor-footer").classList.toggle("hidden", !editing);
  $("back").classList.toggle("hidden", !editing);
  $("brand-mark").classList.toggle("hidden", editing);
  $("reload").classList.toggle("hidden", editing);
  $("vsub").classList.toggle("hidden", editing);
  $("page-title").textContent = editing
    ? state.editingId
      ? "编辑供应商"
      : "新增供应商"
    : "模型管理";
}

function setTokenVisible(visible) {
  tokenVisible = visible;
  $("f-token").type = visible ? "text" : "password";
  $("toggle-token").title = visible ? "隐藏" : "显示";
  $("toggle-token")
    .querySelector("use")
    .setAttribute("href", visible ? "#i-eye-off" : "#i-eye");
}

function updateAvatar() {
  $("f-avatar").textContent = initial($("f-name").value);
}

function previewEnv() {
  const model = $("f-model").value.trim();
  const fast = $("f-fast-model").value.trim() || model;
  const sonnet = $("f-sonnet").value.trim() || fast;
  const opus = $("f-opus").value.trim() || fast;
  const env = {};
  const baseUrl = $("f-base-url").value.trim();
  const token = $("f-token").value.trim();
  if (baseUrl) env.ANTHROPIC_BASE_URL = baseUrl;
  if (token) env.ANTHROPIC_AUTH_TOKEN = token;
  if (model) {
    env.ANTHROPIC_MODEL = model;
    env.ANTHROPIC_DEFAULT_HAIKU_MODEL = fast;
    env.ANTHROPIC_DEFAULT_SONNET_MODEL = sonnet;
    env.ANTHROPIC_DEFAULT_OPUS_MODEL = opus;
  }
  return env;
}

function renderPreview() {
  let base;
  try {
    base = JSON.parse(JSON.stringify(state.settings || {}));
  } catch {
    base = {};
  }
  if (!base.env || typeof base.env !== "object" || Array.isArray(base.env)) {
    base.env = {};
  }
  for (const key of MANAGED_ENV_KEYS) delete base.env[key];
  Object.assign(base.env, previewEnv());
  $("config-preview").textContent = JSON.stringify(base, null, 2);
}

function resetPreviewEditor() {
  previewEditing = false;
  $("config-editor").classList.add("hidden");
  $("config-preview").classList.remove("hidden");
  $("preview-edit").classList.remove("hidden");
}

function renderPicker() {
  const q = $("picker-filter").value.trim().toLowerCase();
  const list = state.models.filter((m) => m.toLowerCase().includes(q));
  $("picker-list").innerHTML = list.length
    ? list
        .map(
          (m) =>
            `<button class="picker-item" type="button" data-model="${esc(m)}">${esc(m)}</button>`
        )
        .join("")
    : `<div class="empty-line">没有匹配的模型</div>`;
}

function hidePicker() {
  $("model-picker").classList.add("hidden");
}

async function fetchModels() {
  if (fetchingModels) return;
  const baseUrl = $("f-base-url").value.trim();
  const token = $("f-token").value.trim();
  if (!baseUrl) {
    toast("请填写请求地址");
    return;
  }
  if (!token) {
    toast("请填写 API Key");
    return;
  }
  fetchingModels = true;
  const btn = $("fetch-models");
  btn.disabled = true;
  btn.innerHTML = `<span class="loader"></span>获取中`;
  try {
    const list = await invoke("model_fetch_models", { baseUrl, token });
    if (!list || !list.length) {
      toast("没有获取到模型");
      return;
    }
    state.models = list;
    $("picker-filter").value = "";
    renderPicker();
    $("model-picker").classList.remove("hidden");
    $("picker-filter").focus();
  } catch (err) {
    toast(String(err ?? err));
  } finally {
    fetchingModels = false;
    btn.disabled = false;
    btn.innerHTML = `${icon("download")}获取模型列表`;
  }
}

function showEditor(profile) {
  state.editingId = profile ? profile.id : "";
  $("f-name").value = profile?.name || "";
  $("f-remark").value = profile?.remark || "";
  $("f-base-url").value = profile?.base_url || "";
  $("f-token").value = profile?.auth_token || "";
  $("f-model").value = profile?.model || "";
  $("f-sonnet").value = profile?.sonnet_model || "";
  $("f-opus").value = profile?.opus_model || "";
  $("f-fast-model").value = profile?.fast_model || "";
  $("advanced").open = Boolean(
    $("f-sonnet").value || $("f-opus").value || $("f-fast-model").value
  );
  $("edit-status").classList.toggle(
    "hidden",
    !profile || profile.id !== state.activeId
  );
  setTokenVisible(false);
  resetPreviewEditor();
  hidePicker();
  setView("editor");
  updateAvatar();
  renderPreview();
  $("f-name").focus();
}

function hideEditor() {
  state.editingId = "";
  setView("list");
}

async function run(message, action, done = "已完成") {
  if (busy) return;
  busy = true;
  toast(message);
  try {
    await action();
    await load();
    toast(done);
  } catch (err) {
    toast(String(err ?? err));
  } finally {
    busy = false;
  }
}

const asStr = (v) =>
  typeof v === "string" ? v : v == null ? "" : String(v);

async function save() {
  if (busy) return;
  let settings = null;
  if (previewEditing) {
    try {
      settings = JSON.parse($("config-editor").value.trim() || "{}");
    } catch {
      toast("JSON 格式错误");
      return;
    }
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
      toast("JSON 格式错误");
      return;
    }
    const env =
      settings.env &&
      typeof settings.env === "object" &&
      !Array.isArray(settings.env)
        ? settings.env
        : {};
    $("f-base-url").value = asStr(env.ANTHROPIC_BASE_URL);
    $("f-token").value = asStr(env.ANTHROPIC_AUTH_TOKEN);
    $("f-model").value = asStr(env.ANTHROPIC_MODEL);
    $("f-sonnet").value = asStr(env.ANTHROPIC_DEFAULT_SONNET_MODEL);
    $("f-opus").value = asStr(env.ANTHROPIC_DEFAULT_OPUS_MODEL);
    $("f-fast-model").value = asStr(env.ANTHROPIC_DEFAULT_HAIKU_MODEL);
  }
  const profile = {
    id: state.editingId,
    name: $("f-name").value,
    remark: $("f-remark").value,
    base_url: $("f-base-url").value,
    auth_token: $("f-token").value,
    model: $("f-model").value,
    sonnet_model: $("f-sonnet").value,
    opus_model: $("f-opus").value,
    fast_model: $("f-fast-model").value,
  };
  if (!profile.name.trim()) {
    toast("请填写名称");
    return;
  }
  if (!profile.model.trim()) {
    toast("请填写模型");
    return;
  }
  busy = true;
  try {
    await invoke("model_save_profile", { profile, settings });
    hideEditor();
    await load();
    toast("已保存");
  } catch (err) {
    toast(String(err ?? err));
  } finally {
    busy = false;
  }
}

function applyProfile(id) {
  run("正在切换", () => invoke("model_apply_profile", { id }), "已切换");
}

function copyProfile(p) {
  run(
    "正在复制",
    () =>
      invoke("model_save_profile", {
        profile: {
          id: "",
          name: `${p.name} 副本`,
          remark: p.remark,
          base_url: p.base_url,
          auth_token: p.auth_token,
          model: p.model,
          sonnet_model: p.sonnet_model,
          opus_model: p.opus_model,
          fast_model: p.fast_model,
        },
        settings: null,
      }),
    "已复制"
  );
}

async function deleteProfile(id) {
  const stored = state.profiles.filter((x) => x.id !== "__current__");
  if (stored.length <= 1) {
    toast("至少保留一个供应商");
    return;
  }
  const p = state.profiles.find((x) => x.id === id);
  const ok = await dialog({
    title: "删除供应商",
    text: `删除「${p?.name || id}」？`,
    okText: "删除",
  });
  if (!ok || busy) return;
  await run("正在删除", () => invoke("model_delete_profile", { id }), "已删除");
}

/* ---------------- 事件 ---------------- */

$("profiles-card").addEventListener("click", (e) => {
  const apply = e.target.closest("[data-apply]");
  if (apply) {
    applyProfile(apply.dataset.apply);
    return;
  }
  const copy = e.target.closest("[data-copy]");
  if (copy) {
    const p = state.profiles.find((x) => x.id === copy.dataset.copy);
    if (p) copyProfile(p);
    return;
  }
  const edit = e.target.closest("[data-edit]");
  if (edit) {
    const p = state.profiles.find((x) => x.id === edit.dataset.edit);
    if (p) showEditor(p);
    return;
  }
  const del = e.target.closest("[data-del]");
  if (del) {
    deleteProfile(del.dataset.del);
    return;
  }
});

$("profiles-card").addEventListener("dblclick", (e) => {
  if (e.target.closest("button")) return;
  const card = e.target.closest(".profile-card");
  if (!card) return;
  const p = state.profiles.find((x) => x.id === card.dataset.id);
  if (p && p.id !== "__current__") showEditor(p);
});

$("add-profile").addEventListener("click", () => showEditor(null));
$("back").addEventListener("click", hideEditor);
$("f-cancel").addEventListener("click", hideEditor);
$("f-save").addEventListener("click", save);
$("toggle-token").addEventListener("click", () => setTokenVisible(!tokenVisible));
$("fetch-models").addEventListener("click", fetchModels);
$("preview-edit").addEventListener("click", () => {
  $("config-editor").value = $("config-preview").textContent;
  $("config-editor").classList.remove("hidden");
  $("config-preview").classList.add("hidden");
  $("preview-edit").classList.add("hidden");
  previewEditing = true;
  $("config-editor").focus();
});

$("picker-filter").addEventListener("input", renderPicker);
$("picker-cancel").addEventListener("click", hidePicker);
$("model-picker").addEventListener("click", (e) => {
  if (e.target === $("model-picker")) hidePicker();
});
$("picker-list").addEventListener("click", (e) => {
  const item = e.target.closest("[data-model]");
  if (!item) return;
  $(modelTarget).value = item.dataset.model;
  hidePicker();
  renderPreview();
});

$("f-name").addEventListener("input", () => {
  updateAvatar();
  renderPreview();
});

for (const id of [
  "f-remark",
  "f-base-url",
  "f-token",
  "f-model",
  "f-sonnet",
  "f-opus",
  "f-fast-model",
]) {
  $(id).addEventListener("input", renderPreview);
}

for (const id of ["f-model", "f-sonnet", "f-opus", "f-fast-model"]) {
  $(id).addEventListener("focus", () => {
    modelTarget = id;
  });
}

$("reload").addEventListener("click", async () => {
  const btn = $("reload");
  btn.classList.add("spinning");
  await load();
  setTimeout(() => btn.classList.remove("spinning"), 350);
});

load();
