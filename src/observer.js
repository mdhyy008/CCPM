import { invoke } from "@tauri-apps/api/core";
import "./contextmenu.js";

const target = window.__CCPM_OBSERVER__ || null;
const SVGNS = "http://www.w3.org/2000/svg";

const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

const clip = (s, n) => {
  const t = String(s ?? "");
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
};

const TOOL_ICONS = {
  Bash: "terminal",
  Read: "file",
  Write: "file",
  Edit: "file",
  NotebookEdit: "file",
  Grep: "search",
  Glob: "search",
  Agent: "bot",
  TaskCreate: "list",
  TaskUpdate: "list",
  TodoWrite: "list",
  WebFetch: "globe",
  WebSearch: "globe",
  Skill: "layers",
};

const ACTIVITY_LABELS = {
  Bash: "执行命令",
  Read: "读取文件",
  Write: "写入文件",
  Edit: "编辑文件",
  NotebookEdit: "编辑笔记",
  Grep: "搜索内容",
  Glob: "查找文件",
  Agent: "子代理",
  WebFetch: "抓取网页",
  WebSearch: "网络搜索",
  Skill: "调用技能",
  TaskCreate: "创建任务",
  TaskUpdate: "更新任务",
  TodoWrite: "整理待办",
};

const SPECIAL = new Set(["Agent", "TaskCreate", "TaskUpdate", "TodoWrite"]);
const TOOL_ORDER = ["Bash", "Read", "Edit", "Write", "Grep", "Glob", "WebFetch", "WebSearch", "NotebookEdit", "Skill"];
const HOT_MS = 5000;

const timeFmt = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  hour12: false,
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});
const rtf = new Intl.RelativeTimeFormat("zh-CN", { numeric: "auto" });

