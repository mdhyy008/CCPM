use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

use tauri::{Emitter, Manager};

mod manager;

fn projects_root() -> Option<PathBuf> {
    let home = std::env::var("USERPROFILE")
        .ok()
        .or_else(|| std::env::var("HOME").ok())?;
    let path = Path::new(&home).join(".claude").join("projects");
    if path.is_dir() {
        Some(path)
    } else {
        None
    }
}

fn safe_component(s: &str) -> bool {
    !s.is_empty()
        && !s.contains('/')
        && !s.contains('\\')
        && s != "."
        && s != ".."
        && !s.contains('\0')
}

fn parse_ts_ms(raw: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(raw)
        .ok()
        .map(|d| d.timestamp_millis())
}

fn file_mtime_ms(path: &Path) -> i64 {
    fs::metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max).collect();
    out.push_str("\n…（已截断）");
    out
}

fn collapse_ws(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn looks_like_injected(text: &str) -> bool {
    let t = text.trim_start();
    t.starts_with('<')
        || t.starts_with("Caveat:")
        || t.starts_with("[Request interrupted")
        || t.is_empty()
}

// 队列命令（用户中途插话）只要不是空、注入内容或斜杠命令，就算开启新一轮
fn queue_starts_turn(op: &str, content: &str) -> bool {
    let t = content.trim();
    op == "enqueue" && !t.is_empty() && !t.starts_with('/') && !looks_like_injected(t)
}

fn user_prompt_text(v: &serde_json::Value) -> Option<String> {
    if v.get("type").and_then(|t| t.as_str()) != Some("user") {
        return None;
    }
    if v.get("isMeta").and_then(|b| b.as_bool()).unwrap_or(false) {
        return None;
    }
    let content = v.get("message")?.get("content")?;
    let mut text = String::new();
    if let Some(s) = content.as_str() {
        text.push_str(s);
    } else if let Some(blocks) = content.as_array() {
        for block in blocks {
            if block.get("type").and_then(|t| t.as_str()) == Some("text") {
                if let Some(t) = block.get("text").and_then(|t| t.as_str()) {
                    text.push_str(t);
                    text.push('\n');
                }
            }
        }
    }
    let trimmed = text.trim();
    if looks_like_injected(trimmed) {
        return None;
    }
    Some(collapse_ws(trimmed))
}

fn read_first_cwd(project_dir: &Path) -> Option<String> {
    let entries = fs::read_dir(project_dir).ok()?;
    let mut files: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("jsonl"))
        .collect();
    files.sort();
    for file in files {
        let handle = fs::File::open(&file).ok()?;
        let reader = BufReader::new(handle);
        for line in reader.lines().take(200) {
            let Ok(line) = line else { continue };
            let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else {
                continue;
            };
            if let Some(cwd) = v.get("cwd").and_then(|c| c.as_str()) {
                if !cwd.trim().is_empty() {
                    return Some(cwd.to_string());
                }
            }
        }
    }
    None
}

#[derive(Serialize, Deserialize, Clone, Default)]
struct TokenStats {
    input: u64,
    output: u64,
    cache_read: u64,
    cache_creation: u64,
}

// 时间戳按中国时间（UTC+8）归入日期
fn day_key_cn(ms: i64) -> Option<String> {
    use chrono::{FixedOffset, TimeZone};
    let offset = FixedOffset::east_opt(8 * 3600)?;
    let dt = offset.timestamp_millis_opt(ms).single()?;
    Some(dt.format("%Y-%m-%d").to_string())
}

#[derive(Serialize, Deserialize, Clone)]
struct SessionMeta {
    id: String,
    title: String,
    started_at: i64,
    last_activity: i64,
    message_count: u64,
    branch: String,
    tokens: TokenStats,
    // 按天（中国时区）统计的 token 消耗，用于近 14 天柱状图
    #[serde(default)]
    token_days: BTreeMap<String, u64>,
}

const CACHE_VERSION: u32 = 4;

#[derive(Serialize, Deserialize, Default)]
struct SessionCache {
    version: u32,
    files: HashMap<String, CacheEntry>,
}

#[derive(Serialize, Deserialize)]
struct CacheEntry {
    size: u64,
    mtime: i64,
    meta: SessionMeta,
}

fn cache_path() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    Some(exe.parent()?.join("session-cache.json"))
}

fn load_cache() -> SessionCache {
    let empty = || SessionCache {
        version: CACHE_VERSION,
        files: HashMap::new(),
    };
    let Some(path) = cache_path() else {
        return empty();
    };
    let Ok(data) = fs::read_to_string(&path) else {
        return empty();
    };
    match serde_json::from_str::<SessionCache>(&data) {
        Ok(cache) if cache.version == CACHE_VERSION => cache,
        _ => empty(),
    }
}

fn save_cache(cache: &SessionCache) {
    let Some(path) = cache_path() else {
        return;
    };
    if let Ok(text) = serde_json::to_string(cache) {
        let _ = fs::write(&path, text);
    }
}

fn file_stat(path: &Path) -> (u64, i64) {
    fs::metadata(path)
        .ok()
        .map(|m| {
            let mtime = m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            (m.len(), mtime)
        })
        .unwrap_or((0, 0))
}

#[derive(Serialize, Clone)]
struct ProjectGroup {
    dir: String,
    name: String,
    path: String,
    started_at: i64,
    last_activity: i64,
    sessions: Vec<SessionMeta>,
}

#[derive(Serialize, Clone)]
struct ProjectList {
    root_missing: bool,
    groups: Vec<ProjectGroup>,
    // 全部项目按天汇总的 token 消耗（日期 -> token 数）
    token_days: BTreeMap<String, u64>,
}

fn scan_session_file(path: &Path, stem: &str) -> Option<SessionMeta> {
    let data = fs::read_to_string(path).ok()?;
    let mut title: Option<String> = None;
    let mut started_at: i64 = 0;
    let mut last_activity: i64 = 0;
    let mut message_count: u64 = 0;
    let mut branch = String::new();
    let mut tokens = TokenStats::default();
    let mut token_days: BTreeMap<String, u64> = BTreeMap::new();

    for line in data.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let kind = v.get("type").and_then(|t| t.as_str()).unwrap_or("");
        if kind == "user" || kind == "assistant" {
            message_count += 1;
        }
        if kind == "assistant" {
            if let Some(usage) = v.get("message").and_then(|m| m.get("usage")) {
                let num = |k: &str| usage.get(k).and_then(|t| t.as_u64()).unwrap_or(0);
                tokens.input += num("input_tokens");
                tokens.output += num("output_tokens");
                tokens.cache_read += num("cache_read_input_tokens");
                tokens.cache_creation += num("cache_creation_input_tokens");
                let used = num("input_tokens")
                    + num("output_tokens")
                    + num("cache_read_input_tokens")
                    + num("cache_creation_input_tokens");
                if used > 0 {
                    if let Some(key) = v
                        .get("timestamp")
                        .and_then(|t| t.as_str())
                        .and_then(parse_ts_ms)
                        .and_then(day_key_cn)
                    {
                        *token_days.entry(key).or_insert(0) += used;
                    }
                }
            }
        }
        if let Some(ts) = v.get("timestamp").and_then(|t| t.as_str()) {
            if let Some(ms) = parse_ts_ms(ts) {
                last_activity = last_activity.max(ms);
                if started_at == 0 || ms < started_at {
                    started_at = ms;
                }
            }
        }
        if let Some(b) = v.get("gitBranch").and_then(|b| b.as_str()) {
            if !b.is_empty() {
                branch = b.to_string();
            }
        }
        if title.is_none() {
            title = user_prompt_text(&v);
        }
    }

    if last_activity == 0 {
        last_activity = file_mtime_ms(path);
    }

    let title = title
        .map(|t| truncate_chars(&t, 120))
        .unwrap_or_else(|| format!("会话 {}", &stem[..8.min(stem.len())]));

    Some(SessionMeta {
        id: stem.to_string(),
        title,
        started_at,
        last_activity,
        message_count,
        branch,
        tokens,
        token_days,
    })
}

