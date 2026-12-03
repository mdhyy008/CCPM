import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { marked } from "marked";
import { isEditable } from "./contextmenu.js";

const esc = (s) =>
  String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

const renderer = {
  html(token) {
    return esc(token.text ?? "");
  },
  link(token) {
    const body = this.parser.parseInline(token.tokens || []);
    const href = token.href || "";
    if (!/^(https?:\/\/|mailto:)/i.test(href)) return body;
    return `<a href="${esc(href)}" rel="noreferrer">${body}</a>`;
  },
};

marked.use({ breaks: true, gfm: true, renderer });

const state = {
  groups: [],
  rootMissing: false,
  tokenDays: {},
  loading: true,
  error: "",
  query: "",
  open: new Set(),
  view: "list",
  detail: null,
  listScroll: 0,
  resCounts: null,
  resKind: "",
  resItems: [],
  resLoading: false,
  resError: "",
  claude: null,
};

const main = document.getElementById("main");
const statsPanel = document.getElementById("stats");
const searchInput = document.getElementById("search");
const searchClear = document.getElementById("search-clear");
const refreshBtn = document.getElementById("refresh");
const aboutBtn = document.getElementById("about-btn");
const aboutOverlay = document.getElementById("about-overlay");
const aboutClose = document.getElementById("about-close");
const toastEl = document.getElementById("toast");

let toastTimer = 0;
function showToast(message) {
  toastEl.textContent = message;
  toastEl.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.add("hidden"), 2400);
}

const dateFmt = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const dateTimeFmt = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});
const rtf = new Intl.RelativeTimeFormat("zh-CN", { numeric: "auto" });
const IDLE_THRESHOLD_MS = 10 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const dayKeyFmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const mdFmt = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  month: "numeric",
  day: "numeric",
});

function dayKey(ms) {
  return dayKeyFmt.format(new Date(ms));
}

function todayStartMs() {
  const [y, m, d] = dayKey(Date.now()).split("-").map(Number);
  return Date.UTC(y, m - 1, d) - 8 * 3600 * 1000;
}

function fmtDate(ms) {
  if (!ms) return "";
  return dateFmt.format(new Date(ms));
}

function fmtDateTime(raw) {
  if (!raw) return "";
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return "";
  return dateTimeFmt.format(d);
}

function relTime(ms) {
  if (!ms) return "";
  const diff = Date.now() - ms;
  const abs = Math.abs(diff);
  if (abs < 45_000) return "刚刚";
  if (abs < 3_600_000) return rtf.format(-Math.round(diff / 60_000), "minute");
  if (abs < 86_400_000) return rtf.format(-Math.round(diff / 3_600_000), "hour");
  if (abs < 7 * 86_400_000) return rtf.format(-Math.round(diff / 86_400_000), "day");
  return fmtDate(ms);
}

const el = (tag, className, html) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (html != null) node.innerHTML = html;
  return node;
};

const icon = (name, cls = "icon") =>
  `<svg class="${cls}"><use href="#i-${name}" /></svg>`;

/* ---------------- 统计面板 ---------------- */

function renderStats() {
  const statsEl = document.getElementById("stats");
  if (state.view === "detail" && state.detail) {
    statsEl.innerHTML = detailStatsHtml(state.detail);
    return;
  }
  statsEl.innerHTML = globalStatsHtml();
}

function resCardHtml(kind, label, iconName) {
  const count = state.resCounts ? state.resCounts[kind] : null;
  return `
    <button class="res-card" data-resource="${kind}">
      ${icon(iconName, "res-icon")}
      <span class="res-count">${count == null ? "—" : count}</span>
      <span class="res-label">${label}</span>
    </button>`;
}

function globalStatsHtml() {
  const groups = state.groups;
  const sessions = groups.flatMap((g) => g.sessions);

  const totalProjects = groups.length;
  const totalSessions = sessions.length;
  const totalMessages = sessions.reduce((sum, s) => sum + (s.message_count || 0), 0);

  const start = todayStartMs();

  const tokenDays = state.tokenDays || {};
  const days = [];
  for (let i = 13; i >= 0; i--) {
    const ms = start - i * DAY_MS;
    days.push({ ms, tokens: tokenDays[dayKey(ms)] || 0 });
  }
  const maxTokens = Math.max(1, ...days.map((d) => d.tokens));
  const peakIdx = days.findIndex((d) => d.tokens > 0 && d.tokens === maxTokens);

  const bars = days
    .map((d, i) => {
      const height =
        d.tokens === 0 ? 2 : Math.max(6, Math.round((d.tokens / maxTokens) * 84));
      const today = i === days.length - 1;
      const cls =
        d.tokens === 0 ? "chart-bar zero" : today ? "chart-bar today" : "chart-bar has-value";
      const peak =
        i === peakIdx ? `<span class="chart-peak">${esc(fmtTokens(d.tokens))}</span>` : "";
      return `<div class="chart-col" title="${esc(mdFmt.format(new Date(d.ms)))} · ${esc(fmtTokens(d.tokens))} Token">
        ${peak}<div class="${cls}" style="height:${height}%"></div>
      </div>`;
    })
    .join("");

  const cutoffKey = dayKey(start - 29 * DAY_MS);
  const rank = [];
  for (const g of groups) {
    let sum = 0;
    for (const s of g.sessions) {
      const td = s.token_days || {};
      for (const [k, v] of Object.entries(td)) {
        if (k >= cutoffKey) sum += v || 0;
      }
    }
    if (sum > 0) rank.push({ name: g.name, tokens: sum });
  }
  rank.sort((a, b) => b.tokens - a.tokens);
  const top = rank.slice(0, 5);

  let html = `
    <div class="stats-title serif">汇总</div>
    <div class="stat-card">
      <div class="stat-row"><span>项目</span><b>${totalProjects}</b></div>
      <div class="stat-row"><span>会话</span><b>${totalSessions}</b></div>
      <div class="stat-row"><span>消息</span><b>${totalMessages}</b></div>
    </div>
    <div class="stats-title serif">MCP · Skill · 记忆</div>
    <div class="res-cards">
      ${resCardHtml("mcp", "MCP", "plug")}
      ${resCardHtml("skill", "Skill", "sparkle")}
      ${resCardHtml("memory", "记忆", "book")}
    </div>
    <div class="stats-title serif">近 14 天 Token</div>
    <div class="chart-card">
      <div class="chart">${bars}</div>
      <div class="chart-axis">
        <span>${esc(mdFmt.format(new Date(days[0].ms)))}</span>
        <span>今天</span>
      </div>
    </div>
    <div class="stats-title serif">近 30 天 Token 排行</div>`;

  if (top.length) {
    html += `<div class="rank-card">${top
      .map(
        (r, i) => `
        <div class="rank-row" title="${esc(r.name)}">
          <span class="rank-idx">${i + 1}</span>
          <span class="rank-name">${esc(r.name)}</span>
          <span class="rank-count">${esc(fmtTokens(r.tokens))}</span>
        </div>`
      )
      .join("")}</div>`;
  } else {
    html += `<div class="stats-empty">近 30 天没有 Token 消耗</div>`;
  }

  return html;
}