function fmtClock(ms) {
  if (!ms) return "—";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "—";
  return timeFmt.format(d);
}
function relTime(ms) {
  if (!ms) return "—";
  const diff = Date.now() - ms;
  const abs = Math.abs(diff);
  if (abs < 30_000) return "刚刚";
  if (abs < 3_600_000) return rtf.format(-Math.round(diff / 60_000), "minute");
  if (abs < 86_400_000) return rtf.format(-Math.round(diff / 3_600_000), "hour");
  return rtf.format(-Math.round(diff / 86_400_000), "day");
}
function fmtDur(ms) {
  if (!ms) return "—";
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m${String(s).padStart(2, "0")}`;
}
function fmtTokens(n) {
  if (!n) return "0";
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(n);
}
function svgIcon(name) {
  return `<svg class="chip-ico"><use href="#o-${name}"/></svg>`;
}
const svgEl = (tag, attrs) => {
  const e = document.createElementNS(SVGNS, tag);
  if (attrs) for (const k in attrs) e.setAttribute(k, attrs[k]);
  return e;
};

/* ---------------- 音效 ---------------- */
const SFX_SRC = {
  tool: new URL("./sfx/fs_339133_Beep-Touch-wav.mp3", import.meta.url).href,
  done: new URL("./sfx/fs_541985_GASP_Chimes_Success_4-wav.mp3", import.meta.url).href,
};
const SFX_VOL = { tool: 0.3, done: 0.5 };
const sfxPool = { tool: [], done: [] };
let sfxReady = false;
let sfxEnabled = localStorage.getItem("obs.sfx") !== "0";

function initSfx() {
  if (sfxReady) return;
  sfxReady = true;
  for (const kind in SFX_SRC) {
    for (let i = 0; i < 2; i++) {
      const a = new Audio(SFX_SRC[kind]);
      a.preload = "auto";
      a.volume = SFX_VOL[kind];
      sfxPool[kind].push(a);
    }
  }
}

function initSfxToggle() {
  const btn = $("sound-toggle");
  if (!btn) return;
  const paint = () => {
    const use = btn.querySelector("use");
    if (use) use.setAttribute("href", sfxEnabled ? "#o-sound-on" : "#o-sound-off");
    btn.classList.toggle("off", !sfxEnabled);
    btn.setAttribute("aria-pressed", String(sfxEnabled));
  };
  paint();
  btn.addEventListener("click", () => {
    sfxEnabled = !sfxEnabled;
    localStorage.setItem("obs.sfx", sfxEnabled ? "1" : "0");
    paint();
    if (sfxEnabled) playSfx("tool");
  });
}

function playSfx(kind) {
  if (!sfxEnabled) return;
  const pool = sfxPool[kind];
  if (!pool || !pool.length) return;
  const a = pool.find((x) => x.paused || x.ended) || pool[0];
  try {
    a.currentTime = 0;
  } catch {
    // 尚未加载完成，忽略
  }
  a.play().catch(() => {});
}

let lastToolSfx = 0;
function playToolSfx() {
  const now = performance.now();
  // 同一轮多个工具结束只响一声
  if (now - lastToolSfx < 160) return;
  lastToolSfx = now;
  playSfx("tool");
}

/* ---------------- 画布与布局 ---------------- */
const stage = $("stage");
const gRings = $("g-rings");
const gLinks = $("g-links");
const gNodes = $("g-nodes");
const gCore = $("g-core");
const gAmbient = svgEl("g", { class: "g-ambient" });
const gAmbient2 = svgEl("g", { class: "g-ambient rev" });
const gSparks = svgEl("g", { class: "g-sparks" });
const gFx = svgEl("g", { class: "g-fx" });
stage.insertBefore(gFx, gCore);
stage.insertBefore(gSparks, gLinks);
stage.insertBefore(gAmbient2, gRings);
stage.insertBefore(gAmbient, gRings);
const tooltip = $("tooltip");

let layout = { w: 0, h: 0, cx: 0, cy: 0, R: 0, coreR: 36 };

function computeLayout() {
  const rect = stage.getBoundingClientRect();
  const w = rect.width || window.innerWidth;
  const h = rect.height || window.innerHeight;
  const cx = w / 2;
  const cy = h / 2 + 26;
  const availTop = 172;
  const availBottom = 70;
  const availSide = 72;
  const availH = (h - availTop - availBottom) / 2;
  const availW = w / 2 - availSide;
  const rb = Math.max(150, Math.min(availH, availW));
  return { w, h, cx, cy, R: rb * 0.94, coreR: 44 };
}

function renderSkeleton() {
  const L = layout;
  gRings.innerHTML = "";
  gRings.appendChild(svgEl("line", { class: "ring-base", x1: L.cx - L.R - 26, y1: L.cy, x2: L.cx + L.R + 26, y2: L.cy }));
  gRings.appendChild(svgEl("line", { class: "ring-base", x1: L.cx, y1: L.cy - L.R - 26, x2: L.cx, y2: L.cy + L.R + 26 }));
  gRings.appendChild(svgEl("circle", { class: "ring-base", cx: L.cx, cy: L.cy, r: L.R }));
  gRings.appendChild(svgEl("circle", { class: "ring-tick", cx: L.cx, cy: L.cy, r: L.R + 18 }));
  gRings.appendChild(svgEl("circle", { class: "ring-dash", cx: L.cx, cy: L.cy, r: L.R * 0.58 }));
  renderAmbient(L);
}

/* 环境微粒：两层反向缓慢旋转的点阵 */
function renderAmbient(L) {
  gAmbient.innerHTML = "";
  gAmbient2.innerHTML = "";
  const n = 44;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2 + Math.random() * 0.3;
    const r = L.R * (1.04 + Math.random() * 0.16) + (i % 3) * 5;
    const dot = svgEl("circle", {
      class: "ambient-dot" + (i % 7 === 0 ? " hot" : ""),
      cx: (L.cx + Math.cos(a) * r).toFixed(1),
      cy: (L.cy + Math.sin(a) * r).toFixed(1),
      r: (0.8 + Math.random() * 1.4).toFixed(2),
    });
    dot.style.animationDelay = `-${(Math.random() * 6).toFixed(2)}s`;
    (i % 2 ? gAmbient2 : gAmbient).appendChild(dot);
  }
  for (const g of [gAmbient, gAmbient2]) {
    g.style.transformBox = "view-box";
    g.style.transformOrigin = `${L.cx}px ${L.cy}px`;
  }
}

let tokenGroup = null;
let tokenBalls = [];
let tokenShown = 0; // 右下角面板的本轮合计
let tokenTarget = 0;
let tokenAnim = 0;
let tokenHidden = true;
let tokenFlying = false;

const TOKEN_DEFS = [
  { key: "turn_in", label: "输入", cls: "input", x: 122, y: -63 },
  { key: "turn_out", label: "输出", cls: "output", x: 122, y: -21 },
  { key: "turn_cache_read", label: "缓存读取", cls: "cache", x: 122, y: 21 },
  { key: "turn_cache_creation", label: "缓存写入", cls: "raw", x: 122, y: 63 },
];

function writtenTokens(n) {
  const panelVal = $("turn-token-val");
  if (panelVal) panelVal.textContent = String(n);
}

let tokenPanelPrimed = false;
let snapPanel = false;
let snapBalls = false;

function updateTokenTotal(total) {
  tokenTarget = total;
  if (!tokenPanelPrimed) {
    // 首次打开直接落到当前值，不播放爬升
    tokenPanelPrimed = true;
    tokenShown = total;
    writtenTokens(Math.round(tokenShown));
    return;
  }
  if (snapPanel) {
    // 任务全部结束：立即累积到位，不再爬升
    snapPanel = false;
    tokenShown = total;
    if (tokenAnim) cancelAnimationFrame(tokenAnim);
    tokenAnim = 0;
    writtenTokens(Math.round(tokenShown));
    return;
  }
  if (total < tokenShown) {
    // 新一轮对话从当前值重新起跑，不做倒扣动画
    tokenShown = total;
    writtenTokens(Math.round(tokenShown));
  }
  if (tokenAnim) return;
  const step = () => {
    const diff = tokenTarget - tokenShown;
    if (Math.abs(diff) < 1) {
      tokenShown = tokenTarget;
      writtenTokens(Math.round(tokenShown));
      tokenAnim = 0;
      return;
    }
    const inc = Math.sign(diff) * Math.max(1, Math.abs(diff) * 0.06);
    tokenShown = Math.abs(inc) >= Math.abs(diff) ? tokenTarget : tokenShown + inc;
    writtenTokens(Math.round(tokenShown));
    tokenAnim = requestAnimationFrame(step);
  };
  tokenAnim = requestAnimationFrame(step);
}

let tokenBallsPrimed = false;

/* 四颗分类球：数值各自爬升，对应分类增长时该球跳动 */
function updateTokenBalls(data) {
  if (!tokenBallsPrimed) {
    // 首次打开直接显示当前值
    tokenBallsPrimed = true;
    for (const b of tokenBalls) {
      const next = Number(data[b.def.key]) || 0;
      b.shown = next;
      b.target = next;
      b.valEl.textContent = String(next);
      if (hoverTokenBall === b) refreshTokenTip(b);
    }
    return;
  }
  if (snapBalls) {
    // 任务全部结束：四球数字立即到位，随后被抛入面板时是完整值
    snapBalls = false;
    for (const b of tokenBalls) {
      const next = Number(data[b.def.key]) || 0;
      b.target = next;
      b.shown = next;
      b.valEl.textContent = String(next);
      if (b.anim) cancelAnimationFrame(b.anim);
      b.anim = 0;
      b.g.classList.remove("active");
      if (hoverTokenBall === b) refreshTokenTip(b);
    }
    return;
  }
  for (const b of tokenBalls) {
    const next = Number(data[b.def.key]) || 0;
    if (next < b.shown) {
      // 新一轮重开：直接回到起点
      b.shown = next;
      b.target = next;
      b.valEl.textContent = String(next);
      b.g.classList.remove("active");
      if (hoverTokenBall === b) refreshTokenTip(b);
    } else if (next > b.target) {
      b.target = next;
      jumpTokenBall(b);
    }
    runTokenBall(b);
  }
}

function jumpTokenBall(b) {
  if (!b.g) return;
  b.g.classList.remove("jump");
  void b.g.getBoundingClientRect();
  b.g.classList.add("jump");
  clearTimeout(b._jt);
  b._jt = setTimeout(() => b.g.classList.remove("jump"), 660);
}

function runTokenBall(b) {
  if (b.anim) return;
  if (Math.abs(b.target - b.shown) < 1) return;
  // 正在爬计数的球放大，停下来的球缩小
  b.g.classList.add("active");
  const step = () => {
    const diff = b.target - b.shown;
    if (Math.abs(diff) < 1) {
      b.shown = b.target;
      b.valEl.textContent = String(Math.round(b.shown));
      if (hoverTokenBall === b) refreshTokenTip(b);
      b.anim = 0;
      b.g.classList.remove("active");
      return;
    }
    const inc = Math.sign(diff) * Math.min(24, Math.max(0.5, Math.abs(diff) * 0.02));
    b.shown = Math.abs(inc) >= Math.abs(diff) ? b.target : b.shown + inc;
    b.valEl.textContent = String(Math.round(b.shown));
    if (hoverTokenBall === b) refreshTokenTip(b);
    b.anim = requestAnimationFrame(step);
  };
  b.anim = requestAnimationFrame(step);
}

let hoverTokenBall = null;

function refreshTokenTip(b) {
  tooltip.innerHTML = `<div class="tt-name">${esc(b.def.label)} · 本轮累计</div><div class="tt-sum">${Math.round(b.shown)} tokens</div>`;
}

function showTokenTip(b, e) {
  hoverTokenBall = b;
  refreshTokenTip(b);
  tooltip.classList.remove("hidden");
  moveTip(e);
}

/* token 球：绿色收尾后逐颗抛入右下角面板 */
function showTokenSat() {
  if (!tokenGroup) return;
  tokenHidden = false;
  tokenGroup.style.display = "";
  tokenGroup.style.opacity = "";
  for (const b of tokenBalls) {
    b.link.style.display = "";
    b.link.style.opacity = "";
    b.link.style.transition = "";
    b.g.style.transition = "none";
    b.g.style.transform = `translate(${b.def.x}px,${b.def.y}px)`;
    b.g.style.opacity = "";
    b.inner.style.transform = "";
  }
  tokenGroup.classList.remove("pop");
  void tokenGroup.getBoundingClientRect();
  tokenGroup.classList.add("pop");
  setTimeout(() => tokenGroup && tokenGroup.classList.remove("pop"), 520);
}

function hideTokenInstant() {
  tokenHidden = true;
  if (tokenGroup) tokenGroup.style.display = "none";
  for (const b of tokenBalls) b.link.style.display = "none";
}

function flyTokenToPanel() {
  if (!tokenGroup || tokenHidden || tokenFlying) return;
  const panel = $("hud-tokens");
  if (!panel) return;
  tokenFlying = true;
  hoverTokenBall = null;
  hideTip();
  const r = panel.getBoundingClientRect();
  const tx = r.left + r.width / 2 - layout.cx;
  const ty = r.top + r.height / 2 - layout.cy;

  tokenBalls.forEach((b, i) => {
    b.link.style.transition = "opacity 0.4s ease";
    b.link.style.opacity = "0";
    setTimeout(() => throwTokenBall(b, tx, ty), 220 + i * 90);
  });

  const doneAt = 220 + (tokenBalls.length - 1) * 90 + 1080;
  setTimeout(() => {
    tokenHidden = true;
    tokenFlying = false;
    if (tokenGroup) tokenGroup.style.display = "none";
    for (const b of tokenBalls) {
      b.link.style.display = "none";
      b.link.style.transition = "";
      b.link.style.opacity = "";
      b.g.style.opacity = "";
      b.inner.style.transform = "";
    }
    panel.classList.remove("receiving");
    void panel.offsetWidth;
    panel.classList.add("receiving");
    setTimeout(() => panel.classList.remove("receiving"), 1200);
  }, doneAt);
}

function throwTokenBall(b, tx, ty) {
  const sx = b.def.x;
  const sy = b.def.y;
  const dx = tx - sx;
  const dy = ty - sy;
  const dist = Math.hypot(dx, dy) || 1;
  let nx = -dy / dist;
  let ny = dx / dist;
  if (ny > 0) {
    nx = -nx;
    ny = -ny;
  }
  const lift = Math.max(80, Math.min(200, dist * 0.3));
  const bx = (sx + tx) / 2 + nx * lift;
  const by = (sy + ty) / 2 + ny * lift;

  b.g.style.transition = "none";
  const t0 = performance.now();
  const dur = 1050;
  const step = () => {
    const k = Math.min(1, (performance.now() - t0) / dur);
    const e = easeInOutCubic(k);
    const ie = 1 - e;
    const x = ie * ie * sx + 2 * ie * e * bx + e * e * tx;
    const y = ie * ie * sy + 2 * ie * e * by + e * e * ty;
    const s = 1 - 0.75 * e;
    const rot = 24 * e;
    b.g.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`;
    b.inner.style.transform = `scale(${s.toFixed(3)}) rotate(${rot.toFixed(1)}deg)`;
    b.g.style.opacity = String(Math.max(0, 1 - Math.pow(e, 1.8)));
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

function initCore() {
  gCore.innerHTML = "";
  gCore.appendChild(svgEl("circle", { class: "core-halo", r: 104 }));
  const turbine = svgEl("g", { class: "turbine" });
  const fins = 16;
  for (let i = 0; i < fins; i++) {
    const a = (i / fins) * Math.PI * 2;
    const r1 = 44;
    const r2 = 68;
    const hot = i % 4 === 0;
    turbine.appendChild(
      svgEl("line", {
        class: hot ? "fin-hot" : "fin",
        x1: (Math.cos(a) * r1).toFixed(1),
        y1: (Math.sin(a) * r1).toFixed(1),
        x2: (Math.cos(a) * r2).toFixed(1),
        y2: (Math.sin(a) * r2).toFixed(1),
      })
    );
  }
  gCore.appendChild(turbine);
  gCore.appendChild(svgEl("circle", { class: "core-ring-a", r: 74 }));
  gCore.appendChild(svgEl("circle", { class: "core-ring-b", r: 60 }));
  const body = svgEl("g", { class: "core-body" });
  body.appendChild(svgEl("circle", { class: "core-orb", r: 40 }));
  body.appendChild(svgEl("circle", { class: "core-flash", r: 40 }));
  body.appendChild(svgEl("circle", { class: "core-inner", r: 16 }));
  const label = svgEl("text", { class: "core-label", y: 4.5 });
  label.textContent = "AGENT";
  body.appendChild(label);
  gCore.appendChild(body);

  gCore.appendChild(svgEl("line", { class: "think-link", x1: 0, y1: 58, x2: 0, y2: 82 }));

  const tb = svgEl("g", { class: "think-ball" });
  tb.setAttribute("transform", "translate(0,104)");
  const tbInner = svgEl("g", { class: "tb-inner" });
  tbInner.appendChild(svgEl("circle", { class: "tb-halo", r: 27 }));
  tbInner.appendChild(svgEl("circle", { class: "tb-disc", r: 16 }));
  tbInner.appendChild(
    svgEl("use", { class: "tb-ico", href: "#o-activity", x: -9, y: -9, width: 18, height: 18 })
  );
  tb.appendChild(tbInner);
  const tbName = svgEl("text", { class: "tb-name", y: 35 });
  tbName.textContent = "思考";
  tb.appendChild(tbName);
  gCore.appendChild(tb);

  // 右侧四颗本轮 token 球：输入 / 输出 / 缓存 / 非缓存
  tokenGroup = svgEl("g", { class: "token-group" });
  tokenBalls = TOKEN_DEFS.map((def) => {
    const d = Math.hypot(def.x, def.y) || 1;
    const ux = def.x / d;
    const uy = def.y / d;
    const link = svgEl("line", {
      class: `token-link tk-${def.cls}`,
      x1: (ux * (layout.coreR + 6)).toFixed(1),
      y1: (uy * (layout.coreR + 6)).toFixed(1),
      x2: (def.x - ux * 20).toFixed(1),
      y2: (def.y - uy * 20).toFixed(1),
    });
    tokenGroup.appendChild(link);

    const g = svgEl("g", { class: `token-ball tk-${def.cls}` });
    g.style.transform = `translate(${def.x}px,${def.y}px)`;
    const sizeG = svgEl("g", { class: "tk-size" });
    const inner = svgEl("g", { class: "tk-inner" });
    inner.appendChild(svgEl("circle", { class: "tk-halo", r: 23 }));
    inner.appendChild(svgEl("circle", { class: "tk-disc", r: 17 }));
    const valEl = svgEl("text", { class: "tk-val", y: 3.5 });
    valEl.textContent = "0";
    inner.appendChild(valEl);
    sizeG.appendChild(inner);
    g.appendChild(sizeG);
    tokenGroup.appendChild(g);
    const b = { def, g, inner, valEl, link, target: 0, shown: 0, anim: 0 };
    g.addEventListener("mouseenter", (e) => showTokenTip(b, e));
    g.addEventListener("mousemove", moveTip);
    g.addEventListener("mouseleave", () => {
      hoverTokenBall = null;
      hideTip();
    });
    return b;
  });
  gCore.appendChild(tokenGroup);
  tokenBallsPrimed = false;
  if (tokenHidden) {
    tokenGroup.style.display = "none";
    for (const b of tokenBalls) b.link.style.display = "none";
  }

  gCore.setAttribute("transform", `translate(${layout.cx},${layout.cy})`);
}

/* ---------------- 节点 ---------------- */
const recs = new Map();

function makeNode(kind) {
  const discR = kind === "tool" ? 17 : kind === "sig" ? 20 : 19;
  const haloR = kind === "tool" ? 29 : kind === "sig" ? 33 : 32;
  const ringR = kind === "tool" ? 22 : 24;
  const icoS = kind === "tool" ? 16 : 18;
  const nameY = kind === "tool" ? 30 : kind === "sig" ? 34 : 33;

  const g = svgEl("g", { class: `node ${kind}` });
  const inner = svgEl("g", { class: "inner" });
  g.appendChild(inner);

  const halo = svgEl("circle", { class: "node-halo", r: haloR });
  halo.style.animationDelay = `-${(Math.random() * 4.5).toFixed(2)}s`;
  inner.appendChild(halo);
  inner.appendChild(svgEl("circle", { class: "node-disc", r: discR }));
  inner.appendChild(svgEl("circle", { class: "node-ring", r: ringR }));

  let orbit = null;
  if (kind === "sub") {
    orbit = svgEl("g", { class: "orbit" });
    inner.appendChild(orbit);
  }

  let ico = null;
  if (kind !== "sig") {
    ico = svgEl("use", {
      class: "node-ico",
      href: "#o-cpu",
      x: -icoS / 2,
      y: -icoS / 2,
      width: icoS,
      height: icoS,
    });
    inner.appendChild(ico);
  }

  let val = null;
  if (kind === "sig") {
    val = svgEl("text", { class: "node-val", y: 4 });
    g.appendChild(val);
  }

  const name = svgEl("text", { class: "node-name", y: nameY });
  g.appendChild(name);

  let count = null;
  let countText = null;
  if (kind === "tool") {
    count = svgEl("circle", { class: "node-count", cx: 12, cy: -12, r: 7.5, opacity: 0 });
    countText = svgEl("text", { class: "node-count-t", x: 12, y: -9, opacity: 0 });
    g.appendChild(count);
    g.appendChild(countText);
  }

  return { g, inner, halo, ico, name, val, orbit, count, countText };
}

function createRec(kind) {
  const link = svgEl("line", { class: "link" });
  gLinks.appendChild(link);
  const node = makeNode(kind);
  gNodes.appendChild(node.g);
  const rec = {
    g: node.g,
    link,
    ico: node.ico,
    name: node.name,
    val: node.val,
    orbit: node.orbit,
    count: node.count,
    countText: node.countText,
    kind,
    datum: null,
    fresh: true,
    ep: null,
    flowDots: [],
    phase: Math.random(),
    pos: null,
    nodeR: 19,
    anim: null,
    leaving: false,
    lastStatus: null,
    growT0: performance.now(),
  };
  if (kind === "tool") {
    for (let i = 0; i < 3; i++) {
      const dot = svgEl("circle", {
        class: "flow-dot",
        r: i === 1 ? 2.6 : 2,
        cx: 0,
        cy: 0,
        opacity: 0,
      });
      gLinks.appendChild(dot);
      rec.flowDots.push(dot);
    }
  }
  rec.g.addEventListener("mouseenter", (e) => showTip(rec, e));
  rec.g.addEventListener("mousemove", (e) => moveTip(e));
  rec.g.addEventListener("mouseleave", hideTip);
  return rec;
}

function linkCoords(x, y, nodeR) {
  const dx = x - layout.cx;
  const dy = y - layout.cy;
  const d = Math.hypot(dx, dy) || 1;
  const ux = dx / d;
  const uy = dy / d;
  const cR = layout.coreR;
  return {
    x1: layout.cx + ux * cR,
    y1: layout.cy + uy * cR,
    x2: x - ux * nodeR,
    y2: y - uy * nodeR,
  };
}

function updateOrbit(rec, count) {
  if (!rec.orbit) return;
  const n = Math.min(8, count || 0);
  if (rec.orbit.childElementCount === n) return;
  rec.orbit.innerHTML = "";
  const r = 27;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2 - Math.PI / 2;
    rec.orbit.appendChild(
      svgEl("circle", {
        class: "orbit-dot",
        cx: (Math.cos(a) * r).toFixed(2),
        cy: (Math.sin(a) * r).toFixed(2),
        r: 1.8,
      })
    );
  }
}