fn scan_projects() -> ProjectList {
    let Some(root) = projects_root() else {
        return ProjectList {
            root_missing: true,
            groups: Vec::new(),
            token_days: BTreeMap::new(),
        };
    };
    let Ok(entries) = fs::read_dir(&root) else {
        return ProjectList {
            root_missing: true,
            groups: Vec::new(),
            token_days: BTreeMap::new(),
        };
    };

    let cache = load_cache();
    let mut new_cache = SessionCache {
        version: CACHE_VERSION,
        files: HashMap::new(),
    };

    let mut groups: Vec<ProjectGroup> = Vec::new();

    for entry in entries.flatten() {
        let dir_path = entry.path();
        if !dir_path.is_dir() {
            continue;
        }
        let dir_name = entry.file_name().to_string_lossy().to_string();

        let mut sessions: Vec<SessionMeta> = Vec::new();
        if let Ok(files) = fs::read_dir(&dir_path) {
            for f in files.flatten() {
                let fp = f.path();
                if fp.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                    continue;
                }
                let stem = fp
                    .file_stem()
                    .map(|s| s.to_string_lossy().to_string())
                    .unwrap_or_default();
                let (size, mtime) = file_stat(&fp);
                let key = fp.to_string_lossy().to_string();
                let cached = cache
                    .files
                    .get(&key)
                    .filter(|e| e.size == size && e.mtime == mtime)
                    .map(|e| e.meta.clone());
                let meta = match cached {
                    Some(m) => Some(m),
                    None => scan_session_file(&fp, &stem),
                };
                if let Some(meta) = meta {
                    sessions.push(meta.clone());
                    new_cache.files.insert(
                        key,
                        CacheEntry {
                            size,
                            mtime,
                            meta,
                        },
                    );
                }
            }
        }

        if sessions.is_empty() {
            continue;
        }
        sessions.sort_by(|a, b| b.last_activity.cmp(&a.last_activity));

        let project_path = read_first_cwd(&dir_path).unwrap_or_default();
        let name = Path::new(&project_path)
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| dir_name.clone());
        let last_activity = sessions[0].last_activity;
        let started_at = sessions
            .iter()
            .map(|s| s.started_at)
            .filter(|&v| v > 0)
            .min()
            .unwrap_or(0);

        groups.push(ProjectGroup {
            dir: dir_name,
            name,
            path: project_path,
            started_at,
            last_activity,
            sessions,
        });
    }

    let mut name_counts: HashMap<String, usize> = HashMap::new();
    for g in &groups {
        *name_counts.entry(g.name.clone()).or_insert(0) += 1;
    }
    for g in &mut groups {
        if name_counts.get(&g.name).copied().unwrap_or(0) > 1 {
            let parent = Path::new(&g.path)
                .parent()
                .and_then(|p| p.file_name())
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_default();
            if !parent.is_empty() {
                g.name = format!("{}/{}", parent, g.name);
            }
        }
    }

    groups.sort_by(|a, b| b.last_activity.cmp(&a.last_activity));

    let mut token_days: BTreeMap<String, u64> = BTreeMap::new();
    for g in &groups {
        for s in &g.sessions {
            for (day, used) in &s.token_days {
                *token_days.entry(day.clone()).or_insert(0) += used;
            }
        }
    }

    save_cache(&new_cache);

    ProjectList {
        root_missing: false,
        groups,
        token_days,
    }
}

#[derive(Serialize, Clone)]
struct ToolInfo {
    id: String,
    name: String,
    input: String,
    result: Option<String>,
    is_error: bool,
}

#[derive(Serialize, Clone)]
struct DetailItem {
    kind: String,
    ts: String,
    text: String,
    images: Vec<String>,
    tool: Option<ToolInfo>,
}

#[derive(Serialize, Clone)]
struct GitInfo {
    root: String,
    branch: String,
    staged: u32,
    modified: u32,
    untracked: u32,
    commit_hash: String,
    commit_subject: String,
    commit_time: String,
    remote: String,
}

fn block_image(block: &serde_json::Value) -> Option<String> {
    if block.get("type").and_then(|t| t.as_str()) != Some("image") {
        return None;
    }
    let src = block.get("source")?;
    if src.get("type").and_then(|t| t.as_str()) != Some("base64") {
        return None;
    }
    let media = src.get("media_type").and_then(|t| t.as_str())?;
    let data = src.get("data").and_then(|t| t.as_str())?;
    Some(format!("data:{media};base64,{data}"))
}

fn parse_task_notice(line: &str) -> Option<(String, String)> {
    let s = line.find("<task-id>")? + "<task-id>".len();
    let e = line[s..].find("</task-id>")? + s;
    let id = line[s..e].trim();
    let ss = line.find("<status>")? + "<status>".len();
    let se = line[ss..].find("</status>")? + ss;
    let status = line[ss..se].trim();
    if id.is_empty() || status.is_empty() {
        return None;
    }
    Some((id.to_string(), status.to_string()))
}

fn result_text(content: &serde_json::Value) -> String {
    if let Some(s) = content.as_str() {
        return s.to_string();
    }
    if let Some(blocks) = content.as_array() {
        let mut parts: Vec<String> = Vec::new();
        for block in blocks {
            match block.get("type").and_then(|t| t.as_str()) {
                Some("text") => {
                    if let Some(t) = block.get("text").and_then(|t| t.as_str()) {
                        parts.push(t.to_string());
                    }
                }
                Some("image") => parts.push("[图片]".to_string()),
                _ => {}
            }
        }
        return parts.join("\n");
    }
    String::new()
}