function runningTools(items) {
  const out = [];
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind === "user") break;
    if (it.kind === "tool" && it.tool && it.tool.result == null) {
      out.unshift(it.tool);
    }
  }
  return out;
}

function remoteHref(remote) {
  if (!remote) return "";
  if (/^https?:\/\//i.test(remote)) return remote.replace(/\.git$/, "");
  let m = remote.match(/^git@([^:]+):(.+)$/);
  if (m) return `https://${m[1]}/${m[2].replace(/\.git$/, "")}`;
  m = remote.match(/^ssh:\/\/git@([^/]+)\/(.+)$/);
  if (m) return `https://${m[1]}/${m[2].replace(/\.git$/, "")}`;
  return "";
}

function gitCardHtml(g) {
  if (!g) return "";
  const commitTime = g.commit_time
    ? fmtDateTime(new Date(g.commit_time).toISOString())
    : "";
  const commitTitle = [g.commit_subject, commitTime].filter(Boolean).join(" · ");
  const total = g.staged + g.modified + g.untracked;
  const breakdown = `暂存 ${g.staged} · 修改 ${g.modified} · 未跟踪 ${g.untracked}`;
  const rows = [
    `<div class="stat-row"><span>分支</span><b class="stat-text">${esc(g.branch || "—")}</b></div>`,
    `<div class="stat-row"><span>未提交</span><b title="${esc(breakdown)}">${total}</b></div>`,
  ];
  if (g.commit_hash) {
    rows.push(
      `<div class="stat-row stack"><span>最近提交</span><b class="stat-text" title="${esc(commitTitle)}">${esc(g.commit_hash)} ${esc(g.commit_subject)}</b></div>`
    );
  }
  if (g.remote) {
    const href = remoteHref(g.remote);
    const value = href
      ? `<a class="stat-text ext-link" href="${esc(href)}" title="${esc(g.remote)}">${esc(g.remote)}</a>`
      : `<b class="stat-text" title="${esc(g.remote)}">${esc(g.remote)}</b>`;
    rows.push(`<div class="stat-row stack"><span>远程</span>${value}</div>`);
  }
  return `<div class="stats-title serif">Git</div><div class="stat-card">${rows.join("")}</div>`;
}

function detailStatsHtml(d) {
  const loaded = !d.loading && !d.error && Array.isArray(d.items);
  const items = loaded ? d.items : [];
  const count = (kind) => items.filter((i) => i.kind === kind).length;
  const userCount = count("user");
  const assistantCount = count("assistant");
  const toolCount = count("tool");
  const firstTs = items.find((i) => i.ts)?.ts || "";
  const started = d.startedAt
    ? fmtDateTime(new Date(d.startedAt).toISOString())
    : firstTs
      ? fmtDateTime(firstTs)
      : "—";
  const last = d.lastActivity
    ? fmtDateTime(new Date(d.lastActivity).toISOString())
    : "—";
  const shortId = d.id ? d.id.slice(0, 8) : "";
  const num = (v) => (loaded ? v : "—");

  return `
    <div class="stats-title serif">会话信息</div>
    <div class="stat-card">
      <div class="stat-row"><span>项目</span><b class="stat-text" title="${esc(d.projectPath)}">${esc(d.projectName || "—")}</b></div>
      <div class="stat-row"><span>分支</span><b class="stat-text">${esc(d.branch || "—")}</b></div>
      <div class="stat-row"><span>消息</span><b>${d.count || 0}</b></div>
      <div class="stat-row"><span>开始</span><b class="stat-text">${esc(started)}</b></div>
      <div class="stat-row"><span>最后活动</span><b class="stat-text">${esc(last)}</b></div>
      <div class="stat-row"><span>ID</span><b class="stat-text mono" title="${esc(d.id)}">${esc(shortId)}</b></div>
    </div>
    <div class="stats-title serif">消息构成</div>
    <div class="stat-card">
      <div class="stat-row"><span>用户</span><b>${num(userCount)}</b></div>
      <div class="stat-row"><span>Claude</span><b>${num(assistantCount)}</b></div>
      <div class="stat-row"><span>工具调用</span><b>${num(toolCount)}</b></div>
    </div>
    ${gitCardHtml(d.git)}`;
}

/* ---------------- 数据加载 ---------------- */

async function loadProjects(silent = false) {
  if (!silent) {
    state.loading = true;
    render();
  }
  try {
    const res = await invoke("list_projects");
    state.groups = res.groups || [];
    state.tokenDays = res.token_days || {};
    state.rootMissing = !!res.root_missing;
    state.error = "";
  } catch (err) {
    state.error = String(err ?? err);
  } finally {
    state.loading = false;
    if (state.view === "list") render();
  }
}

/* ---------------- 渲染：列表 ---------------- */

function sessionRow(session, projectLabel) {
  const meta = [];
  meta.push(relTime(session.last_activity));
  meta.push(`${session.message_count} 条消息`);
  if (session.branch) meta.push(esc(session.branch));
  const label = projectLabel
    ? `<span class="session-project">${esc(projectLabel)}</span>`
    : "";
  return `
    <div class="session" role="button" tabindex="0"
         data-dir="${esc(session.dir ?? "")}" data-id="${esc(session.id)}">
      ${label}
      ${icon("message", "session-icon")}
      <div class="session-body">
        <div class="session-title">${esc(session.title)}</div>
        <div class="session-meta">${meta.join('<span class="sep">·</span>')}</div>
      </div>
      <button class="icon-btn session-resume" data-resume title="恢复会话" tabindex="-1">
        ${icon("terminal")}
      </button>
    </div>`;
}

function renderList() {
  const wrap = el("div", "content-inner");

  if (state.loading) {
    wrap.innerHTML = `<div class="loading"><span class="loader"></span>加载中</div>`;
    main.replaceChildren(wrap);
    return;
  }

  if (state.error) {
    wrap.innerHTML = `<div class="empty">读取会话数据失败</div>`;
    main.replaceChildren(wrap);
    return;
  }

  if (state.rootMissing) {
    wrap.innerHTML = `<div class="empty">未找到 Claude 会话目录</div>`;
    main.replaceChildren(wrap);
    return;
  }

  const query = state.query.trim().toLowerCase();

  if (query) {
    const matches = [];
    for (const group of state.groups) {
      for (const session of group.sessions) {
        if (session.title.toLowerCase().includes(query)) {
          matches.push({ group, session });
        }
      }
    }
    matches.sort((a, b) => b.session.last_activity - a.session.last_activity);
    if (matches.length === 0) {
      wrap.innerHTML = `<div class="empty">没有匹配的会话</div>`;
      main.replaceChildren(wrap);
      return;
    }
    let html = `<div class="section-label">搜索结果<span class="count">${matches.length}</span></div>`;
    for (const { group, session } of matches) {
      html += sessionRow({ ...session, dir: group.dir }, group.name);
    }
    wrap.innerHTML = html;
    main.replaceChildren(wrap);
    return;
  }

  if (state.groups.length === 0) {
    wrap.innerHTML = `<div class="empty">暂无会话数据</div>`;
    main.replaceChildren(wrap);
    return;
  }

  const groupBlock = (group) => {
    const open = state.open.has(group.dir);
    const count = group.sessions.length;
    return `
      <section class="group ${open ? "open" : ""}" data-dir="${esc(group.dir)}">
        <button class="group-head" aria-expanded="${open}" title="${esc(group.path)}">
          ${icon("chevron", "icon chevron")}
          <span class="group-name">${esc(group.name)}</span>
          <span class="group-count">${count}</span>
          <span class="group-start" title="项目最初会话日期">${esc(fmtDate(group.started_at))}</span>
          <span class="group-time">${esc(relTime(group.last_activity))}</span>
          <span class="icon-btn group-new" role="button" data-new title="启动新会话">${icon("terminal")}</span>
        </button>
        <div class="group-body ${open ? "" : "hidden"}">
          ${group.sessions
            .map((s) => sessionRow({ ...s, dir: group.dir }))
            .join("")}
        </div>
      </section>`;
  };

  const now = Date.now();
  const activeGroups = state.groups.filter(
    (g) => now - g.last_activity <= IDLE_THRESHOLD_MS
  );
  const idleGroups = state.groups.filter(
    (g) => now - g.last_activity > IDLE_THRESHOLD_MS
  );

  let html = `<div class="list-head"><span></span><span class="lh-name">项目</span><span class="lh-count">会话数</span><span class="lh-start">开始日期</span><span class="lh-time">最近活动</span></div>`;
  html += activeGroups.map(groupBlock).join("");
  if (idleGroups.length) {
    html += `<div class="section-label section-divider">不活跃<span class="count">${idleGroups.length}</span></div>`;
    html += idleGroups.map(groupBlock).join("");
  }
  wrap.innerHTML = html;
  main.replaceChildren(wrap);
}

/* ---------------- 渲染：详情 ---------------- */

function messageNode(item) {
  if (item.kind === "user") {
    const row = el("div", "msg msg-user");
    const bubble = el("div", "msg-bubble");
    const text = el("div", "msg-text");
    text.innerHTML = marked.parse(item.text || "");
    bubble.appendChild(text);
    if (item.images && item.images.length) {
      const images = el("div", "msg-images");
      for (const src of item.images) {
        const img = el("img");
        img.src = src;
        images.appendChild(img);
      }
      bubble.appendChild(images);
    }
    const time = fmtDateTime(item.ts);
    if (time) bubble.title = time;
    row.appendChild(bubble);
    return row;
  }

  if (item.kind === "assistant") {
    const row = el("div", "msg msg-assistant");
    const text = el("div", "msg-text");
    text.innerHTML = marked.parse(item.text || "");
    const time = fmtDateTime(item.ts);
    if (time) text.title = time;
    row.appendChild(text);
    return row;
  }

  if (item.kind === "tool" && item.tool) {
    const tool = item.tool;
    const details = el("details", "tool");
    const hasResult = tool.result != null;
    let status;
    if (!hasResult) {
      status = `<span class="tool-status running"><span class="tool-pill-dot"></span>正在使用中</span>`;
    } else if (tool.is_error) {
      status = `<span class="tool-status error">失败</span>`;
    } else {
      status = `<span class="tool-status done">已完成</span>`;
    }
    const preview =
      hasResult && tool.result && tool.result !== "请求已中断"
        ? esc(tool.result.replace(/\s+/g, " ").trim().slice(0, 120))
        : "";
    details.innerHTML = `
      <summary>
        ${icon("chevron", "icon chevron")}
        <span class="tool-name">${esc(tool.name)}</span>
        ${preview ? `<span class="tool-preview">${preview}</span>` : ""}
        ${status}
      </summary>
      <div class="tool-body">
        <div class="tool-section">
          <div class="tool-label">输入</div>
          <pre>${esc(tool.input || "")}</pre>
        </div>
        ${
          hasResult
            ? `<div class="tool-section">
                 <div class="tool-label">结果</div>
                 <pre>${esc(tool.result)}</pre>
               </div>`
            : ""
        }
      </div>`;
    return details;
  }

  if (item.kind === "summary") {
    const row = el("div", "msg msg-summary");
    row.textContent = item.text || "";
    return row;
  }

  return null;
}

function renderDetail() {
  const d = state.detail;
  const wrap = el("div", "content-inner");

  const metaParts = [];
  if (d.lastActivity) metaParts.push(esc(fmtDateTime(new Date(d.lastActivity).toISOString())));
  if (d.count) metaParts.push(`${d.count} 条消息`);
  if (d.branch) metaParts.push(esc(d.branch));

  const running = !d.loading && !d.error && Array.isArray(d.items) ? runningTools(d.items) : [];
  const pills = running.length
    ? `<span class="detail-pills">${running
        .map(
          (t) =>
            `<span class="tool-pill" title="${esc(t.name)}"><span class="tool-pill-dot"></span>${esc(t.name)}</span>`
        )
        .join("")}</span>`
    : "";

  const head = el("div", "detail-head");
  head.innerHTML = `
    <button class="back-btn" id="back-btn">${icon("back")}返回</button>
    <div class="detail-titles">
      <h1 class="detail-title serif">${esc(d.title || "会话")}</h1>
      <div class="detail-meta"><span class="detail-meta-text">${metaParts.join('<span class="sep">·</span>')}</span>${pills}</div>
    </div>`;
  wrap.appendChild(head);

  if (d.loading) {
    const loading = el("div", "loading", `<span class="loader"></span>加载中`);
    wrap.appendChild(loading);
  } else if (d.error) {
    wrap.appendChild(el("div", "empty", "读取会话内容失败"));
  } else {
    const messages = el("div", "messages");
    let count = 0;
    for (const item of d.items) {
      const node = messageNode(item);
      if (node) {
        messages.appendChild(node);
        count++;
      }
    }
    if (count === 0) {
      messages.appendChild(el("div", "empty", "该会话没有可显示的消息"));
    }
    wrap.appendChild(messages);
  }

  main.replaceChildren(wrap);
}

/* ---------------- 渲染：资源明细 ---------------- */

const RES_KINDS = {
  mcp: { label: "MCP" },
  skill: { label: "Skill" },
  memory: { label: "记忆" },
};

function renderResources() {
  const meta = RES_KINDS[state.resKind] || { label: "" };
  const wrap = el("div", "content-inner");

  const head = el("div", "detail-head");
  head.innerHTML = `
    <button class="back-btn" id="back-btn">${icon("back")}返回</button>
    <div class="detail-titles">
      <h1 class="detail-title serif">${meta.label}</h1>
      <div class="detail-meta"><span class="detail-meta-text">${
        state.resLoading ? "加载中" : `共 ${state.resItems.length} 项`
      }</span></div>
    </div>`;
  wrap.appendChild(head);

  if (state.resLoading) {
    wrap.appendChild(el("div", "loading", `<span class="loader"></span>加载中`));
  } else if (state.resError) {
    wrap.appendChild(el("div", "empty", "读取失败"));
  } else if (state.resItems.length === 0) {
    wrap.appendChild(el("div", "empty", `暂无 ${meta.label}`));
  } else {
    const list = el("div", "resource-list");
    const editable = state.resKind !== "mcp";
    for (const it of state.resItems) {
      const row = el(
        "div",
        `resource-row${it.enabled ? "" : " disabled"}${editable ? " editable" : ""}`
      );
      if (editable) {
        row.dataset.resEdit = it.id;
        row.title = "双击编辑";
      }
      row.dataset.id = it.id;
      row.innerHTML = `
        <div class="resource-main">
          <div class="resource-name">${esc(it.name)}</div>
          ${it.detail ? `<div class="resource-detail" title="${esc(it.detail)}">${esc(it.detail)}</div>` : ""}
        </div>
        <div class="resource-scope" title="${esc(it.scope)}">${esc(it.scope)}</div>
        <button class="toggle ${it.enabled ? "on" : "off"}" data-res-toggle="${esc(it.id)}" data-enabled="${it.enabled}" title="${it.enabled ? "停用" : "启用"}"><span></span></button>`;
      list.appendChild(row);
    }
    wrap.appendChild(list);
  }

  main.replaceChildren(wrap);
}

async function openResource(kind) {
  if (!RES_KINDS[kind]) return;
  state.view = "resources";
  state.resKind = kind;
  state.resItems = [];
  state.resError = "";
  state.resLoading = true;
  main.scrollTop = 0;
  render();

  try {
    const items = await invoke("resources_detail", { kind });
    if (state.view === "resources" && state.resKind === kind) {
      state.resItems = items || [];
      state.resLoading = false;
      render();
    }
  } catch (err) {
    if (state.view === "resources" && state.resKind === kind) {
      state.resLoading = false;
      state.resError = String(err ?? err);
      render();
    }
  }
}

async function reloadResource() {
  const kind = state.resKind;
  if (!kind) return;
  try {
    const items = await invoke("resources_detail", { kind });
    if (state.view !== "resources" || state.resKind !== kind) return;
    state.resItems = items || [];
    state.resError = "";
    render();
  } catch (err) {
    showToast(String(err ?? err));
  }
}

async function toggleResource(id, enabled) {
  try {
    await invoke("resource_toggle", { kind: state.resKind, id, enabled });
    await reloadResource();
    loadResources();
  } catch (err) {
    showToast(String(err ?? err));
  }
}

async function editResource(id) {
  try {
    await invoke("resource_edit", { kind: state.resKind, id });
  } catch (err) {
    showToast(String(err ?? err));
  }
}

async function loadResources() {
  try {
    state.resCounts = await invoke("resources_summary");
    if (state.view !== "detail") renderStats();
  } catch {}
}

/* ---------------- 渲染入口 ---------------- */

function render() {
  const scroll = main.scrollTop;
  renderStats();
  const inDetail = state.view === "detail" && !!state.detail;
  const resumeGroup = document.getElementById("topbar-resume");
  if (resumeGroup) resumeGroup.classList.toggle("hidden", !inDetail);
  if (!inDetail) {
    document.getElementById("resume-menu")?.classList.add("hidden");
  }
  if (inDetail) {
    renderDetail();
  } else if (state.view === "resources") {
    renderResources();
  } else {
    renderList();
  }
  main.scrollTop = scroll;
}

/* ---------------- 交互 ---------------- */

async function openDetail(dir, id) {
  const group = state.groups.find((g) => g.dir === dir);
  const session = group?.sessions.find((s) => s.id === id);

  state.listScroll = main.scrollTop;
  state.detail = {
    dir,
    id,
    loading: true,
    error: "",
    items: [],
    title: session?.title || "会话",
    projectName: group?.name || "",
    projectPath: group?.path || "",
    branch: session?.branch || "",
    count: session?.message_count || 0,
    startedAt: session?.started_at || 0,
    lastActivity: session?.last_activity || 0,
    git: null,
  };
  state.view = "detail";
  main.scrollTop = 0;
  render();

  invoke("get_git_info", { cwd: state.detail.projectPath })
    .then((git) => {
      if (state.view === "detail" && state.detail?.id === id) {
        state.detail.git = git || null;
        renderStats();
      }
    })
    .catch(() => {});

  try {
    const items = await invoke("get_session_detail", { dir, id });
    if (state.view === "detail" && state.detail?.id === id) {
      state.detail.items = items;
      state.detail.loading = false;
      render();
      requestAnimationFrame(() => {
        main.scrollTop = main.scrollHeight;
      });
    }
  } catch (err) {
    if (state.view === "detail" && state.detail?.id === id) {
      state.detail.loading = false;
      state.detail.error = String(err ?? err);
      render();
    }
  }
}

function backToList() {
  state.view = "list";
  state.detail = null;
  render();
  main.scrollTop = state.listScroll || 0;
}

async function refreshDetailInPlace() {
  const d = state.detail;
  if (!d) return;

  const group = state.groups.find((g) => g.dir === d.dir);
  const session = group?.sessions.find((s) => s.id === d.id);
  if (session) {
    d.title = session.title;
    d.count = session.message_count;
    d.startedAt = session.started_at;
    d.lastActivity = session.last_activity;
    d.branch = session.branch;
  }
  if (group) {
    d.projectName = group.name;
    d.projectPath = group.path;
  }

  try {
    const [items, git] = await Promise.all([
      invoke("get_session_detail", { dir: d.dir, id: d.id }),
      invoke("get_git_info", { cwd: d.projectPath }).catch(() => null),
    ]);
    if (state.view !== "detail" || state.detail !== d) return;
    d.items = items;
    d.git = git || null;
    d.error = "";
  } catch {
    return;
  }

  const nearBottom = main.scrollHeight - main.scrollTop - main.clientHeight < 140;
  render();
  if (nearBottom) {
    requestAnimationFrame(() => {
      main.scrollTop = main.scrollHeight;
    });
  }
}

async function resumeSession(projectPath, id, mode = "bypass") {
  if (!projectPath) {
    showToast("项目目录未知");
    return;
  }
  try {
    await invoke("resume_session", { cwd: projectPath, id, mode });
    showToast("已在终端打开");
  } catch (err) {
    showToast("打开终端失败");
  }
}

async function startSession(projectPath, mode = "bypass") {
  if (!projectPath) {
    showToast("项目目录未知");
    return;
  }
  try {
    await invoke("start_session", { cwd: projectPath, mode });
    showToast("已在终端打开");
  } catch (err) {
    showToast("打开终端失败");
  }
}

async function openObserver(dir, id) {
  const group = state.groups.find((g) => g.dir === dir);
  const session = group?.sessions.find((s) => s.id === id);
  try {
    await invoke("open_observer", { dir, id, title: session?.title || "会话" });
  } catch {
    showToast("打开观测窗口失败");
  }
}

/* ---------------- 右键菜单 & 详情弹窗 ---------------- */

const ctxMenuEl = document.getElementById("ctx-menu");
const infoOverlay = document.getElementById("info-overlay");
const infoTitle = document.getElementById("info-title");
const infoRows = document.getElementById("info-rows");
const confirmOverlay = document.getElementById("confirm-overlay");
const confirmTitle = document.getElementById("confirm-title");
const confirmText = document.getElementById("confirm-text");
const confirmOk = document.getElementById("confirm-ok");
const confirmCancel = document.getElementById("confirm-cancel");
let confirmAction = null;

function hideContextMenu() {
  ctxMenuEl.classList.add("hidden");
  ctxMenuEl.innerHTML = "";
}

function showContextMenu(x, y, items) {
  ctxMenuEl.innerHTML = items
    .map((it, i) =>
      it.sep
        ? `<div class="ctx-sep"></div>`
        : `<button class="ctx-item${it.danger ? " danger" : ""}" data-idx="${i}">${it.icon ? icon(it.icon) : ""}<span>${esc(it.label)}</span></button>`
    )
    .join("");
  ctxMenuEl.classList.remove("hidden");
  const rect = ctxMenuEl.getBoundingClientRect();
  const left = Math.min(x, window.innerWidth - rect.width - 8);
  const top = Math.min(y, window.innerHeight - rect.height - 8);
  ctxMenuEl.style.left = `${Math.max(8, left)}px`;
  ctxMenuEl.style.top = `${Math.max(8, top)}px`;
  ctxMenuEl.onclick = (e) => {
    const btn = e.target.closest(".ctx-item");
    if (!btn) return;
    const item = items[Number(btn.dataset.idx)];
    hideContextMenu();
    if (item && item.onClick) item.onClick();
  };
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    showToast("已复制");
    return;
  } catch {}
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.left = "0";
  ta.style.top = "0";
  ta.style.width = "2px";
  ta.style.height = "2px";
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {}
  ta.remove();
  showToast(ok ? "已复制" : "复制失败");
}