function linkClass(t) {
  if (t.kind === "tool") return `link tool ${t.status}${t.hot && t.status !== "running" ? " hot" : ""}`;
  if (t.kind === "plan") return `link plan ${t.status === "running" ? "active" : ""}`;
  if (t.kind === "sub") return `link sub ${t.status === "running" ? "active" : ""} ${t.status === "error" ? "error" : ""}`;
  return "link sig";
}

function syncAll(targets) {
  const seen = new Set();
  for (const t of targets) {
    seen.add(t.key);
    let rec = recs.get(t.key);
    if (!rec) {
      rec = createRec(t.kind);
      rec.key = t.key;
      recs.set(t.key, rec);
    }
    const wasParked = !!(rec.datum && rec.datum.parked);
    rec.datum = t.datum;
    rec.x = t.x;
    rec.y = t.y;

    moveTo(rec, t.x, t.y);
    let cls = `node ${t.kind} ${t.status || ""}`;
    if (t.tone) cls += ` ${t.tone}`;
    if (t.hot) cls += " hot";
    if (t.parked) cls += " parked";
    rec.g.setAttribute("class", rec.fresh ? cls + " spawn" : cls);
    if (rec.fresh) {
      rec.fresh = false;
      const el = rec.g;
      setTimeout(() => el.classList.remove("spawn"), 680);
    }

    const nodeR = t.kind === "tool" ? (t.parked ? 17 : 19) : t.kind === "sig" ? 22 : 24;
    rec.nodeR = nodeR;

    if (rec.kind === "tool") {
      if (rec.lastStatus === "running" && t.status !== "running" && rec.pos) {
        spawnShock(rec.pos.x, rec.pos.y, t.status);
        if (t.status !== "error") playToolSfx();
      }
      rec.lastStatus = t.status;
    }

    rec.link.setAttribute("class", linkClass(t));
    rec.link.style.opacity = t.parked ? "0" : "";
    if (t.kind === "tool" && t.hot && !t.parked && wasParked) rec.growT0 = performance.now();

    if (t.kind === "tool") {
      rec.ico.setAttribute("href", `#o-${t.icon || "cpu"}`);
      rec.name.textContent = clip(t.label, 9);
      rec.name.setAttribute("y", t.parked ? 24 : 28);
      const c = t.count || 0;
      if (c > 1) {
        rec.count.setAttribute("opacity", "1");
        rec.countText.setAttribute("opacity", "1");
        rec.countText.textContent = c > 99 ? "99+" : String(c);
      } else {
        rec.count.setAttribute("opacity", "0");
        rec.countText.setAttribute("opacity", "0");
      }
      for (const dot of rec.flowDots) {
        if (t.parked) {
          dot.setAttribute("opacity", "0");
          dot.setAttribute("class", "flow-dot parked");
        } else {
          dot.setAttribute("class", `flow-dot ${t.status}`);
        }
      }
    } else if (t.kind === "plan") {
      rec.ico.setAttribute("href", `#o-${t.icon || "circle"}`);
      rec.name.textContent = clip(t.label, 8);
    } else if (t.kind === "sub") {
      rec.ico.setAttribute("href", "#o-bot");
      rec.name.textContent = clip(t.label, 10);
      updateOrbit(rec, (t.datum && t.datum.tools) || 0);
    } else if (t.kind === "sig") {
      rec.val.textContent = t.value;
      rec.name.textContent = t.label;
    }
  }

  for (const [key, rec] of [...recs]) {
    if (seen.has(key) || rec.leaving) continue;
    rec.leaving = true;
    rec.link.style.transition = "opacity 0.5s ease";
    rec.link.style.opacity = "0";
    for (const dot of rec.flowDots) dot.setAttribute("opacity", "0");

    if (rec.kind === "plan" || rec.kind === "sub") {
      // 任务/子代理结束：沿随机弧线甩飞、放大旋转、慢慢消失
      const p = rec.pos || { x: rec.x ?? layout.cx, y: rec.y ?? layout.cy };
      const dx = p.x - layout.cx;
      const dy = p.y - layout.cy;
      const d = Math.hypot(dx, dy) || 1;
      const fly = 180 + Math.random() * 140;
      const bend = (Math.random() > 0.5 ? 1 : -1) * (80 + Math.random() * 130);
      rec.g.style.transition = "none";
      rec.anim = {
        fx: p.x,
        fy: p.y,
        cx: p.x + (dx / d) * fly * 0.55 + (-dy / d) * bend,
        cy: p.y + (dy / d) * fly * 0.55 + (dx / d) * bend,
        x: p.x + (dx / d) * fly,
        y: p.y + (dy / d) * fly,
        t0: performance.now(),
        dur: 1100 + Math.random() * 500,
        fade: true,
        spin: (Math.random() > 0.5 ? 1 : -1) * (160 + Math.random() * 220),
      };
      setTimeout(() => {
        rec.g.remove();
        rec.link.remove();
        recs.delete(key);
      }, 1700);
    } else {
      rec.g.style.opacity = "0";
      setTimeout(() => {
        rec.g.remove();
        rec.link.remove();
        for (const dot of rec.flowDots) dot.remove();
        recs.delete(key);
      }, 420);
    }
  }
}

