use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, SystemTime};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

use tauri::Emitter;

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

#[derive(Serialize, Deserialize, Clone)]
struct SessionMeta {
    id: String,
    title: String,
    started_at: i64,
    last_activity: i64,
    message_count: u64,
    branch: String,
    tokens: TokenStats,
}

const CACHE_VERSION: u32 = 2;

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
}

fn scan_session_file(path: &Path, stem: &str) -> Option<SessionMeta> {
    let data = fs::read_to_string(path).ok()?;
    let mut title: Option<String> = None;
    let mut started_at: i64 = 0;
    let mut last_activity: i64 = 0;
    let mut message_count: u64 = 0;
    let mut branch = String::new();
    let mut tokens = TokenStats::default();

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
    })
}

fn scan_projects() -> ProjectList {
    let Some(root) = projects_root() else {
        return ProjectList {
            root_missing: true,
            groups: Vec::new(),
        };
    };
    let Ok(entries) = fs::read_dir(&root) else {
        return ProjectList {
            root_missing: true,
            groups: Vec::new(),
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

    save_cache(&new_cache);

    ProjectList {
        root_missing: false,
        groups,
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
            resume_session,
            start_session,
            delete_session,
            open_folder,
            open_url
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