async function openFolder(path) {
  if (!path) {
    showToast("项目路径未知");
    return;
  }
  try {
    await invoke("open_folder", { path });
  } catch {
    showToast("打开文件夹失败");
  }
}

function fmtTokens(n) {
  if (!n) return "0";
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(n);
}

function cacheRate(t) {
  const base = (t.input || 0) + (t.cache_read || 0) + (t.cache_creation || 0);
  if (!base) return "—";
  return `${(((t.cache_read || 0) / base) * 100).toFixed(1)}%`;
}

function closeInfoDialog() {
  infoOverlay.classList.add("hidden");
}

function openInfoDialog(title, rows) {
  infoTitle.textContent = title;
  infoRows.innerHTML = rows
    .map(
      ([k, v]) =>
        `<div class="about-row"><span>${esc(k)}</span><span class="about-value" title="${esc(v)}">${esc(v)}</span></div>`
    )
    .join("");
  infoOverlay.classList.remove("hidden");
}

function closeConfirmDialog() {
  confirmOverlay.classList.add("hidden");
  confirmAction = null;
}

function openConfirmDialog({ title, text, okLabel = "确定", onOk }) {
  confirmTitle.textContent = title;
  confirmText.textContent = text;
  confirmOk.textContent = okLabel;
  confirmAction = onOk;
  confirmOverlay.classList.remove("hidden");
}