/* ---------------- 位置动画：弧线轨迹 + 缓入缓出 ---------------- */
const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

function moveTo(rec, x, y) {
  if (!rec.pos) {
    rec.pos = { x, y };
    rec.g.style.transform = `translate(${x.toFixed(1)}px,${y.toFixed(1)}px)`;
    updateLink(rec);
    return;
  }
  if (rec.tx != null && Math.abs(rec.tx - x) < 1 && Math.abs(rec.ty - y) < 1) return;

  const fx = rec.pos.x;
  const fy = rec.pos.y;
  const dx = x - fx;
  const dy = y - fy;
  const dist = Math.hypot(dx, dy);
  if (dist < 1.5) {
    rec.tx = x;
    rec.ty = y;
    rec.pos = { x, y };
    return;
  }
  const bend = (Math.random() > 0.5 ? 1 : -1) * dist * (0.16 + Math.random() * 0.26);
  rec.tx = x;
  rec.ty = y;
  rec.anim = {
    fx,
    fy,
    cx: (fx + x) / 2 + (-dy / dist) * bend,
    cy: (fy + y) / 2 + (dx / dist) * bend,
    x,
    y,
    t0: performance.now(),
    dur: 820 + Math.random() * 520,
    fade: false,
    spin: 0,
  };
}

function updateLink(rec) {
  if (!rec.pos) return;
  const lc = linkCoords(rec.pos.x, rec.pos.y, rec.nodeR || 17);
  let x2 = lc.x2;
  let y2 = lc.y2;
  if (rec.growT0) {
    // 连线从核心向外生长，不瞬间冒出
    const k = Math.min(1, (performance.now() - rec.growT0) / 520);
    const e = 1 - Math.pow(1 - k, 3);
    x2 = lc.x1 + (lc.x2 - lc.x1) * e;
    y2 = lc.y1 + (lc.y2 - lc.y1) * e;
    if (k >= 1) rec.growT0 = 0;
  }
  rec.ep = { x1: lc.x1, y1: lc.y1, x2, y2 };
  rec.link.setAttribute("x1", lc.x1.toFixed(1));
  rec.link.setAttribute("y1", lc.y1.toFixed(1));
  rec.link.setAttribute("x2", x2.toFixed(1));
  rec.link.setAttribute("y2", y2.toFixed(1));
}

function moveLoop() {
  const now = performance.now();
  for (const rec of recs.values()) {
    const a = rec.anim;
    if (a) {
      const k = Math.min(1, (now - a.t0) / a.dur);
      const e = easeInOutCubic(k);
      const ie = 1 - e;
      const x = ie * ie * a.fx + 2 * ie * e * a.cx + e * e * a.x;
      const y = ie * ie * a.fy + 2 * ie * e * a.cy + e * e * a.y;
      rec.pos = { x, y };
      if (a.fade) {
        rec.g.style.opacity = String(Math.max(0, 1 - e));
        rec.g.style.transform = `translate(${x.toFixed(1)}px,${y.toFixed(1)}px) rotate(${(a.spin * e).toFixed(0)}deg) scale(${(1 + 0.4 * e).toFixed(2)})`;
      } else {
        rec.g.style.transform = `translate(${x.toFixed(1)}px,${y.toFixed(1)}px)`;
      }
      if (k >= 1) rec.anim = null;
    }
    if (rec.pos && !rec.leaving) updateLink(rec);
  }
  requestAnimationFrame(moveLoop);
}

/* ---------------- 往返光点（工具 ↔ AGENT） ---------------- */
function flowLoop() {
  if (compactMode) {
    requestAnimationFrame(flowLoop);
    return;
  }
  const now = performance.now();
  for (const rec of recs.values()) {
    if (rec.kind !== "tool" || !rec.flowDots.length || !rec.ep) continue;
    if (!rec.datum || rec.datum.parked || !rec.datum.hot) {
      for (const dot of rec.flowDots) dot.setAttribute("opacity", "0");
      continue;
    }
    const running = rec.datum.status === "running";
    const period = running ? 1100 : 2400;
    const base = running ? 0.5 : 0.25;
    const amp = running ? 0.5 : 0.35;
    const { x1, y1, x2, y2 } = rec.ep;
    rec.flowDots.forEach((dot, i) => {
      const t = (((now / period + rec.phase + i / rec.flowDots.length) % 1) + 1) % 1;
      const u = t < 0.5 ? t * 2 : (1 - t) * 2; // 三角波：0→1→0
      dot.setAttribute("cx", (x1 + (x2 - x1) * u).toFixed(1));
      dot.setAttribute("cy", (y1 + (y2 - y1) * u).toFixed(1));
      dot.setAttribute("opacity", (base + amp * u).toFixed(2));
    });
  }
  requestAnimationFrame(flowLoop);
}