fn session_detail(dir: &str, id: &str) -> Result<Vec<DetailItem>, String> {
    if !safe_component(dir) || !safe_component(id) {
        return Err("非法的会话路径".into());
    }
    let root = projects_root().ok_or("未找到 Claude 会话目录")?;
    let path = root.join(dir).join(format!("{id}.jsonl"));
    if !path.is_file() {
        return Err("会话文件不存在".into());
    }
    let data = fs::read_to_string(&path).map_err(|e| e.to_string())?;

    let mut items: Vec<DetailItem> = Vec::new();
    let mut tool_index: HashMap<String, usize> = HashMap::new();

    for line in data.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let kind = v.get("type").and_then(|t| t.as_str()).unwrap_or("");
        let ts = v
            .get("timestamp")
            .and_then(|t| t.as_str())
            .unwrap_or("")
            .to_string();

        match kind {
            "user" => {
                if v.get("isMeta").and_then(|b| b.as_bool()).unwrap_or(false) {
                    continue;
                }
                let Some(content) = v.get("message").and_then(|m| m.get("content")) else {
                    continue;
                };
                let mut text = String::new();
                let mut images: Vec<String> = Vec::new();
                if let Some(s) = content.as_str() {
                    text.push_str(s);
                } else if let Some(blocks) = content.as_array() {
                    for block in blocks {
                        match block.get("type").and_then(|t| t.as_str()) {
                            Some("text") => {
                                if let Some(t) = block.get("text").and_then(|t| t.as_str()) {
                                    text.push_str(t);
                                    text.push('\n');
                                }
                            }
                            Some("image") => {
                                if let Some(img) = block_image(block) {
                                    images.push(img);
                                }
                            }
                            Some("tool_result") => {
                                let tool_id = block
                                    .get("tool_use_id")
                                    .and_then(|t| t.as_str())
                                    .unwrap_or("");
                                let is_error = block
                                    .get("is_error")
                                    .and_then(|b| b.as_bool())
                                    .unwrap_or(false);
                                if let Some(&idx) = tool_index.get(tool_id) {
                                    if let Some(tool) = items[idx].tool.as_mut() {
                                        tool.result = Some(truncate_chars(
                                            &result_text(
                                                block.get("content").unwrap_or(&serde_json::Value::Null),
                                            ),
                                            6000,
                                        ));
                                        tool.is_error = is_error;
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                }
                let text = text.trim();
                if text.is_empty() && images.is_empty() {
                    continue;
                }
                if text.starts_with("[Request interrupted") {
                    for tool in items.iter_mut().filter_map(|it| it.tool.as_mut()) {
                        if tool.result.is_none() {
                            tool.result = Some("请求已中断".into());
                        }
                    }
                    continue;
                }
                if text.lines().count() <= 1 && looks_like_injected(text) && images.is_empty() {
                    continue;
                }
                items.push(DetailItem {
                    kind: "user".into(),
                    ts,
                    text: text.to_string(),
                    images,
                    tool: None,
                });
            }
            "assistant" => {
                let Some(content) = v.get("message").and_then(|m| m.get("content")) else {
                    continue;
                };
                let mut text = String::new();
                if let Some(blocks) = content.as_array() {
                    for block in blocks {
                        match block.get("type").and_then(|t| t.as_str()) {
                            Some("text") => {
                                if let Some(t) = block.get("text").and_then(|t| t.as_str()) {
                                    text.push_str(t);
                                    text.push('\n');
                                }
                            }
                            Some("tool_use") => {
                                let id = block
                                    .get("id")
                                    .and_then(|t| t.as_str())
                                    .unwrap_or("")
                                    .to_string();
                                let name = block
                                    .get("name")
                                    .and_then(|t| t.as_str())
                                    .unwrap_or("工具")
                                    .to_string();
                                let input = block
                                    .get("input")
                                    .map(|i| {
                                        serde_json::to_string_pretty(i)
                                            .unwrap_or_else(|_| i.to_string())
                                    })
                                    .unwrap_or_default();
                                let idx = items.len();
                                tool_index.insert(id.clone(), idx);
                                items.push(DetailItem {
                                    kind: "tool".into(),
                                    ts: ts.clone(),
                                    text: String::new(),
                                    images: Vec::new(),
                                    tool: Some(ToolInfo {
                                        id,
                                        name,
                                        input: truncate_chars(&input, 6000),
                                        result: None,
                                        is_error: false,
                                    }),
                                });
                            }
                            _ => {}
                        }
                    }
                }
                let text = text.trim();
                if text.is_empty() {
                    continue;
                }
                items.push(DetailItem {
                    kind: "assistant".into(),
                    ts,
                    text: text.to_string(),
                    images: Vec::new(),
                    tool: None,
                });
            }
            "summary" => {
                if let Some(s) = v.get("summary").and_then(|s| s.as_str()) {
                    items.push(DetailItem {
                        kind: "summary".into(),
                        ts,
                        text: s.to_string(),
                        images: Vec::new(),
                        tool: None,
                    });
                }
            }
            _ => {}
        }
    }

    Ok(items)
}

/* ---------------- Agent 观测 ---------------- */

#[derive(Serialize, Clone)]
struct ObsTool {
    id: String,
    name: String,
    summary: String,
    status: String,
    ts: String,
}

#[derive(Serialize, Clone)]
struct ObsTask {
    id: String,
    subject: String,
    active_form: String,
    status: String,
}

#[derive(Serialize, Clone)]
struct ObsFeed {
    id: String,
    kind: String,
    name: String,
    text: String,
    status: String,
    ts: String,
}

#[derive(Serialize, Clone)]
struct ObsShell {
    id: String,
    label: String,
}

#[derive(Serialize, Clone)]
struct ObsSubagent {
    id: String,
    kind: String,
    description: String,
    status: String,
    tools: u32,
    messages: u32,
}

#[derive(Serialize, Clone)]
struct ObserverSnapshot {
    id: String,
    dir: String,
    title: String,
    project_path: String,
    model: String,
    branch: String,
    started_at: i64,
    last_activity: i64,
    message_count: u64,
    tokens: TokenStats,
    tools: Vec<ObsTool>,
    feed: Vec<ObsFeed>,
    shells: Vec<ObsShell>,
    tool_total: u32,
    tool_done: u32,
    tool_error: u32,
    tool_running: u32,
    tasks: Vec<ObsTask>,
    subagents: Vec<ObsSubagent>,
    agent_running: bool,
    shell_running: bool,
    thinking: bool,
    #[serde(skip)]
    turn_open: bool,
    turn_ms: i64,
    turn_tokens: u64,
    turn_in: u64,
    turn_out: u64,
    turn_cache_read: u64,
    turn_cache_creation: u64,
    compacted_at: i64,
    updated: i64,
}

fn clip(text: &str, max: usize) -> String {
    let cleaned = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if cleaned.chars().count() <= max {
        return cleaned;
    }
    let mut out: String = cleaned.chars().take(max).collect();
    out.push('…');
    out
}

fn scalar_str(v: &serde_json::Value) -> String {
    match v {
        serde_json::Value::String(s) => s.clone(),
        serde_json::Value::Null => String::new(),
        other => other.to_string(),
    }
}

fn tool_summary(name: &str, input: &serde_json::Value) -> String {
    let s = |k: &str| input.get(k).and_then(|v| v.as_str()).unwrap_or("");
    let raw = match name {
        "Bash" => s("command").to_string(),
        "Read" | "Write" | "Edit" | "NotebookEdit" => s("file_path").to_string(),
        "Grep" | "Glob" => s("pattern").to_string(),
        "Agent" => s("description").to_string(),
        "TaskCreate" => s("subject").to_string(),
        "TaskUpdate" => format!("{} {}", s("taskId"), s("status")),
        "WebFetch" => s("url").to_string(),
        "WebSearch" => s("query").to_string(),
        "Skill" => s("skill").to_string(),
        _ => input
            .as_object()
            .and_then(|o| o.values().find_map(|v| v.as_str()).map(|t| t.to_string()))
            .unwrap_or_default(),
    };
    if raw.is_empty() {
        String::new()
    } else {
        clip(&raw, 120)
    }
}

fn subagent_stats(file: &Path) -> (u32, u32, u32) {
    let Ok(data) = fs::read_to_string(file) else {
        return (0, 0, 0);
    };
    let mut messages = 0u32;
    let mut uses = 0u32;
    let mut pending: HashMap<String, ()> = HashMap::new();
    for line in data.lines() {
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        match v.get("type").and_then(|t| t.as_str()).unwrap_or("") {
            "user" => {
                messages += 1;
                if let Some(blocks) = v
                    .get("message")
                    .and_then(|m| m.get("content"))
                    .and_then(|c| c.as_array())
                {
                    for b in blocks {
                        if b.get("type").and_then(|t| t.as_str()) == Some("tool_result") {
                            if let Some(tid) = b.get("tool_use_id").and_then(|t| t.as_str()) {
                                pending.remove(tid);
                            }
                        }
                    }
                }
            }
            "assistant" => {
                messages += 1;
                if let Some(blocks) = v
                    .get("message")
                    .and_then(|m| m.get("content"))
                    .and_then(|c| c.as_array())
                {
                    for b in blocks {
                        if b.get("type").and_then(|t| t.as_str()) == Some("tool_use") {
                            uses += 1;
                            if let Some(tid) = b.get("id").and_then(|t| t.as_str()) {
                                pending.insert(tid.to_string(), ());
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }
    (messages, uses, pending.len() as u32)
}

fn scan_subagents(
    root: &Path,
    dir: &str,
    id: &str,
    agent_calls: &[(String, String, String, String)],
) -> Vec<ObsSubagent> {
    let mut out: Vec<ObsSubagent> = Vec::new();
    let mut used: Vec<bool> = vec![false; agent_calls.len()];
    let side = root.join(dir).join(id).join("subagents");

    let mut metas: Vec<PathBuf> = Vec::new();
    if let Ok(rd) = fs::read_dir(&side) {
        for entry in rd.flatten() {
            let p = entry.path();
            if p.file_name()
                .and_then(|n| n.to_str())
                .map(|n| n.ends_with(".meta.json"))
                .unwrap_or(false)
            {
                metas.push(p);
            }
        }
    }
    metas.sort();

    let now = chrono::Utc::now().timestamp_millis();
    for meta_path in metas {
        let Ok(text) = fs::read_to_string(&meta_path) else {
            continue;
        };
        let Ok(meta) = serde_json::from_str::<serde_json::Value>(&text) else {
            continue;
        };
        let kind = meta
            .get("agentType")
            .and_then(|v| v.as_str())
            .unwrap_or("agent")
            .to_string();
        let description = meta
            .get("description")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let tool_use_id = meta
            .get("toolUseId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let finished = meta
            .get("finished")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        let stem = meta_path
            .to_string_lossy()
            .trim_end_matches(".meta.json")
            .to_string();
        let jsonl = PathBuf::from(format!("{stem}.jsonl"));
        let (messages, tools, pending) = subagent_stats(&jsonl);

        let mut matched = None;
        for (i, call) in agent_calls.iter().enumerate() {
            if used[i] {
                continue;
            }
            if !tool_use_id.is_empty() && call.0 == tool_use_id {
                matched = Some(i);
                break;
            }
            if tool_use_id.is_empty() && !description.is_empty() && call.2 == description {
                matched = Some(i);
                break;
            }
        }
        let parent_status = matched.map(|i| agent_calls[i].3.clone()).unwrap_or_default();
        let status = if parent_status == "error" {
            "error"
        } else if finished {
            "done"
        } else if pending > 0 || parent_status == "running" {
            "running"
        } else if now - file_mtime_ms(&jsonl) < 120_000 {
            "running"
        } else {
            "done"
        };
        if let Some(i) = matched {
            used[i] = true;
        }
        let agent_id = if !tool_use_id.is_empty() {
            tool_use_id
        } else {
            meta_path
                .file_stem()
                .map(|s| s.to_string_lossy().trim_end_matches(".meta").to_string())
                .unwrap_or_default()
        };
        out.push(ObsSubagent {
            id: agent_id,
            kind,
            description,
            status: status.into(),
            tools,
            messages,
        });
    }

    for (i, call) in agent_calls.iter().enumerate() {
        if used[i] {
            continue;
        }
        out.push(ObsSubagent {
            id: call.0.clone(),
            kind: call.1.clone(),
            description: call.2.clone(),
            status: call.3.clone(),
            tools: 0,
            messages: 0,
        });
    }

    out.sort_by_key(|s| match s.status.as_str() {
        "running" => 0,
        "error" => 1,
        _ => 2,
    });
    out
}

fn scan_observer(dir: &str, id: &str) -> Result<ObserverSnapshot, String> {
    if !safe_component(dir) || !safe_component(id) {
        return Err("非法的会话路径".into());
    }
    let root = projects_root().ok_or("未找到 Claude 会话目录")?;
    let path = root.join(dir).join(format!("{id}.jsonl"));
    if !path.is_file() {
        return Err("会话文件不存在".into());
    }
    let data = fs::read_to_string(&path).map_err(|e| e.to_string())?;

    let mut title = String::new();
    let mut first_prompt: Option<String> = None;
    let mut model = String::new();
    let mut branch = String::new();
    let mut started_at = 0i64;
    let mut last_activity = 0i64;
    let mut message_count = 0u64;
    let mut tokens = TokenStats::default();
    let mut turn_ms = 0i64;
    let mut turn_tokens = 0u64;
    let mut turn_in = 0u64;
    let mut turn_out = 0u64;
    let mut turn_cache_read = 0u64;
    let mut turn_cache_creation = 0u64;
    let mut compacted_at = 0i64;

    let mut tools: Vec<ObsTool> = Vec::new();
    let mut tool_index: HashMap<String, usize> = HashMap::new();
    let mut feed: Vec<ObsFeed> = Vec::new();
    let mut feed_tool_index: HashMap<String, usize> = HashMap::new();
    let mut bg_pending: HashMap<String, String> = HashMap::new();
    let mut bg_run: HashMap<String, (String, String)> = HashMap::new();
    let mut tool_total = 0u32;
    let mut tool_done = 0u32;
    let mut tool_error = 0u32;

    let mut tasks: Vec<ObsTask> = Vec::new();
    let mut task_index: HashMap<String, usize> = HashMap::new();
    let mut pending_create: HashMap<String, (String, String)> = HashMap::new();
    let mut agent_calls: Vec<(String, String, String, usize)> = Vec::new();
    let mut turn_open = false;
    let mut turn_started_ms = 0i64;

    for line in data.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if !bg_run.is_empty() && line.contains("<task-id>") {
            if let Some((sid, status)) = parse_task_notice(line) {
                if status != "running" {
                    bg_run.remove(&sid);
                }
            }
        }
        let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let kind = v.get("type").and_then(|t| t.as_str()).unwrap_or("");
        let ts = v
            .get("timestamp")
            .and_then(|t| t.as_str())
            .unwrap_or("")
            .to_string();

        if let Some(ms) = parse_ts_ms(&ts) {
            last_activity = last_activity.max(ms);
            if started_at == 0 || ms < started_at {
                started_at = ms;
            }
        }
        if v.get("isCompactSummary")
            .and_then(|b| b.as_bool())
            .unwrap_or(false)
        {
            if let Some(ms) = parse_ts_ms(&ts) {
                compacted_at = compacted_at.max(ms);
            }
        }
        if let Some(b) = v.get("gitBranch").and_then(|b| b.as_str()) {
            if !b.is_empty() {
                branch = b.to_string();
            }
        }

        match kind {
            "ai-title" => {
                if let Some(t) = v.get("aiTitle").and_then(|t| t.as_str()) {
                    if !t.trim().is_empty() {
                        title = t.to_string();
                    }
                }
            }
            // 对话进行中用户中途插话时，新版本 CLI 把它记为队列命令 / 附件，
            // 而非 type=user 的提问；这里同样算作开启新一轮，避免工具间隙误判成空闲。
            "queue-operation" => {
                let op = v.get("operation").and_then(|o| o.as_str()).unwrap_or("");
                let content = v.get("content").and_then(|c| c.as_str()).unwrap_or("");
                if queue_starts_turn(op, content) {
                    turn_open = true;
                    turn_started_ms = parse_ts_ms(&ts).unwrap_or(0);
                    turn_tokens = 0;
                    turn_in = 0;
                    turn_out = 0;
                    turn_cache_read = 0;
                    turn_cache_creation = 0;
                }
            }
            "attachment" => {
                if let Some(att) = v.get("attachment") {
                    if att.get("type").and_then(|t| t.as_str()) == Some("queued_command")
                        && att.get("commandMode").and_then(|m| m.as_str()).unwrap_or("") == "prompt"
                    {
                        let prompt = att
                            .get("prompt")
                            .and_then(|p| p.as_str())
                            .unwrap_or("");
                        if queue_starts_turn("enqueue", prompt) {
                            turn_open = true;
                            turn_started_ms = parse_ts_ms(&ts).unwrap_or(0);
                            turn_tokens = 0;
                            turn_in = 0;
                            turn_out = 0;
                            turn_cache_read = 0;
                            turn_cache_creation = 0;
                        }
                    }
                }
            }
            "system" => {
                let sub = v.get("subtype").and_then(|s| s.as_str()).unwrap_or("");
                if sub == "turn_duration" {
                    if let Some(d) = v.get("durationMs").and_then(|d| d.as_i64()) {
                        turn_ms = d;
                    }
                    turn_open = false;
                }
                if sub.contains("compact") {
                    if let Some(ms) = parse_ts_ms(&ts) {
                        compacted_at = compacted_at.max(ms);
                    }
                    // 压缩完成即本轮收尾，避免之后一直显示"思考中"
                    turn_open = false;
                }
            }
            "assistant" => {
                message_count += 1;
                let msg = v.get("message");
                if let Some(m) = msg.and_then(|m| m.get("model")).and_then(|m| m.as_str()) {
                    if !m.is_empty() {
                        model = m.to_string();
                    }
                }
                // 助手回复自然结束，关闭本轮（turn_duration 缺失时的兜底）
                if let Some(reason) = msg.and_then(|m| m.get("stop_reason")).and_then(|r| r.as_str()) {
                    if reason == "end_turn" || reason == "stop_sequence" || reason == "max_tokens" {
                        turn_open = false;
                    }
                }
                if let Some(usage) = msg.and_then(|m| m.get("usage")) {
                    let num = |k: &str| usage.get(k).and_then(|t| t.as_u64()).unwrap_or(0);
                    let inp = num("input_tokens");
                    let out = num("output_tokens");
                    let cr = num("cache_read_input_tokens");
                    let cw = num("cache_creation_input_tokens");
                    tokens.input += inp;
                    tokens.output += out;
                    tokens.cache_read += cr;
                    tokens.cache_creation += cw;
                    turn_in += inp;
                    turn_out += out;
                    turn_cache_read += cr;
                    turn_cache_creation += cw;
                    turn_tokens += inp + out + cr + cw;
                }
                let Some(blocks) = msg
                    .and_then(|m| m.get("content"))
                    .and_then(|c| c.as_array())
                else {
                    continue;
                };
                let mut said = String::new();
                for block in blocks {
                    if block.get("type").and_then(|t| t.as_str()) == Some("text") {
                        if let Some(t) = block.get("text").and_then(|t| t.as_str()) {
                            said.push_str(t);
                            said.push(' ');
                        }
                    }
                }
                let said = clip(&said, 140);
                if !said.is_empty() {
                    let uid = v.get("uuid").and_then(|u| u.as_str()).unwrap_or("");
                    feed.push(ObsFeed {
                        id: if uid.is_empty() {
                            format!("a:{}:{}", ts, feed.len())
                        } else {
                            format!("a:{}", uid)
                        },
                        kind: "assistant".into(),
                        name: String::new(),
                        text: said,
                        status: String::new(),
                        ts: ts.clone(),
                    });
                }
                for block in blocks {
                    if block.get("type").and_then(|t| t.as_str()) != Some("tool_use") {
                        continue;
                    }
                    let tid = block
                        .get("id")
                        .and_then(|t| t.as_str())
                        .unwrap_or("")
                        .to_string();
                    if tid.is_empty() {
                        continue;
                    }
                    let name = block
                        .get("name")
                        .and_then(|t| t.as_str())
                        .unwrap_or("工具")
                        .to_string();
                    let input = block.get("input").cloned().unwrap_or(serde_json::Value::Null);
                    let summary = tool_summary(&name, &input);
                    // 任何工具只要 run_in_background 都算后台 shell（Bash / PowerShell 等）
                    if input
                        .get("run_in_background")
                        .and_then(|b| b.as_bool())
                        .unwrap_or(false)
                    {
                        bg_pending.insert(tid.clone(), summary.clone());
                    }
                    let idx = tools.len();
                    tool_index.insert(tid.clone(), idx);
                    tools.push(ObsTool {
                        id: tid.clone(),
                        name: name.clone(),
                        summary: summary.clone(),
                        status: "running".into(),
                        ts: ts.clone(),
                    });
                    feed_tool_index.insert(tid.clone(), feed.len());
                    feed.push(ObsFeed {
                        id: format!("t:{}", tid),
                        kind: "tool".into(),
                        name: name.clone(),
                        text: summary,
                        status: "running".into(),
                        ts: ts.clone(),
                    });
                    tool_total += 1;

                    match name.as_str() {
                        "Agent" => {
                            let agent_kind = input
                                .get("subagent_type")
                                .and_then(|v| v.as_str())
                                .unwrap_or("agent")
                                .to_string();
                            let desc = input
                                .get("description")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            agent_calls.push((tid.clone(), agent_kind, desc, idx));
                        }
                        "TaskCreate" => {
                            let subject = input
                                .get("subject")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            let active = input
                                .get("activeForm")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            pending_create.insert(tid.clone(), (subject, active));
                        }
                        "TaskUpdate" => {
                            let task_id = input
                                .get("taskId")
                                .map(scalar_str)
                                .unwrap_or_default();
                            let status = input
                                .get("status")
                                .and_then(|v| v.as_str())
                                .unwrap_or("");
                            if let Some(&i) = task_index.get(&task_id) {
                                if !status.is_empty() {
                                    tasks[i].status = status.to_string();
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            "user" => {
                message_count += 1;
                let prompt_text = user_prompt_text(&v);
                // 新一轮用户提问：本轮 token 从零重新累计
                let is_compact = v
                    .get("isCompactSummary")
                    .and_then(|b| b.as_bool())
                    .unwrap_or(false);
                if prompt_text.is_some() && !is_compact {
                    // 只有真实用户提问才算开启一轮；/compact、工具结果等不算
                    turn_open = true;
                    turn_started_ms = parse_ts_ms(&ts).unwrap_or(0);
                    turn_tokens = 0;
                    turn_in = 0;
                    turn_out = 0;
                    turn_cache_read = 0;
                    turn_cache_creation = 0;
                }
                if let (Some(text), false) = (&prompt_text, is_compact) {
                    if !text.trim().is_empty() {
                        let uid = v.get("uuid").and_then(|u| u.as_str()).unwrap_or("");
                        feed.push(ObsFeed {
                            id: if uid.is_empty() {
                                format!("u:{}:{}", ts, feed.len())
                            } else {
                                format!("u:{}", uid)
                            },
                            kind: "user".into(),
                            name: String::new(),
                            text: clip(text, 140),
                            status: String::new(),
                            ts: ts.clone(),
                        });
                    }
                }
                if first_prompt.is_none() {
                    first_prompt = prompt_text;
                }
                let Some(blocks) = v
                    .get("message")
                    .and_then(|m| m.get("content"))
                    .and_then(|c| c.as_array())
                else {
                    continue;
                };
                for block in blocks {
                    if block.get("type").and_then(|t| t.as_str()) != Some("tool_result") {
                        continue;
                    }
                    let tid = block
                        .get("tool_use_id")
                        .and_then(|t| t.as_str())
                        .unwrap_or("");
                    if tid.is_empty() {
                        continue;
                    }
                    let is_error = block
                        .get("is_error")
                        .and_then(|b| b.as_bool())
                        .unwrap_or(false);
                    if let Some(label) = bg_pending.remove(tid) {
                        let rtxt = result_text(
                            block
                                .get("content")
                                .unwrap_or(&serde_json::Value::Null),
                        );
                        if let Some(p) = rtxt.find("ID: ") {
                            let sid: String = rtxt[p + 4..]
                                .chars()
                                .take_while(|c| {
                                    c.is_ascii_alphanumeric() || *c == '_' || *c == '-'
                                })
                                .collect();
                            if !sid.is_empty() {
                                // 记下输出文件路径，用于判断任务是否真的还活着
                                let out_path = rtxt
                                    .find("Output is being written to: ")
                                    .map(|q| {
                                        rtxt[q + 28..]
                                            .lines()
                                            .next()
                                            .unwrap_or("")
                                            .trim()
                                            .trim_end_matches(['.', '"'])
                                            .to_string()
                                    })
                                    .unwrap_or_default();
                                bg_run.insert(sid, (label, out_path));
                            }
                        }
                    }
                    if let Some(&i) = tool_index.get(tid) {
                        if tools[i].status == "running" {
                            tools[i].status = if is_error { "error" } else { "done" }.into();
                            if let Some(&fi) = feed_tool_index.get(tid) {
                                if feed[fi].status == "running" {
                                    feed[fi].status = tools[i].status.clone();
                                }
                            }
                            if is_error {
                                tool_error += 1;
                            } else {
                                tool_done += 1;
                            }
                        }
                    }
                    if let Some((subject, active)) = pending_create.remove(tid) {
                        let text = result_text(
                            block
                                .get("content")
                                .unwrap_or(&serde_json::Value::Null),
                        );
                        let num: Option<u32> = text.find("Task #").and_then(|p| {
                            text[p + 6..]
                                .chars()
                                .take_while(|c| c.is_ascii_digit())
                                .collect::<String>()
                                .parse()
                                .ok()
                        });
                        if let Some(n) = num {
                            let key = n.to_string();
                            if !task_index.contains_key(&key) {
                                task_index.insert(key.clone(), tasks.len());
                                tasks.push(ObsTask {
                                    id: key,
                                    subject,
                                    active_form: active,
                                    status: "pending".into(),
                                });
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }

    let agent_info: Vec<(String, String, String, String)> = agent_calls
        .iter()
        .map(|(tid, kind, desc, idx)| {
            let status = tools
                .get(*idx)
                .map(|t| t.status.clone())
                .unwrap_or_else(|| "running".into());
            (tid.clone(), kind.clone(), desc.clone(), status)
        })
        .collect();
    let subagents = scan_subagents(&root, dir, id, &agent_info);
    let sub_running = subagents.iter().any(|s| s.status == "running");

    let tool_running = tool_total.saturating_sub(tool_done + tool_error);
    if tools.len() > 240 {
        tools.drain(0..tools.len() - 240);
    }
    if feed.len() > 200 {
        feed.drain(0..feed.len() - 200);
    }

    if title.trim().is_empty() {
        title = first_prompt
            .map(|t| truncate_chars(&t, 120))
            .unwrap_or_else(|| format!("会话 {}", &id[..8.min(id.len())]));
    }

    let project_path = read_first_cwd(&root.join(dir)).unwrap_or_default();

    let mut shells: Vec<ObsShell> = Vec::new();
    // 前台工具只有在本轮对话内、且本轮尚未结束，才算真在跑；
    // 历史里被中断、没写结果的工具不能当成运行中的 shell。
    if turn_open {
        for t in &tools {
            if (t.name == "Bash" || t.name == "PowerShell")
                && t.status == "running"
                && parse_ts_ms(&t.ts).map_or(false, |ms| ms >= turn_started_ms)
            {
                shells.push(ObsShell {
                    id: t.id.clone(),
                    label: t.summary.clone(),
                });
            }
        }
    }
    // 后台任务没有收到结束通知时可能早已随进程退出，用输出文件的新鲜度兜底：
    // 文件不存在或长时间未写入的，一律不再算作运行中。
    let now_ms = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let mut bg_list: Vec<(&String, &(String, String))> = bg_run.iter().collect();
    bg_list.sort_by(|a, b| a.0.cmp(b.0));
    for (sid, (label, out_path)) in bg_list {
        if shells.iter().any(|s| &s.id == sid) {
            continue;
        }
        if out_path.is_empty() {
            continue;
        }
        // 输出路径必须属于当前会话：fork/续接之前的旧会话任务早已随旧进程退出，
        // 只剩文件还躺在磁盘上，不能当成仍在运行。
        let alive = out_path.contains(id)
            && fs::metadata(out_path)
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
                .map(|d| now_ms - (d.as_millis() as i64) < 3 * 3600 * 1000)
                .unwrap_or(false);
        if !alive {
            continue;
        }
        shells.push(ObsShell {
            id: sid.clone(),
            label: label.clone(),
        });
    }
    let shell_running = !shells.is_empty();

    Ok(ObserverSnapshot {
        id: id.to_string(),
        dir: dir.to_string(),
        title,
        project_path,
        model,
        branch,
        started_at,
        last_activity,
        message_count,
        tokens,
        tools,
        feed,
        shells,
        shell_running,
        tool_total,
        tool_done,
        tool_error,
        tool_running,
        tasks,
        subagents,
        // 整轮对话未结束（turn_open）或有工具/子代理在跑才算运行中；
        // 后台 shell 不参与，避免早已结束的任务把状态永久卡在运行中
        agent_running: turn_open || sub_running || tool_running > 0,
        thinking: false,
        turn_open,
        turn_ms,
        turn_tokens,
        turn_in,
        turn_out,
        turn_cache_read,
        turn_cache_creation,
        compacted_at,
        updated: chrono::Utc::now().timestamp_millis(),
    })
}

// 每个会话单独缓存一份，多开观测窗口时互不挤占、不会反复全量重扫
static OBSERVER_CACHE: OnceLock<Mutex<HashMap<String, (String, ObserverSnapshot)>>> =
    OnceLock::new();
const OBSERVER_CACHE_MAX: usize = 8;

fn observer_cache_key(path: &Path, side: &Path) -> String {
    let (size, mtime) = file_stat(path);
    let mut key = format!("{size}:{mtime}");
    if let Ok(rd) = fs::read_dir(side) {
        let mut parts: Vec<String> = rd
            .flatten()
            .map(|e| {
                let p = e.path();
                let (s, m) = file_stat(&p);
                let name = p
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_default();
                format!("{name}:{s}:{m}")
            })
            .collect();
        parts.sort();
        key.push('|');
        key.push_str(&parts.join(","));
    }
    key
}

fn observer_cached(dir: &str, id: &str) -> Result<ObserverSnapshot, String> {
    if !safe_component(dir) || !safe_component(id) {
        return Err("非法的会话路径".into());
    }
    let root = projects_root().ok_or("未找到 Claude 会话目录")?;
    let path = root.join(dir).join(format!("{id}.jsonl"));
    let side = root.join(dir).join(id).join("subagents");
    let key = observer_cache_key(&path, &side);
    let slot = format!("{dir}/{id}");

    let cache = OBSERVER_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some((cached_key, snapshot)) = guard.get(&slot) {
            if cached_key == &key {
                return Ok(snapshot.clone());
            }
        }
    }

    let snapshot = scan_observer(dir, id)?;
    if let Ok(mut guard) = cache.lock() {
        if guard.len() >= OBSERVER_CACHE_MAX && !guard.contains_key(&slot) {
            guard.clear();
        }
        guard.insert(slot, (key, snapshot.clone()));
    }
    Ok(snapshot)
}

fn git_output(cwd: &Path, args: &[&str]) -> Option<String> {
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(cwd).args(args);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn git_info(cwd: &Path) -> Option<GitInfo> {
    let root = git_output(cwd, &["rev-parse", "--show-toplevel"])?;
    let branch = git_output(cwd, &["branch", "--show-current"])
        .filter(|b| !b.is_empty())
        .or_else(|| {
            git_output(cwd, &["rev-parse", "--short", "HEAD"])
                .map(|h| format!("detached@{h}"))
        })
        .unwrap_or_default();

    let mut staged = 0u32;
    let mut modified = 0u32;
    let mut untracked = 0u32;
    if let Some(status) = git_output(cwd, &["status", "--porcelain=v1"]) {
        for line in status.lines() {
            let bytes = line.as_bytes();
            if bytes.len() < 2 {
                continue;
            }
            let x = bytes[0] as char;
            let y = bytes[1] as char;
            if x == '?' && y == '?' {
                untracked += 1;
                continue;
            }
            if x != ' ' && x != '!' {
                staged += 1;
            }
            if y != ' ' && y != '!' {
                modified += 1;
            }
        }
    }

    let commit = git_output(cwd, &["log", "-1", "--pretty=format:%h%x1f%s%x1f%cI"])
        .unwrap_or_default();
    let mut parts = commit.splitn(3, '\u{1f}');
    let commit_hash = parts.next().unwrap_or("").to_string();
    let commit_subject = parts.next().unwrap_or("").to_string();
    let commit_time = parts.next().unwrap_or("").to_string();

    let remote = git_output(cwd, &["remote", "get-url", "origin"]).unwrap_or_default();

    Some(GitInfo {
        root,
        branch,
        staged,
        modified,
        untracked,
        commit_hash,
        commit_subject,
        commit_time,
        remote,
    })
}

#[tauri::command]
async fn list_projects() -> Result<ProjectList, String> {
    tauri::async_runtime::spawn_blocking(scan_projects)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_session_detail(dir: String, id: String) -> Result<Vec<DetailItem>, String> {
    tauri::async_runtime::spawn_blocking(move || session_detail(&dir, &id))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn get_git_info(cwd: String) -> Result<Option<GitInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = PathBuf::from(&cwd);
        if !path.is_dir() {
            return None;
        }
        git_info(&path)
    })
    .await
    .map_err(|e| e.to_string())
}

fn permission_flag(mode: Option<&str>) -> Result<String, String> {
    Ok(match mode.unwrap_or("bypass") {
        "bypass" => "--dangerously-skip-permissions".to_string(),
        m @ ("default" | "acceptEdits" | "plan" | "auto" | "dontAsk") => {
            format!("--permission-mode {m}")
        }
        _ => return Err("不支持的模式".into()),
    })
}

fn launch_claude(cwd: &str, claude_cmd: &str) -> Result<(), String> {
    let dir = PathBuf::from(cwd);
    if !dir.is_dir() {
        return Err("项目目录不存在".into());
    }
    if Command::new("wt.exe")
        .args(["-d", cwd, "cmd", "/k", claude_cmd])
        .spawn()
        .is_ok()
    {
        return Ok(());
    }
    Command::new("cmd")
        .args(["/c", "start", "", "cmd", "/k", claude_cmd])
        .current_dir(&dir)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn resume_session(cwd: String, id: String, mode: Option<String>) -> Result<(), String> {
    if !safe_component(&id) {
        return Err("非法的会话 ID".into());
    }
    let flag = permission_flag(mode.as_deref())?;
    launch_claude(&cwd, &format!("claude --resume {id} {flag}"))
}

#[tauri::command]
fn start_session(cwd: String, mode: Option<String>) -> Result<(), String> {
    let flag = permission_flag(mode.as_deref())?;
    launch_claude(&cwd, &format!("claude {flag}"))
}

#[tauri::command]
async fn observer_snapshot(dir: String, id: String) -> Result<ObserverSnapshot, String> {
    let mut snap = tauri::async_runtime::spawn_blocking(move || observer_cached(&dir, &id))
        .await
        .map_err(|e| e.to_string())??;
    let now = chrono::Utc::now().timestamp_millis();
    // 思考：本轮未结束、但没有工具/子代理在执行（模型正在推理），且近期有活动
    snap.thinking = snap.turn_open
        && snap.tool_running == 0
        && !snap.subagents.iter().any(|s| s.status == "running")
        && now - snap.last_activity <= 180_000;
    Ok(snap)
}

// 多窗口实时观测：Chromium 默认会在窗口被遮挡/失焦时挂起渲染与定时器，
// 导致第二个观测窗口画面冻结且不恢复。这里关掉原生遮挡检测与后台节流。
// 注意：必须与 tauri.conf.json 主窗口的 additionalBrowserArgs 保持一致，
// WebView2 要求共用同一数据目录的窗口使用相同的浏览器参数。
pub(crate) const OBSERVER_BROWSER_ARGS: &str ="--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,CalculateNativeWinOcclusion --disable-background-timer-throttling --disable-backgrounding-occluded-windows --disable-renderer-backgrounding --autoplay-policy=no-user-gesture-required";

#[tauri::command]
async fn open_observer(
    app: tauri::AppHandle,
    dir: String,
    id: String,
    title: String,
) -> Result<(), String> {
    if !safe_component(&dir) || !safe_component(&id) {
        return Err("非法的会话标识".into());
    }
    let label = format!("observer-{id}");
    if let Some(win) = app.get_webview_window(&label) {
        let _ = win.set_focus();
        return Ok(());
    }
    let payload = serde_json::json!({ "dir": dir, "id": id, "title": title });
    let script = format!("window.__CCPM_OBSERVER__ = {payload};");
    let win_title = format!("Agent 观测 · {}", clip(&title, 36));
    let win = tauri::WebviewWindowBuilder::new(
        &app,
        &label,
        tauri::WebviewUrl::App("observer.html".into()),
    )
    .title(win_title)
    .inner_size(1180.0, 800.0)
    .min_inner_size(900.0, 600.0)
    .center()
    .additional_browser_args(OBSERVER_BROWSER_ARGS)
    .initialization_script(script)
    .build()
    .map_err(|e| e.to_string())?;
    let _ = win.set_focus();
    Ok(())
}

#[tauri::command]
fn delete_session(dir: String, id: String) -> Result<(), String> {
    if !safe_component(&dir) || !safe_component(&id) {
        return Err("非法的会话标识".into());
    }
    let root = projects_root().ok_or("未找到 Claude 会话目录")?;
    let file = root.join(&dir).join(format!("{id}.jsonl"));
    if !file.is_file() {
        return Err("会话文件不存在".into());
    }
    std::fs::remove_file(&file).map_err(|e| e.to_string())?;
    let side = root.join(&dir).join(&id);
    if side.is_dir() {
        let _ = std::fs::remove_dir_all(&side);
    }
    Ok(())
}

#[tauri::command]
fn open_folder(path: String) -> Result<(), String> {
    let dir = PathBuf::from(&path);
    if !dir.is_dir() {
        return Err("目录不存在".into());
    }
    Command::new("explorer")
        .arg(&path)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("仅支持 http/https 链接".into());
    }
    if Command::new("rundll32")
        .args(["url.dll,FileProtocolHandler", url.as_str()])
        .spawn()
        .is_ok()
    {
        return Ok(());
    }
    Command::new("cmd")
        .args(["/c", "start", "", url.as_str()])
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

fn spawn_watcher(app: tauri::AppHandle) {
    let Some(root) = projects_root() else {
        return;
    };
    std::thread::spawn(move || {
        use notify::{RecursiveMode, Watcher};
        let (tx, rx) = std::sync::mpsc::channel();
        let mut watcher = match notify::recommended_watcher(move |res| {
            let _ = tx.send(res);
        }) {
            Ok(w) => w,
            Err(_) => return,
        };
        if watcher.watch(&root, RecursiveMode::Recursive).is_err() {
            return;
        }
        loop {
            match rx.recv() {
                Ok(Ok(event)) => {
                    use notify::EventKind;
                    if matches!(
                        event.kind,
                        EventKind::Create(_) | EventKind::Modify(_) | EventKind::Remove(_)
                    ) {
                        let deadline = std::time::Instant::now() + Duration::from_millis(700);
                        loop {
                            let now = std::time::Instant::now();
                            if now >= deadline {
                                break;
                            }
                            if rx.recv_timeout(deadline - now).is_err() {
                                break;
                            }
                        }
                        let _ = app.emit("projects-changed", ());
                    }
                }
                Ok(Err(_)) => {}
                Err(_) => break,
            }
        }
    });
}

pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            spawn_watcher(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_projects,
            get_session_detail,
            get_git_info,
            observer_snapshot,
            open_observer,
            resume_session,
            start_session,
            delete_session,
            open_folder,
            open_url,
            manager::resources_summary,
            manager::resources_detail,
            manager::resource_toggle,
            manager::resource_edit,
            manager::model_state,
            manager::model_save_profile,
            manager::model_delete_profile,
            manager::model_apply_profile,
            manager::model_fetch_models,
            manager::open_model_manager,
            manager::claude_local_info,
            manager::claude_remote_versions,
            manager::claude_remote_history,
            manager::claude_check_versions,
            manager::claude_install_version,
            manager::claude_choose_dir,
            manager::claude_open_dir,
            manager::claude_switch_version,
            manager::claude_remove_version,
            manager::open_version_manager
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