function confirmDeleteSession(dir, id) {
  const group = state.groups.find((g) => g.dir === dir);
  const session = group?.sessions.find((s) => s.id === id);
  if (!group || !session) return;
  openConfirmDialog({
    title: "删除会话",
    text: `「${session.title}」删除后不可恢复，会话记录与子代理记录会一起删除。`,
    okLabel: "删除",
    onOk: async () => {
      try {
        await invoke("delete_session", { dir, id });
        showToast("已删除");
        await loadProjects(true);
      } catch {
        showToast("删除失败");
      }
    },
  });
}

function openProjectDialog(group) {
  const sessions = group.sessions || [];
  const msgs = sessions.reduce((sum, s) => sum + (s.message_count || 0), 0);
  const tok = { input: 0, output: 0, cache_read: 0, cache_creation: 0 };
  for (const s of sessions) {
    const t = s.tokens || {};
    tok.input += t.input || 0;
    tok.output += t.output || 0;
    tok.cache_read += t.cache_read || 0;
    tok.cache_creation += t.cache_creation || 0;
  }
  const total = tok.input + tok.output + tok.cache_read + tok.cache_creation;
  openInfoDialog("项目详情", [
    ["项目", group.name],
    ["路径", group.path || "—"],
    ["会话", String(sessions.length)],
    ["消息", String(msgs)],
    ["总 Token", `${fmtTokens(total)}（${total.toLocaleString("zh-CN")}）`],
    ["输入", fmtTokens(tok.input)],
    ["输出", fmtTokens(tok.output)],
    ["缓存读", fmtTokens(tok.cache_read)],
    ["缓存写", fmtTokens(tok.cache_creation)],
    ["命中缓存", cacheRate(tok)],
    ["开始", fmtDate(group.started_at) || "—"],
    [
      "最后活动",
      group.last_activity
        ? fmtDateTime(new Date(group.last_activity).toISOString())
        : "—",
    ],
  ]);
}