/* ---------------- 完成庆祝：核心由橙转绿的熄火特效 ---------------- */
function celebrateDone() {
  const { cx, cy } = layout;
  const obs = $("obs");
  obs.classList.remove("finishing");
  void obs.offsetWidth;
  obs.classList.add("finishing");
  setTimeout(() => obs.classList.remove("finishing"), 2600);

  // 多层扩散环：三圈细环 + 两圈宽光晕环
  [
    { d: 0, wide: false },
    { d: 140, wide: false },
    { d: 300, wide: false },
    { d: 470, wide: true },
    { d: 680, wide: true },
  ].forEach(({ d, wide }) => {
    setTimeout(() => {
      const ring = svgEl("circle", {
        class: "core-ripple" + (wide ? " wide" : ""),
        cx: cx.toFixed(1),
        cy: cy.toFixed(1),
        r: 46,
      });
      gFx.appendChild(ring);
      setTimeout(() => ring.remove(), wide ? 2000 : 1500);
    }, d);
  });

  // 爆发射线：从核心向外抽出的细长光束
  const rays = 12;
  for (let i = 0; i < rays; i++) {
    const a = (i / rays) * Math.PI * 2 + Math.random() * 0.14;
    const len = Math.round(100 + Math.random() * 140);
    const ray = svgEl("line", {
      class: "burst-ray" + (i % 3 === 0 ? " pale" : ""),
      x1: cx.toFixed(1),
      y1: cy.toFixed(1),
      x2: (cx + Math.cos(a) * len).toFixed(1),
      y2: (cy + Math.sin(a) * len).toFixed(1),
    });
    ray.style.setProperty("--len", `${len}px`);
    ray.style.strokeDasharray = `${len}px`;
    ray.style.strokeDashoffset = `${len}px`;
    ray.style.animationDelay = `${(Math.random() * 0.08).toFixed(2)}s`;
    gFx.appendChild(ray);
    setTimeout(() => ray.remove(), 1400);
  }

  // 两波粒子：近处密集爆发 + 远处余烬
  const spawnBurst = (count, delay, minD, maxD, rMin, rMax) => {
    setTimeout(() => {
      for (let i = 0; i < count; i++) {
        const a = (i / count) * Math.PI * 2 + Math.random() * 0.4;
        const dist = minD + Math.random() * (maxD - minD);
        const dot = svgEl("circle", {
          class: "burst-dot" + (i % 4 === 0 ? " pale" : ""),
          cx: cx.toFixed(1),
          cy: cy.toFixed(1),
          r: (rMin + Math.random() * (rMax - rMin)).toFixed(1),
        });
        dot.style.setProperty("--tx", `${(Math.cos(a) * dist).toFixed(0)}px`);
        dot.style.setProperty("--ty", `${(Math.sin(a) * dist).toFixed(0)}px`);
        dot.style.animationDelay = `${(Math.random() * 0.16).toFixed(2)}s`;
        gFx.appendChild(dot);
        setTimeout(() => dot.remove(), 1600);
      }
    }, delay);
  };
  spawnBurst(42, 0, 90, 240, 1.5, 3.4);
  spawnBurst(30, 170, 170, 340, 1, 2.4);
}

/* ---------------- 会话压缩：整屏收缩成一团，压缩结束再爆开 ---------------- */
let lastCompactMs = 0;
let compactFxBusy = false;
let compactMode = false;

function maybeCompactionFx(data) {
  const cm = Number(data.compacted_at) || 0;
  if (!cm || cm === lastCompactMs) return;
  lastCompactMs = cm;
  if (Date.now() - cm > 8000 || compactFxBusy) return;
  runCompactionFx();
}

function runCompactionFx() {
  const obs = $("obs");
  compactFxBusy = true;
  compactMode = true;
  obs.classList.remove("blasting");
  obs.classList.add("compacting");

  setTimeout(() => {
    compactMode = false;
    obs.classList.remove("compacting");
    obs.classList.add("blasting");
    const { cx, cy } = layout;

    [0, 130, 280].forEach((d) =>
      setTimeout(() => {
        const ring = svgEl("circle", { class: "core-ripple amber", cx, cy, r: 42 });
        gFx.appendChild(ring);
        setTimeout(() => ring.remove(), 1500);
      }, d)
    );

    const n = 44;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2 + Math.random() * 0.3;
      const dist = 110 + Math.random() * 190;
      const dot = svgEl("circle", {
        class: "burst-dot amber" + (i % 5 === 0 ? " pale" : ""),
        cx,
        cy,
        r: (1.6 + Math.random() * 2.6).toFixed(1),
      });
      dot.style.setProperty("--tx", `${(Math.cos(a) * dist).toFixed(0)}px`);
      dot.style.setProperty("--ty", `${(Math.sin(a) * dist).toFixed(0)}px`);
      dot.style.animationDelay = `${(Math.random() * 0.16).toFixed(2)}s`;
      gFx.appendChild(dot);
      setTimeout(() => dot.remove(), 1700);
    }

    setTimeout(() => {
      obs.classList.remove("blasting");
      compactFxBusy = false;
    }, 1150);
  }, 3150);
}

/* ---------------- 冲击波 ---------------- */
function spawnShock(x, y, tone) {
  const ring = svgEl("circle", {
    class: `shock ${tone === "error" ? "error" : "done"}`,
    cx: x.toFixed(1),
    cy: y.toFixed(1),
    r: 12,
  });
  gFx.appendChild(ring);
  setTimeout(() => ring.remove(), 950);
}

/* ---------------- 火花：最近工具调用在外圈闪点 ---------------- */
function renderSparks(data, L) {
  gSparks.innerHTML = "";
  const now = Date.now();
  const tools = (data.tools || []).filter((t) => !SPECIAL.has(t.name)).slice(-30);
  for (const t of tools) {
    const ms = Date.parse(t.ts || "");
    if (Number.isNaN(ms)) continue;
    const age = now - ms;
    if (age > 90_000) continue;
    const a = hashStr(t.id) * Math.PI * 2;
    const r = L.R * (1.03 + hashStr(t.id + ":r") * 0.12);
    const running = t.status === "running";
    const op = running ? 0.95 : age < 5000 ? 0.8 : age < 30_000 ? 0.45 : 0.2;
    gSparks.appendChild(
      svgEl("circle", {
        class: "spark " + (running ? "running" : t.status === "error" ? "error" : "done"),
        cx: (L.cx + Math.cos(a) * r).toFixed(1),
        cy: (L.cy + Math.sin(a) * r).toFixed(1),
        r: running ? 2.6 : 1.8,
        opacity: op,
      })
    );
  }
}

/* ---------------- 分区数据 -> 目标 ---------------- */
function arc(items, startDeg, endDeg, R, L) {
  const n = items.length;
  return items.map((item, i) => {
    const t = n <= 1 ? 0.5 : i / (n - 1);
    const deg = startDeg + (endDeg - startDeg) * t;
    const rad = (deg * Math.PI) / 180;
    return { item, x: L.cx + Math.cos(rad) * R, y: L.cy + Math.sin(rad) * R };
  });
}

function emptyAt(deg, text, L) {
  const rad = (deg * Math.PI) / 180;
  return {
    key: "empty:" + text,
    kind: "sig",
    status: "",
    tone: "empty",
    label: text,
    value: "",
    x: L.cx + Math.cos(rad) * L.R,
    y: L.cy + Math.sin(rad) * L.R,
    datum: { kind: "sig", label: text, value: "" },
  };
}

function emptyAtXY(x, y, text) {
  return {
    key: "empty:" + text,
    kind: "sig",
    status: "",
    tone: "empty",
    label: text,
    value: "",
    x,
    y,
    datum: { kind: "sig", label: text, value: "" },
  };
}

function toolStatus(g) {
  // 只看最近一次调用的结果，历史失败不累积
  if (g.running > 0) return "running";
  return g.lastStatus === "error" ? "error" : "done";
}

/* 热工具：悬浮在 AGENT 周围，距离随机、角度带抖动 */
function hashStr(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967295;
}
function ringAround(items, L) {
  const n = items.length;
  return items.map((item, i) => {
    const base = n === 1 ? 170 : -90 + (360 / n) * i;
    const deg = base + (hashStr(item.name + ":a") - 0.5) * 34;
    const radius = Math.max(132, L.R * (0.52 + hashStr(item.name + ":b") * 0.32));
    const rad = (deg * Math.PI) / 180;
    return { item, x: L.cx + Math.cos(rad) * radius, y: L.cy + Math.sin(rad) * radius };
  });
}

/* 冷工具：在整盘上方横向排一行 */
function topRow(items, y, L) {
  const n = items.length;
  const step = Math.min(84, (L.w - 220) / Math.max(1, n));
  return items.map((item, i) => ({
    item,
    x: L.cx + (i - (n - 1) / 2) * step,
    y,
  }));
}