function openSessionInfoDialog(dir, id) {
  const group = state.groups.find((g) => g.dir === dir);
  const session = group?.sessions.find((s) => s.id === id);
  if (!group || !session) return;
  const t = session.tokens || {};
  const total =
    (t.input || 0) + (t.output || 0) + (t.cache_read || 0) + (t.cache_creation || 0);
  openInfoDialog("会话详情", [
    ["标题", session.title || "—"],
    ["项目", group.name],
    ["分支", session.branch || "—"],
    ["消息", String(session.message_count || 0)],
    ["总 Token", `${fmtTokens(total)}（${total.toLocaleString("zh-CN")}）`],
    ["输入", fmtTokens(t.input || 0)],
    ["输出", fmtTokens(t.output || 0)],
    ["缓存读", fmtTokens(t.cache_read || 0)],
    ["缓存写", fmtTokens(t.cache_creation || 0)],
    ["命中缓存", cacheRate(t)],
    [
      "开始",
      session.started_at
        ? fmtDateTime(new Date(session.started_at).toISOString())
        : "—",
    ],
    [
      "最后活动",
      session.last_activity
        ? fmtDateTime(new Date(session.last_activity).toISOString())
        : "—",
    ],
    ["会话 ID", id],
  ]);
}

function openSessionMenu(x, y, dir, id) {
  const group = state.groups.find((g) => g.dir === dir);
  const session = group?.sessions.find((s) => s.id === id);
  if (!group || !session) return;
  showContextMenu(x, y, [
    { icon: "terminal", label: "恢复会话", onClick: () => resumeSession(group.path, id) },
    { icon: "message", label: "会话详情", onClick: () => openSessionInfoDialog(dir, id) },
    { icon: "activity", label: "观测面板", onClick: () => openObserver(dir, id) },
    { sep: true },
    { icon: "copy", label: "复制会话 ID", onClick: () => copyText(id) },
    { icon: "folder", label: "打开项目文件夹", onClick: () => openFolder(group.path) },
    { sep: true },
    { icon: "close", label: "删除会话", danger: true, onClick: () => confirmDeleteSession(dir, id) },
  ]);
}

function openGroupMenu(x, y, dir) {
  const group = state.groups.find((g) => g.dir === dir);
  if (!group) return;
  showContextMenu(x, y, [
    { icon: "terminal", label: "启动新会话", onClick: () => startSession(group.path) },
    { icon: "info", label: "项目详情", onClick: () => openProjectDialog(group) },
    { icon: "folder", label: "打开项目文件夹", onClick: () => openFolder(group.path) },
    { icon: "copy", label: "复制项目路径", onClick: () => copyText(group.path) },
  ]);
}

main.addEventListener("contextmenu", (e) => {
  const sessionEl = e.target.closest(".session");
  if (sessionEl) {
    e.preventDefault();
    openSessionMenu(e.clientX, e.clientY, sessionEl.dataset.dir, sessionEl.dataset.id);
    return;
  }
  const head = e.target.closest(".group-head");
  if (head) {
    e.preventDefault();
    const groupEl = head.closest(".group");
    openGroupMenu(e.clientX, e.clientY, groupEl.dataset.dir);
    return;
  }
  hideContextMenu();
});

document.getElementById("info-close").addEventListener("click", closeInfoDialog);
infoOverlay.addEventListener("click", (e) => {
  if (e.target === infoOverlay) closeInfoDialog();
});

confirmOk.addEventListener("click", () => {
  const fn = confirmAction;
  closeConfirmDialog();
  if (fn) fn();
});
confirmCancel.addEventListener("click", closeConfirmDialog);
confirmOverlay.addEventListener("click", (e) => {
  if (e.target === confirmOverlay) closeConfirmDialog();
});