function buildToolTargets(tools, data, L) {
  const map = new Map();
  const now = Date.now();
  for (const t of tools) {
    if (SPECIAL.has(t.name)) continue;
    let g = map.get(t.name);
    if (!g) {
      g = { name: t.name, count: 0, running: 0, summary: "", lastMs: 0, lastStatus: "" };
      map.set(t.name, g);
    }
    g.count++;
    if (t.status === "running") g.running++;
    if (t.summary) g.summary = t.summary;
    const ms = Date.parse(t.ts || "");
    if (!Number.isNaN(ms) && ms >= g.lastMs) {
      g.lastMs = ms;
      g.lastStatus = t.status;
    }
  }
  const list = [...map.values()].sort((a, b) => {
    const ia = TOOL_ORDER.indexOf(a.name);
    const ib = TOOL_ORDER.indexOf(b.name);
    const wa = ia < 0 ? 100 : ia;
    const wb = ib < 0 ? 100 : ib;
    return wa - wb || a.name.localeCompare(b.name);
  });

  const parked = list.filter(
    (g) => g.running === 0 && !(g.lastMs > 0 && now - g.lastMs <= HOT_MS)
  );

  // 活动球：每一次工具调用各占一个球；running 或近 5 秒内发生的都浮上来
  const acts = [];
  for (const t of tools) {
    if (SPECIAL.has(t.name)) continue;
    const ms = Date.parse(t.ts || "");
    const running = t.status === "running";
    const fresh = !Number.isNaN(ms) && now - ms <= HOT_MS;
    if (!running && !fresh) continue;
    acts.push({ t, ms: Number.isNaN(ms) ? 0 : ms, running });
  }
  acts.sort((a, b) => b.running - a.running || b.ms - a.ms);

  const compactMs = Number(data.compacted_at) || 0;
  const compactLive = compactMs > 0 && now - compactMs <= 4_500;
  const picked = acts.slice(0, compactLive ? 9 : 10).reverse();

  // 同一工具挑一颗"代表"球：顶部待命球直接飞下来服役，结束后沿原路飞回
  const repByTool = new Map();
  for (const p of picked) {
    const cur = repByTool.get(p.t.name);
    if (!cur || p.ms > cur.ms) repByTool.set(p.t.name, p);
  }

  const ringItems = [];
  if (compactLive) ringItems.push({ name: "compact", compact: true, ms: compactMs });
  for (const p of picked) ringItems.push({ name: p.t.id, act: p });

  const toParked = (g, x, y) => {
    const st = toolStatus(g);
    return {
      key: "tool:" + g.name,
      kind: "tool",
      status: st,
      hot: false,
      parked: true,
      icon: TOOL_ICONS[g.name] || "cpu",
      label: g.name,
      count: g.count,
      x,
      y,
      datum: { kind: "tool", name: g.name, count: g.count, status: st, summary: g.summary, hot: false },
    };
  };

  const actTargets = ringAround(ringItems, L).map(({ item, x, y }) => {
    if (item.compact) {
      return {
        key: "act:compact",
        kind: "tool",
        status: "running",
        hot: true,
        icon: "layers",
        label: "会话压缩",
        count: 1,
        x,
        y,
        datum: { kind: "tool", activity: true, name: "会话压缩", count: 1, status: "running", summary: "上下文压缩中" },
      };
    }
    const t = item.act.t;
    const st = t.status === "error" ? "error" : t.status === "running" ? "running" : "done";
    const label = ACTIVITY_LABELS[t.name] || t.name;
    const owner = repByTool.get(t.name) === item.act;
    return {
      key: owner ? "tool:" + t.name : "act:" + t.id,
      kind: "tool",
      status: st,
      hot: true,
      icon: TOOL_ICONS[t.name] || "cpu",
      label,
      count: 1,
      x,
      y,
      datum: {
        kind: "tool",
        activity: true,
        name: label,
        raw: t.name,
        count: 1,
        status: st,
        summary: t.summary,
      },
    };
  });

  const parkT = topRow(parked, 96, L).map(({ item, x, y }) => toParked(item, x, y));
  return [...actTargets, ...parkT];
}

function planRank(s) {
  return s === "in_progress" || s === "running" ? 0 : s === "completed" ? 2 : 1;
}

function buildPlanTargets(tasks, L) {
  const active = (tasks || []).filter((t) => t.status !== "deleted" && t.status !== "completed");
  const list = [...active].sort((a, b) => planRank(a.status) - planRank(b.status)).slice(0, 10);
  return arc(list, 220, 320, L.R, L).map(({ item: t, x, y }) => {
    const st = t.status === "in_progress" || t.status === "running" ? "running" : "pending";
    return {
      key: "plan:" + t.id,
      kind: "plan",
      status: st,
      icon: st === "running" ? "activity" : "circle",
      label: t.subject || "任务",
      x,
      y,
      datum: { kind: "plan", subject: t.subject || "任务", active: t.active_form || "", status: t.status },
    };
  });
}

function buildSubTargets(subs, L) {
  // 只显示在跑或出错的子代理；完成的自行离场
  const list = (subs || []).filter((s) => s.status === "running" || s.status === "error").slice(0, 6);
  return arc(list, 334, 408, L.R, L).map(({ item: s, x, y }) => ({
    key: "sub:" + s.id,
    kind: "sub",
    status: s.status === "error" ? "error" : s.status === "running" ? "running" : "done",
    label: s.kind || "agent",
    x,
    y,
    datum: s,
  }));
}

function buildSigTargets(data, L) {
  const tok = data.tokens || {};
  const total = (tok.input || 0) + (tok.output || 0) + (tok.cache_read || 0) + (tok.cache_creation || 0);

  const bottom = [
    { label: "TOKEN", value: fmtTokens(total), tone: "accent" },
    { label: "MSG", value: String(data.message_count || 0), tone: "teal" },
    { label: "TURN", value: fmtDur(data.turn_ms), tone: "" },
    { label: "BRANCH", value: data.branch ? clip(data.branch, 6) : "—", tone: "" },
  ];

  return arc(bottom, 58, 122, L.R, L).map(({ item, x, y }) => ({
    key: "sig:" + item.label,
    kind: "sig",
    status: "",
    tone: item.tone,
    label: item.label,
    value: item.value,
    x,
    y,
    datum: { kind: "sig", label: item.label, value: item.value },
  }));
}

function renderGraph(data) {
  const L = layout;
  let toolTargets = buildToolTargets(data.tools || [], data, L);
  let planTargets = buildPlanTargets(data.tasks || [], L);
  let subTargets = buildSubTargets(data.subagents || [], L);
  const sigTargets = buildSigTargets(data, L);

  renderSparks(data, L);

  if (!toolTargets.length) toolTargets = [emptyAtXY(L.cx, 96, "无工具")];
  if (!planTargets.length) planTargets = [emptyAt(270, "无计划", L)];
  if (!subTargets.length) subTargets = [emptyAt(360, "无子代理", L)];

  syncAll([...toolTargets, ...planTargets, ...subTargets, ...sigTargets]);
  gCore.setAttribute("transform", `translate(${L.cx},${L.cy})`);
}

/* ---------------- Tooltip ---------------- */
function showTip(rec, e) {
  const d = rec.datum;
  if (!d) return;
  let html = "";
  if (d.kind === "tool") {
    const st = d.status === "running" ? "执行中" : d.status === "error" ? "失败" : "完成";
    if (d.activity) {
      html = `<div class="tt-name">${esc(d.name)} · ${st}</div>`;
      if (d.summary) html += `<div class="tt-sum">${esc(d.summary)}</div>`;
      if (d.raw && d.raw !== d.name) html += `<div class="tt-sum">${esc(d.raw)}</div>`;
    } else {
      html = `<div class="tt-name">${esc(d.name)} ×${d.count} · ${st}</div>`;
      if (d.summary) html += `<div class="tt-sum">${esc(d.summary)}</div>`;
    }
  } else if (d.kind === "plan") {
    const st = d.status === "completed" ? "完成" : d.status === "in_progress" || d.status === "running" ? "进行中" : "待办";
    html = `<div class="tt-name">计划 · ${st}</div><div class="tt-sum">${esc(d.subject)}</div>`;
    if (d.active && d.active !== d.subject) html += `<div class="tt-sum">${esc(d.active)}</div>`;
  } else if (d.kind === "sub") {
    const st = d.status === "error" ? "失败" : d.status === "running" ? "运行中" : "完成";
    html = `<div class="tt-name">子代理 · ${esc(d.kind || "agent")} · ${st}</div>`;
    if (d.description) html += `<div class="tt-sum">${esc(d.description)}</div>`;
    html += `<div class="tt-sum">${d.tools || 0} 工具 · ${d.messages || 0} 消息</div>`;
  } else {
    html = `<div class="tt-name">${esc(d.label)}</div><div class="tt-sum">${esc(d.value)}</div>`;
  }
  tooltip.innerHTML = html;
  tooltip.classList.remove("hidden");
  moveTip(e);
}
function moveTip(e) {
  tooltip.style.left = `${e.clientX}px`;
  tooltip.style.top = `${e.clientY}px`;
}
function hideTip() {
  tooltip.classList.add("hidden");
  tooltip.classList.remove("shell-tip");
}

/* ---------------- HUD ---------------- */
let prevState = "idle";