document.addEventListener("contextmenu", (e) => {
  if (!e.target.closest("#main")) hideContextMenu();
  if (isEditable(e.target)) return;
  e.preventDefault();
});

document.addEventListener("click", (e) => {
  if (ctxMenuEl.classList.contains("hidden")) return;
  if (e.target.closest("#ctx-menu")) return;
  hideContextMenu();
});

main.addEventListener("scroll", hideContextMenu, { passive: true });

window.addEventListener("mouseup", (e) => {
  if (e.button !== 3) return;
  if (state.view !== "detail") return;
  e.preventDefault();
  backToList();
});

window.addEventListener("auxclick", (e) => {
  if (e.button !== 3) return;
  e.preventDefault();
});

main.addEventListener("click", (e) => {
  const anchor = e.target.closest("a[href]");
  if (anchor) {
    e.preventDefault();
    const href = anchor.getAttribute("href");
    if (/^https?:\/\//i.test(href)) {
      invoke("open_url", { url: href }).catch(() => showToast("打开链接失败"));
    }
    return;
  }

  const resToggle = e.target.closest("[data-res-toggle]");
  if (resToggle) {
    e.stopPropagation();
    toggleResource(
      resToggle.dataset.resToggle,
      resToggle.dataset.enabled !== "true"
    );
    return;
  }

  const resRow = e.target.closest("[data-res-edit]");
  if (resRow) {
    resRow.classList.remove("tap");
    void resRow.offsetWidth;
    resRow.classList.add("tap");
    return;
  }

  const back = e.target.closest("#back-btn");
  if (back) {
    backToList();
    return;
  }

  const newBtn = e.target.closest("[data-new]");
  if (newBtn) {
    e.stopPropagation();
    const groupEl = newBtn.closest(".group");
    const group = state.groups.find((g) => g.dir === groupEl?.dataset.dir);
    if (group) startSession(group.path);
    return;
  }

  const resumeBtn = e.target.closest("[data-resume]");
  if (resumeBtn) {
    e.stopPropagation();
    const row = resumeBtn.closest(".session");
    const dir = row?.dataset.dir;
    const id = row?.dataset.id;
    const group = state.groups.find((g) => g.dir === dir);
    if (group && id) resumeSession(group.path, id);
    return;
  }

  const head = e.target.closest(".group-head");
  if (head) {
    const groupEl = head.closest(".group");
    const dir = groupEl.dataset.dir;
    const body = groupEl.querySelector(".group-body");
    const open = !groupEl.classList.contains("open");
    groupEl.classList.toggle("open", open);
    body.classList.toggle("hidden", !open);
    head.setAttribute("aria-expanded", String(open));
    if (open) state.open.add(dir);
    else state.open.delete(dir);
    return;
  }

  const sessionEl = e.target.closest(".session");
  if (sessionEl) {
    openDetail(sessionEl.dataset.dir, sessionEl.dataset.id);
  }
});

main.addEventListener("dblclick", (e) => {
  if (e.target.closest("[data-res-toggle]")) return;
  const row = e.target.closest("[data-res-edit]");
  if (row) editResource(row.dataset.resEdit);
});

main.addEventListener("keydown", (e) => {
  if (e.key !== "Enter" && e.key !== " ") return;
  const sessionEl = e.target.closest(".session");
  if (sessionEl) {
    e.preventDefault();
    openDetail(sessionEl.dataset.dir, sessionEl.dataset.id);
  }
});

statsPanel.addEventListener("click", (e) => {
  const card = e.target.closest("[data-resource]");
  if (card) openResource(card.dataset.resource);
});

function updateSearchUi() {
  searchClear.classList.toggle("hidden", state.query.length === 0);
}

searchInput.addEventListener("input", () => {
  state.query = searchInput.value;
  updateSearchUi();
  if (state.view !== "list") backToList();
  render();
});

searchClear.addEventListener("click", () => {
  searchInput.value = "";
  state.query = "";
  updateSearchUi();
  searchInput.focus();
  render();
});

refreshBtn.addEventListener("click", async () => {
  refreshBtn.classList.add("spinning");
  await Promise.all([loadProjects(true), loadResources()]);
  setTimeout(() => refreshBtn.classList.remove("spinning"), 350);
});

document.getElementById("model-btn").addEventListener("click", () => {
  invoke("open_model_manager").catch(() => showToast("打开模型管理失败"));
});

document.getElementById("version-btn").addEventListener("click", () => {
  invoke("open_version_manager").catch(() => showToast("打开版本管理失败"));
});

/* ---------------- 关于 ---------------- */

function openAbout() {
  aboutOverlay.classList.remove("hidden");
}

function closeAbout() {
  aboutOverlay.classList.add("hidden");
}

aboutBtn.addEventListener("click", openAbout);
aboutClose.addEventListener("click", closeAbout);

const resumeMenuEl = document.getElementById("resume-menu");

document.getElementById("detail-resume").addEventListener("click", () => {
  if (state.view === "detail" && state.detail) {
    resumeSession(state.detail.projectPath, state.detail.id);
  }
});

document.getElementById("resume-menu-btn").addEventListener("click", () => {
  if (state.view !== "detail" || !state.detail) return;
  resumeMenuEl.classList.toggle("hidden");
});

resumeMenuEl.addEventListener("click", (e) => {
  const modeBtn = e.target.closest("[data-mode]");
  if (!modeBtn || state.view !== "detail" || !state.detail) return;
  resumeMenuEl.classList.add("hidden");
  resumeSession(state.detail.projectPath, state.detail.id, modeBtn.dataset.mode);
});

aboutOverlay.addEventListener("click", (e) => {
  if (e.target === aboutOverlay) closeAbout();
});

aboutOverlay.addEventListener("click", (e) => {
  const anchor = e.target.closest("a[href]");
  if (anchor) {
    e.preventDefault();
    const href = anchor.getAttribute("href");
    if (/^https?:\/\//i.test(href)) {
      invoke("open_url", { url: href }).catch(() => {});
    }
  }
});

document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!ctxMenuEl.classList.contains("hidden")) {
    hideContextMenu();
    return;
  }
  if (!confirmOverlay.classList.contains("hidden")) {
    closeConfirmDialog();
    return;
  }
  if (!infoOverlay.classList.contains("hidden")) {
    closeInfoDialog();
    return;
  }
  const resumeMenu = document.getElementById("resume-menu");
  if (resumeMenu && !resumeMenu.classList.contains("hidden")) {
    resumeMenu.classList.add("hidden");
    return;
  }
  if (!aboutOverlay.classList.contains("hidden")) {
    closeAbout();
  } else if (state.view === "detail" || state.view === "resources") {
    backToList();
  }
});

document.addEventListener("click", (e) => {
  if (!resumeMenuEl || resumeMenuEl.classList.contains("hidden")) return;
  if (e.target.closest("#topbar-resume")) return;
  resumeMenuEl.classList.add("hidden");
});

document.addEventListener("click", (e) => {
  const anchor = e.target.closest("a.ext-link");
  if (!anchor) return;
  e.preventDefault();
  const href = anchor.getAttribute("href");
  if (/^https?:\/\//i.test(href)) {
    invoke("open_url", { url: href }).catch(() => showToast("打开链接失败"));
  }
});

/* ---------------- 自动刷新 ---------------- */

async function setupAutoRefresh() {
  try {
    let timer = 0;
    await listen("projects-changed", () => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        await loadProjects(true);
        if (state.view === "detail" && state.detail) {
          refreshDetailInPlace();
        }
      }, 450);
    });
  } catch {
    /* 非 Tauri 环境忽略 */
  }
}

/* ---------------- 启动 ---------------- */

async function checkClaude() {
  try {
    const info = await invoke("claude_local_info");
    state.claude = info;
    const verEl = document.getElementById("about-claude-version");
    if (verEl) verEl.textContent = info.installed ? info.current || "已安装" : "未安装";
    if (!info.installed) await invoke("open_version_manager");
  } catch {}
}

loadProjects();
loadResources();
checkClaude();
setupAutoRefresh();