function renderHeader(data) {
  const busy = !!data.agent_running;
  // 思考态优先于运行态：本轮未结束但没有任何工具/子代理在跑时显示思考小球
  const thinking = busy && !!data.thinking;
  const running = busy && !thinking;
  const title = data.title || target?.title || "Agent 观测";
  $("obs-title").textContent = title;
  document.title = `Agent 观测 · ${title}`;
  $("live-dot").classList.toggle("running", busy);
  $("obs").classList.toggle("running", running);
  $("obs").classList.toggle("thinking", thinking);
  $("obs").classList.toggle("idle", !busy && !thinking);

  const state = thinking ? "thinking" : running ? "running" : "idle";
  if (prevState !== "idle" && state === "idle") {
    // 任务全部结束：token 计数立即收尾到位
    snapPanel = true;
    snapBalls = true;
    celebrateDone();
    flyTokenToPanel();
    playSfx("done");
  } else if (state !== "idle") {
    if (tokenHidden) showTokenSat();
  } else if (!tokenHidden) {
    hideTokenInstant();
  }
  prevState = state;
  const stateLabel = running ? "运行中" : thinking ? "思考中" : "空闲";
  const chips = [];
  chips.push(`<span class="chip chip-status ${state}"><i class="dot"></i>${stateLabel}</span>`);
  if (data.model) chips.push(`<span class="chip">${svgIcon("cpu")}${esc(data.model)}</span>`);
  chips.push(`<span class="chip">${esc((data.id || "").slice(0, 8))}</span>`);
  chips.push(`<span class="chip">${esc(fmtClock(data.updated))}</span>`);
  $("obs-chips").innerHTML = chips.join("");
}

/* shell 小球：右侧竖排，带碰撞体积，互相碰开时有轻微弹跳 */
const shellEls = new Map(); // id -> { el, y, v }
let shellHovered = null;
let shellRAF = 0;
let shellLast = 0;

const SHELL_R = 17; // 碰撞半径（比视觉 14px 略大，留出体积感）
const SHELL_STEP = 42; // 相邻球的标称间距

function shellTip(el) {
  const label = el.dataset.label || "";
  tooltip.innerHTML = `<div class="tt-sum">${esc(label)}</div>`;
  tooltip.classList.add("shell-tip");
  tooltip.classList.remove("hidden");
  const r = el.getBoundingClientRect();
  tooltip.style.left = `${r.left - 10}px`;
  tooltip.style.top = `${r.top + r.height / 2}px`;
}

function shellTick(now) {
  const bodies = [...shellEls.values()];
  if (!bodies.length) {
    shellRAF = 0;
    return;
  }
  const dt = Math.min(2.5, Math.max(0.4, (now - shellLast) / 16.667 || 1));
  shellLast = now;
  const n = bodies.length;
  const H = window.innerHeight;
  const step = Math.min(SHELL_STEP, (H * 0.62) / Math.max(1, n - 1));
  const cy = H / 2;

  for (let i = 0; i < n; i++) {
    const b = bodies[i];
    b.target = cy + (i - (n - 1) / 2) * step;
    // 弹簧回位 + 阻尼：过冲产生轻微弹跳
    b.v += (b.target - b.y) * 0.075 * dt;
    b.v *= Math.pow(0.86, dt);
    b.y += b.v * dt;
  }

  // 一维碰撞：分出重叠并把相向速度弹开
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const a = bodies[i];
      const b = bodies[j];
      const d = b.y - a.y;
      const dist = Math.abs(d);
      if (dist >= SHELL_R * 2) continue;
      const dir = d === 0 ? (j % 2 ? 1 : -1) : Math.sign(d);
      const push = (SHELL_R * 2 - dist) / 2;
      a.y -= dir * push;
      b.y += dir * push;
      const rel = b.v - a.v;
      if (rel * dir < 0) {
        const imp = -(1 + 0.45) * rel / 2;
        a.v -= imp;
        b.v += imp;
      } else {
        a.v -= dir * 0.9;
        b.v += dir * 0.9;
      }
    }
  }

  for (const b of bodies) {
    const min = 86;
    const max = H - 86;
    if (b.y < min) {
      b.y = min;
      b.v = Math.abs(b.v) * 0.5;
    } else if (b.y > max) {
      b.y = max;
      b.v = -Math.abs(b.v) * 0.5;
    }
    b.el.style.setProperty("--y", `${b.y - 14}px`);
  }
  shellRAF = requestAnimationFrame(shellTick);
}

function shellStart() {
  if (shellRAF) return;
  shellLast = performance.now();
  shellRAF = requestAnimationFrame(shellTick);
}

function renderShells(data) {
  const list = Array.isArray(data.shells) ? data.shells : [];
  const root = $("shell-dots");
  const seen = new Set();
  for (const s of list) {
    if (!s || !s.id) continue;
    seen.add(s.id);
    let b = shellEls.get(s.id);
    if (!b) {
      const el = document.createElement("span");
      el.className = "shell-dot";
      el.innerHTML = '<span class="shell-core"><svg><use href="#o-terminal"/></svg></span>';
      el.addEventListener("mouseenter", () => {
        shellHovered = el;
        shellTip(el);
      });
      el.addEventListener("mouseleave", () => {
        shellHovered = null;
        hideTip();
      });
      root.appendChild(el);
      requestAnimationFrame(() => el.classList.add("in"));
      // 新球加入：轻轻撞一下邻居，弹一弹
      for (const other of shellEls.values()) {
        other.v += (Math.random() * 2 - 1) * 1.4;
      }
      b = { el, y: window.innerHeight / 2, v: (Math.random() * 2 - 1) * 1.2 };
      el.style.setProperty("--y", `${b.y - 14}px`);
      shellEls.set(s.id, b);
    }
    b.el.dataset.label = s.label || "";
  }
  for (const [id, b] of shellEls) {
    if (!seen.has(id)) {
      if (shellHovered === b.el) {
        shellHovered = null;
        hideTip();
      }
      b.el.remove();
      shellEls.delete(id);
    }
  }
  if (shellEls.size) shellStart();
}

function renderToolsHud(data) {
  $("tool-counters").innerHTML = `
    <span class="tc"><b>${data.tool_total || 0}</b>总计</span>
    <span class="tc done"><b>${data.tool_done || 0}</b>完成</span>
    <span class="tc error"><b>${data.tool_error || 0}</b>失败</span>
    <span class="tc running ${data.tool_running ? "is-live" : ""}"><b>${data.tool_running || 0}</b>运行</span>`;
}

/* ---------------- 速率仪表盘 ---------------- */
let gaugeInited = false;
let gaugeSamples = [];
let gaugeRate = 0;
const GAUGE_WINDOW_MS = 12000;
// 量程固定 10 万 tok/s：实测活跃期窗口速率中位数约 2.6 万、90 分位约 7 万，
// 峰值偶尔冲到 20 万以上；固定量程避免指针因量程重算而乱跳
const GAUGE_MAX = 100000;

function initGauge() {
  const ticks = $("gauge-ticks");
  if (!ticks || ticks.childElementCount) return;
  const cx = 100, cy = 104, r1 = 57, r2 = 64;
  for (let i = 0; i <= 10; i++) {
    const a = ((-90 + (i / 10) * 180) * Math.PI) / 180;
    ticks.appendChild(
      svgEl("line", {
        class: i >= 7 ? "g-tick hot" : "g-tick",
        x1: (cx + Math.cos(a) * r1).toFixed(2),
        y1: (cy + Math.sin(a) * r1).toFixed(2),
        x2: (cx + Math.cos(a) * r2).toFixed(2),
        y2: (cy + Math.sin(a) * r2).toFixed(2),
      })
    );
  }
}

function updateGauge(total, live) {
  const now = Date.now();
  if (!live) {
    // 全部任务完成：速率直接归零，窗口清空，下一次开工重新起算
    gaugeInited = false;
    gaugeSamples = [];
    gaugeRate = 0;
  } else if (!gaugeInited) {
    gaugeInited = true;
    gaugeSamples = [{ t: now, v: total }];
  } else {
    const last = gaugeSamples[gaugeSamples.length - 1];
    // 切会话或数据回退时重置窗口
    if (total < last.v) {
      gaugeSamples = [{ t: now, v: total }];
      gaugeRate = 0;
    } else gaugeSamples.push({ t: now, v: total });
    // 只保留窗口内的样本，停涨后指针会随窗口滑动自然回落
    while (gaugeSamples.length > 2 && now - gaugeSamples[0].t > GAUGE_WINDOW_MS) {
      gaugeSamples.shift();
    }
    const first = gaugeSamples[0];
    const span = (now - first.t) / 1000;
    const inst = span >= 3 ? Math.max(0, total - first.v) / span : gaugeRate;
    // 窗口平均再叠一层指数平滑，抹平单次突发的毛刺
    gaugeRate += (inst - gaugeRate) * 0.3;
    if (gaugeRate < 3) gaugeRate = 0;
  }

  const p = gaugeRate <= 0 ? 0 : Math.min(1, gaugeRate / GAUGE_MAX);
  const needle = $("gauge-needle");
  const arc = $("gauge-arc");
  const val = $("gauge-val");
  if (needle) needle.style.transform = `rotate(${(-90 + p * 180).toFixed(1)}deg)`;
  if (arc) {
    arc.style.strokeDashoffset = (100 - p * 100).toFixed(2);
    arc.style.stroke = p > 0.72 ? "var(--danger)" : p > 0.42 ? "var(--accent-2)" : "var(--teal)";
  }
  if (val) {
    // 读数取整到千位，避免个位数跳动分散注意
    val.textContent =
      gaugeRate >= 10000
        ? Math.round(gaugeRate / 1000) + "k"
        : gaugeRate >= 1000
          ? (gaugeRate / 1000).toFixed(1) + "k"
          : String(Math.round(gaugeRate));
  }
}

function renderTokens(data) {
  const tok = data.tokens || {};
  const total = (tok.input || 0) + (tok.output || 0) + (tok.cache_read || 0) + (tok.cache_creation || 0);
  const cacheBase = (tok.input || 0) + (tok.cache_read || 0) + (tok.cache_creation || 0);
  const hit = cacheBase > 0 ? ((tok.cache_read || 0) / cacheBase) * 100 : 0;
  $("token-counters").innerHTML = `
    <span class="tc wide"><b id="turn-token-val">${Math.round(tokenShown)}</b>本轮累计</span>
    <span class="tc"><b>${fmtTokens(total)}</b>总消耗</span>
    <span class="tc inp"><b>${fmtTokens(tok.input || 0)}</b>输入</span>
    <span class="tc out"><b>${fmtTokens(tok.output || 0)}</b>输出</span>
    <span class="tc"><b>${fmtTokens(tok.cache_read || 0)}</b>缓存读</span>
    <span class="tc"><b>${fmtTokens(tok.cache_creation || 0)}</b>缓存写</span>
    <span class="tc hit"><b>${hit > 0 ? hit.toFixed(1) + "%" : "—"}</b>命中率</span>`;
  updateGauge(total, !!data.agent_running);
}

/* ---------------- 背景命令终端 ---------------- */
const termFeed = $("term-feed");
const TERM_MAX = 90;
const TERM_LINE_H = 22;
const TERM_ENTER = 6;
const TERM_FADE = 90;
const TERM_POLL_SEC = 1.4;
const termSeen = new Set();
const termRows = [];
let termSeeded = false;
let termRate = 0;
let termSpeed = 16;
let termRunning = false;
let termLastFrame = 0;
let termCursor = -TERM_LINE_H;
let termExitY = 0;

// 与 CSS 中 --term-floor 的 clamp(64px, 10vh, 104px) 保持一致
function termFloor() {
  return Math.round(Math.min(104, Math.max(64, window.innerHeight * 0.1)));
}
function termEntryY() {
  return -(termFloor() + TERM_LINE_H + TERM_ENTER);
}

function termTime(ts) {
  const ms = Date.parse(ts || "");
  return Number.isNaN(ms) ? "--:--:--" : timeFmt.format(new Date(ms));
}

function termItems(data) {
  if (Array.isArray(data.feed) && data.feed.length) return data.feed;
  return (data.tools || []).map((t) => ({
    id: "t:" + t.id,
    kind: "tool",
    name: t.name,
    text: t.summary,
    status: t.status,
    ts: t.ts,
  }));
}

function termAdd(item, y) {
  const el = document.createElement("div");
  const isTool = item.kind === "tool";
  const label = isTool ? item.name : item.kind === "user" ? "USER" : "CLAUDE";
  const cmd = isTool
    ? (item.name === "Bash" ? "$ " + (item.text || "") : item.text || "")
    : item.text || "";
  el.className = "term-line" + (isTool ? "" : " kind-" + item.kind);
  el.innerHTML =
    `<span class="term-ts">${termTime(item.ts)}</span>` +
    `<span class="term-tool">${esc(label)}</span>` +
    (cmd ? `<span class="term-cmd${isTool && item.name === "Bash" ? " cmd" : ""}">${esc(cmd)}</span>` : "");
  if (isTool && item.status === "running") el.classList.add("live");
  if (isTool && item.status === "error") el.classList.add("err");
  el.style.transform = `translate3d(0, ${(-y).toFixed(1)}px, 0)`;
  termFeed.appendChild(el);
  termRows.push({ el, id: item.id, y });
}

function updateTerm(data) {
  const items = termItems(data);
  termRunning = !!data.agent_running;
  const entryY = termEntryY();
  if (!termSeeded) {
    // 启动时把已有历史全部记为已读，不渲染也不滚动；
    // 只有观测窗口打开后新产生的命令才从底部慢慢浮上来
    termSeeded = true;
    for (const it of items) termSeen.add(it.id);
    termCursor = entryY;
    return;
  }
  let n = 0;
  for (const it of items) {
    if (termSeen.has(it.id)) continue;
    termSeen.add(it.id);
    // 始终从底边下方进入；上一行若已升起，则紧接其下方或回到入口处
    const y = Math.min(termCursor, entryY);
    termAdd(it, y);
    termCursor = y - TERM_LINE_H;
    if (++n >= 12) break;
  }
  termRate = n ? termRate * 0.6 + (n / TERM_POLL_SEC) * 0.4 : termRate * 0.82;
  // 只回收已淡出视野的行，绝不在中途删掉可见行
  while (termRows.length > TERM_MAX) {
    if (termRows[0].y <= termExitY + 2) break;
    termRows.shift().el.remove();
  }
  const byId = new Map(items.filter((it) => it.kind === "tool").map((it) => [it.id, it]));
  for (const row of termRows) {
    const it = byId.get(row.id);
    if (!it) continue;
    row.el.classList.toggle("live", it.status === "running");
    row.el.classList.toggle("err", it.status === "error");
  }
}

function termLoop(now) {
  const dt = termLastFrame ? Math.min(0.05, (now - termLastFrame) / 1000) : 0;
  termLastFrame = now;
  if (compactMode) {
    requestAnimationFrame(termLoop);
    return;
  }
  const target = Math.min(110, Math.max(16, 10 + termRate * 9 + (termRunning ? 6 : 0)));
  termSpeed += (target - termSpeed) * (1 - Math.exp(-dt / 0.9));
  if (!termRows.length) termRate *= Math.exp(-dt / 2.5);
  const dy = termSpeed * dt;
  const entryY = termEntryY();
  // 行顶边碰到视口顶部时的 y；越过后淡出并在顶部被裁掉
  const exitY = window.innerHeight - termFloor() - TERM_LINE_H;
  termExitY = exitY;
  if (termRows.length) termCursor += dy;
  else termCursor = Math.min(termCursor + dy, entryY);
  for (let i = termRows.length - 1; i >= 0; i--) {
    const row = termRows[i];
    row.y += dy;
    if (row.y > exitY + 8) {
      row.el.remove();
      termRows.splice(i, 1);
      continue;
    }
    row.el.style.transform = `translate3d(0, ${(-row.y).toFixed(1)}px, 0)`;
    const op = row.y > exitY - TERM_FADE ? Math.max(0, (exitY - row.y) / TERM_FADE) : 1;
    row.el.style.opacity = op < 1 ? op.toFixed(3) : "";
  }
  requestAnimationFrame(termLoop);
}

/* ---------------- 主流程 ---------------- */
function showOffline(msg) {
  $("offline").classList.remove("hidden");
  $("offline-text").textContent = msg;
}
function hideOffline() {
  $("offline").classList.add("hidden");
}

let lastData = null;

function renderAll(data) {
  lastData = data;
  renderHeader(data);
  renderShells(data);
  renderToolsHud(data);
  renderTokens(data);
  renderGraph(data);
  updateTerm(data);
  updateTokenTotal(data.turn_tokens || 0);
  updateTokenBalls(data);
  maybeCompactionFx(data);
}

async function refresh() {
  if (!target) {
    showOffline("未指定会话");
    return;
  }
  try {
    const data = await invoke("observer_snapshot", { dir: target.dir, id: target.id });
    hideOffline();
    renderAll(data);
  } catch (err) {
    showOffline(String(err ?? err));
  }
}

let timer = 0;
async function tick() {
  try {
    await refresh();
  } catch {
    // 单次刷新失败不能中断轮询
  }
  timer = setTimeout(tick, 1400);
}

// 窗口从后台切回时立刻补一次，不等下一个轮询周期
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refresh();
});

function onResize() {
  layout = computeLayout();
  renderSkeleton();
  initCore();
  if (lastData) renderGraph(lastData);
}
window.addEventListener("resize", onResize);

/* ---------------- 启动 ---------------- */
initSfx();
initSfxToggle();
initGauge();
layout = computeLayout();
renderSkeleton();
initCore();
requestAnimationFrame(moveLoop);
requestAnimationFrame(flowLoop);
requestAnimationFrame(termLoop);

if (target) {
  $("obs-title").textContent = target.title || "Agent 观测";
  tick();
} else {
  showOffline("未指定会话");
}
