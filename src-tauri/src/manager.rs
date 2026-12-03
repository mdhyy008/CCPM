use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::cmp::Ordering;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

fn run_output(cmd: &mut Command) -> Option<String> {
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).to_string())
}

/* ---------------- MCP / Skill / 记忆 ---------------- */

#[derive(Serialize)]
pub struct ResourceCounts {
    mcp: usize,
    skill: usize,
    memory: usize,
}

#[derive(Serialize)]
pub struct ResourceItem {
    id: String,
    name: String,
    detail: String,
    scope: String,
    enabled: bool,
}

fn clip(text: &str, max: usize) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() <= max {
        flat
    } else {
        flat.chars().take(max).collect::<String>() + "…"
    }
}

fn mcp_detail(cfg: &Value) -> String {
    if let Some(cmd) = cfg.get("command").and_then(|v| v.as_str()) {
        let mut line = cmd.to_string();
        if let Some(args) = cfg.get("args").and_then(|v| v.as_array()) {
            for a in args {
                if let Some(a) = a.as_str() {
                    line.push(' ');
                    line.push_str(a);
                }
            }
        }
        return clip(&line, 80);
    }
    if let Some(url) = cfg.get("url").and_then(|v| v.as_str()) {
        return clip(url, 80);
    }
    String::new()
}

fn collect_mcp(servers: Option<&Value>, scope_key: &str, out: &mut Vec<ResourceItem>) {
    let Some(map) = servers.and_then(|v| v.as_object()) else {
        return;
    };
    let mut names: Vec<&String> = map.keys().collect();
    names.sort();
    for name in names {
        let scope = if scope_key == "user" {
            "用户".to_string()
        } else {
            scope_key.to_string()
        };
        out.push(ResourceItem {
            id: format!("{scope_key}::{name}"),
            name: name.clone(),
            detail: mcp_detail(&map[name]),
            scope,
            enabled: true,
        });
    }
}

fn collect_disabled_mcp(v: &Value, out: &mut Vec<ResourceItem>) {
    let Some(arr) = v.get("ccpmDisabledMcpServers").and_then(|x| x.as_array()) else {
        return;
    };
    for e in arr {
        let (Some(name), Some(scope)) = (
            e.get("name").and_then(|x| x.as_str()),
            e.get("scope").and_then(|x| x.as_str()),
        ) else {
            continue;
        };
        let detail = e.get("config").map(mcp_detail).unwrap_or_default();
        out.push(ResourceItem {
            id: format!("{scope}::{name}"),
            name: name.to_string(),
            detail,
            scope: if scope == "user" {
                "用户".to_string()
            } else {
                scope.to_string()
            },
            enabled: false,
        });
    }
}

fn resource_mcp() -> Vec<ResourceItem> {
    let mut out = Vec::new();
    let Some(home) = home_dir() else {
        return out;
    };
    let Ok(text) = fs::read_to_string(home.join(".claude.json")) else {
        return out;
    };
    let Ok(v) = serde_json::from_str::<Value>(&text) else {
        return out;
    };
    collect_mcp(v.get("mcpServers"), "user", &mut out);
    if let Some(projects) = v.get("projects").and_then(|p| p.as_object()) {
        let mut keys: Vec<&String> = projects.keys().collect();
        keys.sort();
        for key in keys {
            collect_mcp(projects[key].get("mcpServers"), key, &mut out);
        }
    }
    collect_disabled_mcp(&v, &mut out);
    out
}

fn skill_description(path: &Path) -> String {
    let Ok(text) = fs::read_to_string(path) else {
        return String::new();
    };
    let mut inside = false;
    for line in text.lines().take(60) {
        let t = line.trim();
        if t == "---" {
            if inside {
                break;
            }
            inside = true;
            continue;
        }
        if inside {
            if let Some(rest) = t.strip_prefix("description:") {
                let d = rest.trim().trim_matches('"').trim_matches('\'');
                return clip(d, 64);
            }
        }
    }
    String::new()
}

fn collect_skills(dir: &Path, enabled: bool, out: &mut Vec<ResourceItem>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for e in entries.flatten() {
        let path = e.path();
        if !path.is_dir() {
            continue;
        }
        let md = path.join("SKILL.md");
        if !md.is_file() {
            continue;
        }
        let name = e.file_name().to_string_lossy().to_string();
        out.push(ResourceItem {
            id: name.clone(),
            name,
            detail: skill_description(&md),
            scope: md.to_string_lossy().to_string(),
            enabled,
        });
    }
}

fn resource_skills() -> Vec<ResourceItem> {
    let mut out = Vec::new();
    let Some(home) = home_dir() else {
        return out;
    };
    let base = home.join(".claude");
    collect_skills(&base.join("skills"), true, &mut out);
    collect_skills(&base.join("ccpm-disabled").join("skills"), false, &mut out);
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    out
}

fn memory_scope(rel: &str) -> String {
    if rel.starts_with("rules/") {
        "规则".to_string()
    } else if rel.starts_with("projects/") {
        "记忆".to_string()
    } else {
        "用户".to_string()
    }
}

fn memory_project(rel: &str) -> String {
    let parts: Vec<&str> = rel.split('/').collect();
    if parts.len() >= 5 && parts[0] == "projects" && parts[2] == "memory" {
        parts[1].to_string()
    } else {
        String::new()
    }
}

fn collect_disabled_memory(dir: &Path, rel_prefix: &str, out: &mut Vec<ResourceItem>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for e in entries.flatten() {
        let p = e.path();
        let name = e.file_name().to_string_lossy().to_string();
        let rel = if rel_prefix.is_empty() {
            name.clone()
        } else {
            format!("{rel_prefix}/{name}")
        };
        if p.is_dir() {
            collect_disabled_memory(&p, &rel, out);
            continue;
        }
        if p.extension().and_then(|x| x.to_str()) != Some("md") {
            continue;
        }
        out.push(ResourceItem {
            id: rel.clone(),
            name,
            detail: memory_project(&rel),
            scope: memory_scope(&rel),
            enabled: false,
        });
    }
}

fn resource_memory() -> Vec<ResourceItem> {
    let mut out = Vec::new();
    let Some(home) = home_dir() else {
        return out;
    };
    let cdir = home.join(".claude");

    let claude_md = cdir.join("CLAUDE.md");
    if claude_md.is_file() {
        out.push(ResourceItem {
            id: "CLAUDE.md".to_string(),
            name: "CLAUDE.md".to_string(),
            detail: String::new(),
            scope: "用户".to_string(),
            enabled: true,
        });
    }

    let rules = cdir.join("rules");
    if let Ok(entries) = fs::read_dir(&rules) {
        let mut items: Vec<ResourceItem> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().and_then(|x| x.to_str()) == Some("md"))
            .map(|p| {
                let name = p.file_name().unwrap_or_default().to_string_lossy().to_string();
                ResourceItem {
                    id: format!("rules/{name}"),
                    name,
                    detail: String::new(),
                    scope: "规则".to_string(),
                    enabled: true,
                }
            })
            .collect();
        items.sort_by(|a, b| a.name.cmp(&b.name));
        out.extend(items);
    }

    let projects = cdir.join("projects");
    if let Ok(dirs) = fs::read_dir(&projects) {
        let mut items = Vec::new();
        for d in dirs.flatten() {
            let mem = d.path().join("memory");
            if !mem.is_dir() {
                continue;
            }
            let project = d.file_name().to_string_lossy().to_string();
            if let Ok(files) = fs::read_dir(&mem) {
                for f in files.flatten() {
                    let p = f.path();
                    if p.extension().and_then(|x| x.to_str()) != Some("md") {
                        continue;
                    }
                    let name = p.file_name().unwrap_or_default().to_string_lossy().to_string();
                    items.push(ResourceItem {
                        id: format!("projects/{project}/memory/{name}"),
                        name,
                        detail: project.clone(),
                        scope: "记忆".to_string(),
                        enabled: true,
                    });
                }
            }
        }
        items.sort_by(|a, b| a.detail.cmp(&b.detail).then(a.name.cmp(&b.name)));
        out.extend(items);
    }

    let mut disabled = Vec::new();
    collect_disabled_memory(
        &cdir.join("ccpm-disabled").join("memory"),
        "",
        &mut disabled,
    );
    disabled.sort_by(|a, b| a.detail.cmp(&b.detail).then(a.name.cmp(&b.name)));
    out.extend(disabled);

    out
}

#[tauri::command]
pub async fn resources_summary() -> Result<ResourceCounts, String> {
    tauri::async_runtime::spawn_blocking(|| ResourceCounts {
        mcp: resource_mcp().len(),
        skill: resource_skills().len(),
        memory: resource_memory().len(),
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn resources_detail(kind: String) -> Result<Vec<ResourceItem>, String> {
    tauri::async_runtime::spawn_blocking(move || match kind.as_str() {
        "mcp" => resource_mcp(),
        "skill" => resource_skills(),
        "memory" => resource_memory(),
        _ => Vec::new(),
    })
    .await
    .map_err(|e| e.to_string())
}

/* ---------------- 资源开关与编辑 ---------------- */

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains(':')
}

fn valid_rel(id: &str) -> Option<PathBuf> {
    if id.is_empty() {
        return None;
    }
    let mut path = PathBuf::new();
    for seg in id.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." || seg.contains('\\') || seg.contains(':') {
            return None;
        }
        path.push(seg);
    }
    if path.extension().and_then(|x| x.to_str()) != Some("md") {
        return None;
    }
    Some(path)
}

fn mcp_scope_key(id: &str) -> Result<(String, String), String> {
    let parts: Vec<&str> = id.splitn(3, "::").collect();
    match parts.as_slice() {
        ["user", name] if !name.is_empty() => Ok(("user".to_string(), name.to_string())),
        ["project", path, name] if !path.is_empty() && !name.is_empty() => {
            Ok((path.to_string(), name.to_string()))
        }
        _ => Err("标识不合法".into()),
    }
}

fn mcp_map_mut<'a>(v: &'a mut Value, scope: &str) -> Option<&'a mut Map<String, Value>> {
    if scope == "user" {
        v.get_mut("mcpServers").and_then(|m| m.as_object_mut())
    } else {
        v.get_mut("projects")?
            .get_mut(scope)?
            .get_mut("mcpServers")
            .and_then(|m| m.as_object_mut())
    }
}

fn toggle_mcp(id: &str, enabled: bool) -> Result<(), String> {
    let (scope, name) = mcp_scope_key(id)?;
    let home = home_dir().ok_or("未找到用户目录")?;
    let cfg_path = home.join(".claude.json");
    let text = fs::read_to_string(&cfg_path).map_err(|e| e.to_string())?;
    let mut v: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;

    if enabled {
        let entry = {
            let Some(arr) = v
                .get_mut("ccpmDisabledMcpServers")
                .and_then(|x| x.as_array_mut())
            else {
                return Err("未找到停用的配置".into());
            };
            arr.iter()
                .position(|e| {
                    e.get("scope").and_then(|x| x.as_str()) == Some(scope.as_str())
                        && e.get("name").and_then(|x| x.as_str()) == Some(name.as_str())
                })
                .map(|i| arr.remove(i))
        };
        let Some(entry) = entry else {
            return Err("未找到停用的配置".into());
        };
        let config = entry
            .get("config")
            .cloned()
            .unwrap_or_else(|| Value::Object(Map::new()));
        let Some(map) = mcp_map_mut(&mut v, &scope) else {
            return Err("项目配置不存在".into());
        };
        map.insert(name, config);
    } else {
        let config = {
            let Some(map) = mcp_map_mut(&mut v, &scope) else {
                return Err("项目配置不存在".into());
            };
            map.remove(&name)
        };
        let Some(config) = config else {
            return Err("配置不存在".into());
        };
        if !v
            .get("ccpmDisabledMcpServers")
            .map(|x| x.is_array())
            .unwrap_or(false)
        {
            v["ccpmDisabledMcpServers"] = json!([]);
        }
        if let Some(arr) = v
            .get_mut("ccpmDisabledMcpServers")
            .and_then(|x| x.as_array_mut())
        {
            arr.push(json!({ "scope": scope, "name": name, "config": config }));
        }
    }

    let out = serde_json::to_string_pretty(&v).map_err(|e| e.to_string())?;
    let tmp = home.join(".claude.json.ccpm.tmp");
    fs::write(&tmp, out).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &cfg_path).map_err(|e| e.to_string())
}

fn toggle_skill(name: &str, enabled: bool) -> Result<(), String> {
    if !valid_name(name) {
        return Err("名称不合法".into());
    }
    let home = home_dir().ok_or("未找到用户目录")?;
    let base = home.join(".claude");
    let live = base.join("skills").join(name);
    let park = base.join("ccpm-disabled").join("skills").join(name);
    if enabled {
        if live.is_dir() {
            return Ok(());
        }
        if !park.is_dir() {
            return Err("技能不存在".into());
        }
        if let Some(parent) = live.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::rename(&park, &live).map_err(|e| e.to_string())
    } else {
        if !live.is_dir() {
            return Ok(());
        }
        if park.exists() {
            return Err("停用目录中已存在同名技能".into());
        }
        if let Some(parent) = park.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::rename(&live, &park).map_err(|e| e.to_string())
    }
}

fn toggle_memory(id: &str, enabled: bool) -> Result<(), String> {
    let home = home_dir().ok_or("未找到用户目录")?;
    let base = home.join(".claude");
    let rel = valid_rel(id).ok_or("路径不合法")?;
    let live = base.join(&rel);
    let park = base.join("ccpm-disabled").join("memory").join(&rel);
    if enabled {
        if live.is_file() {
            return Ok(());
        }
        if !park.is_file() {
            return Err("记忆文件不存在".into());
        }
        if let Some(parent) = live.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::rename(&park, &live).map_err(|e| e.to_string())
    } else {
        if !live.is_file() {
            return Ok(());
        }
        if park.exists() {
            return Err("停用目录中已存在同名文件".into());
        }
        if let Some(parent) = park.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::rename(&live, &park).map_err(|e| e.to_string())
    }
}

#[tauri::command]
pub async fn resource_toggle(kind: String, id: String, enabled: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || match kind.as_str() {
        "mcp" => toggle_mcp(&id, enabled),
        "skill" => toggle_skill(&id, enabled),
        "memory" => toggle_memory(&id, enabled),
        _ => Err("未知类型".into()),
    })
    .await
    .map_err(|e| e.to_string())?
}

fn resource_path(kind: &str, id: &str) -> Result<PathBuf, String> {
    let home = home_dir().ok_or("未找到用户目录")?;
    let base = home.join(".claude");
    match kind {
        "mcp" => Ok(home.join(".claude.json")),
        "skill" => {
            if !valid_name(id) {
                return Err("名称不合法".into());
            }
            let live = base.join("skills").join(id).join("SKILL.md");
            if live.is_file() {
                return Ok(live);
            }
            let park = base
                .join("ccpm-disabled")
                .join("skills")
                .join(id)
                .join("SKILL.md");
            if park.is_file() {
                return Ok(park);
            }
            Err("技能文件不存在".into())
        }
        "memory" => {
            let rel = valid_rel(id).ok_or("路径不合法")?;
            let live = base.join(&rel);
            if live.is_file() {
                return Ok(live);
            }
            let park = base.join("ccpm-disabled").join("memory").join(&rel);
            if park.is_file() {
                return Ok(park);
            }
            Err("记忆文件不存在".into())
        }
        _ => Err("未知类型".into()),
    }
}

fn open_in_editor(path: &Path) -> Result<(), String> {
    let mut cmd = Command::new("cmd");
    cmd.args(["/C", "start", "", &path.to_string_lossy()]);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd.spawn().map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn resource_edit(kind: String, id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = resource_path(&kind, &id)?;
        open_in_editor(&path)
    })
    .await
    .map_err(|e| e.to_string())?
}

/* ---------------- 模型配置管理 ---------------- */

#[derive(Serialize, Deserialize, Clone)]
pub struct ModelProfile {
    #[serde(default)]
    id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    remark: String,
    #[serde(default)]
    base_url: String,
    #[serde(default)]
    auth_token: String,
    #[serde(default)]
    model: String,
    #[serde(default)]
    sonnet_model: String,
    #[serde(default)]
    opus_model: String,
    #[serde(default)]
    fast_model: String,
}

#[derive(Serialize)]
pub struct ModelState {
    model: Option<String>,
    fast_model: Option<String>,
    base_url: Option<String>,
    has_token: bool,
    last_used: Option<String>,
    profiles: Vec<ModelProfile>,
    active_id: Option<String>,
    settings: Value,
}

const MANAGED_ENV_KEYS: [&str; 6] = [
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
];

fn claude_settings_path() -> Option<PathBuf> {
    home_dir().map(|h| h.join(".claude").join("settings.json"))
}

fn default_settings() -> Value {
    json!({ "env": {} })
}

fn load_settings_file() -> Option<Value> {
    let path = claude_settings_path()?;
    let text = fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn env_str(v: &Value, key: &str) -> Option<String> {
    v.get("env")?
        .get(key)?
        .as_str()
        .map(|s| s.to_string())
        .filter(|s| !s.is_empty())
}

fn profiles_path() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    Some(exe.parent()?.join("model-profiles.json"))
}

fn load_profiles() -> Vec<ModelProfile> {
    let Some(p) = profiles_path() else {
        return Vec::new();
    };
    let Ok(text) = fs::read_to_string(p) else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<ModelProfile>>(&text).unwrap_or_default()
}

fn save_profiles(list: &[ModelProfile]) -> Result<(), String> {
    let path = profiles_path().ok_or("未找到程序目录")?;
    let text = serde_json::to_string_pretty(list).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, text).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

fn last_used_model() -> Option<String> {
    let home = home_dir()?;
    let root = home.join(".claude").join("projects");
    let mut newest: Option<(std::time::SystemTime, PathBuf)> = None;
    for d in fs::read_dir(&root).ok()?.flatten() {
        if !d.path().is_dir() {
            continue;
        }
        let Ok(files) = fs::read_dir(d.path()) else {
            continue;
        };
        for f in files.flatten() {
            let p = f.path();
            if p.extension().and_then(|x| x.to_str()) != Some("jsonl") {
                continue;
            }
            let Ok(meta) = f.metadata() else { continue };
            let Ok(mt) = meta.modified() else { continue };
            if newest.as_ref().map(|(t, _)| mt > *t).unwrap_or(true) {
                newest = Some((mt, p));
            }
        }
    }
    let (_, path) = newest?;
    let text = fs::read_to_string(path).ok()?;
    let mut model: Option<String> = None;
    for line in text.lines() {
        if !line.contains("\"model\"") {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if let Some(m) = v
            .get("message")
            .and_then(|m| m.get("model"))
            .and_then(|m| m.as_str())
        {
            if m != "<synthetic>" {
                model = Some(m.to_string());
            }
        }
    }
    model
}

#[tauri::command]
pub async fn model_state() -> Result<ModelState, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let settings = load_settings_file();
        let base_settings = settings.clone().unwrap_or_else(default_settings);
        let model = settings
            .as_ref()
            .and_then(|v| env_str(v, "ANTHROPIC_MODEL"));
        let fast_model = settings
            .as_ref()
            .and_then(|v| env_str(v, "ANTHROPIC_DEFAULT_HAIKU_MODEL"));
        let base_url = settings
            .as_ref()
            .and_then(|v| env_str(v, "ANTHROPIC_BASE_URL"));
        let token = settings.as_ref().and_then(|v| {
            env_str(v, "ANTHROPIC_AUTH_TOKEN")
                .or_else(|| env_str(v, "ANTHROPIC_API_KEY"))
        });
        let has_token = token.is_some();
        let mut profiles = load_profiles();
        let mut active_id = profiles
            .iter()
            .find(|p| {
                let url_ok = p.base_url.is_empty()
                    || base_url.as_deref() == Some(p.base_url.as_str());
                let model_ok =
                    p.model.is_empty() || model.as_deref() == Some(p.model.as_str());
                url_ok && model_ok
            })
            .map(|p| p.id.clone());
        if active_id.is_none() {
            if let Some(cur_model) = model.clone() {
                profiles.insert(
                    0,
                    ModelProfile {
                        id: "__current__".into(),
                        name: "当前配置".into(),
                        remark: String::new(),
                        base_url: base_url.clone().unwrap_or_default(),
                        auth_token: token.unwrap_or_default(),
                        model: cur_model,
                        sonnet_model: settings
                            .as_ref()
                            .and_then(|v| env_str(v, "ANTHROPIC_DEFAULT_SONNET_MODEL"))
                            .unwrap_or_default(),
                        opus_model: settings
                            .as_ref()
                            .and_then(|v| env_str(v, "ANTHROPIC_DEFAULT_OPUS_MODEL"))
                            .unwrap_or_default(),
                        fast_model: fast_model.clone().unwrap_or_default(),
                    },
                );
                active_id = Some("__current__".into());
            }
        }
        ModelState {
            model,
            fast_model,
            base_url,
            has_token,
            last_used: last_used_model(),
            profiles,
            active_id,
            settings: base_settings,
        }
    })
    .await
    .map_err(|e| e.to_string())
}

fn profile_env(p: &ModelProfile) -> Map<String, Value> {
    let fast = if p.fast_model.is_empty() {
        p.model.clone()
    } else {
        p.fast_model.clone()
    };
    let sonnet = if p.sonnet_model.is_empty() {
        fast.clone()
    } else {
        p.sonnet_model.clone()
    };
    let opus = if p.opus_model.is_empty() {
        fast.clone()
    } else {
        p.opus_model.clone()
    };
    let mut env = Map::new();
    if !p.base_url.is_empty() {
        env.insert("ANTHROPIC_BASE_URL".into(), json!(p.base_url));
    }
    if !p.auth_token.is_empty() {
        env.insert("ANTHROPIC_AUTH_TOKEN".into(), json!(p.auth_token));
    }
    env.insert("ANTHROPIC_MODEL".into(), json!(p.model));
    env.insert("ANTHROPIC_DEFAULT_HAIKU_MODEL".into(), json!(fast));
    env.insert("ANTHROPIC_DEFAULT_SONNET_MODEL".into(), json!(sonnet));
    env.insert("ANTHROPIC_DEFAULT_OPUS_MODEL".into(), json!(opus));
    env
}

fn write_settings(v: &Value) -> Result<(), String> {
    let path = claude_settings_path().ok_or("未找到 Claude 配置")?;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let out = serde_json::to_string_pretty(v).map_err(|e| e.to_string())?;
    let _ = fs::copy(&path, path.with_file_name("settings.json.ccpm.bak"));
    let tmp = path.with_file_name("settings.json.tmp");
    fs::write(&tmp, out).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

fn profile_matches_settings(p: &ModelProfile, v: &Value) -> bool {
    let cur_url = env_str(v, "ANTHROPIC_BASE_URL");
    let cur_model = env_str(v, "ANTHROPIC_MODEL");
    let url_ok = p.base_url.is_empty() || cur_url.as_deref() == Some(p.base_url.as_str());
    let model_ok = p.model.is_empty() || cur_model.as_deref() == Some(p.model.as_str());
    url_ok && model_ok
}

#[tauri::command]
pub async fn model_save_profile(
    mut profile: ModelProfile,
    settings: Option<Value>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        profile.name = profile.name.trim().to_string();
        profile.remark = profile.remark.trim().to_string();
        profile.model = profile.model.trim().to_string();
        profile.base_url = profile.base_url.trim().to_string();
        profile.auth_token = profile.auth_token.trim().to_string();
        profile.sonnet_model = profile.sonnet_model.trim().to_string();
        profile.opus_model = profile.opus_model.trim().to_string();
        profile.fast_model = profile.fast_model.trim().to_string();
        if profile.name.is_empty() {
            return Err("请填写名称".into());
        }
        if profile.model.is_empty() {
            return Err("请填写模型".into());
        }
        if profile.id == "__current__" {
            profile.id.clear();
        }
        if profile.id.is_empty() {
            profile.id = format!(
                "{}",
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis())
                    .unwrap_or(0)
            );
        }
        let current = load_settings_file();
        let active_before = current.as_ref().and_then(|v| {
            load_profiles()
                .into_iter()
                .find(|p| profile_matches_settings(p, v))
                .map(|p| p.id)
        });
        let is_active = active_before.as_deref() == Some(profile.id.as_str());
        let mut list = load_profiles();
        if let Some(existing) = list.iter_mut().find(|p| p.id == profile.id) {
            *existing = profile.clone();
        } else {
            list.push(profile.clone());
        }
        save_profiles(&list)?;

        if let Some(mut edited) = settings {
            if !edited.is_object() {
                return Err("配置格式无效".into());
            }
            if !edited.get("env").map(|e| e.is_object()).unwrap_or(false) {
                edited["env"] = json!({});
            }
            if let Some(obj) = edited.get_mut("env").and_then(|e| e.as_object_mut()) {
                for key in MANAGED_ENV_KEYS {
                    obj.remove(key);
                }
                if is_active {
                    for (k, val) in profile_env(&profile) {
                        obj.insert(k, val);
                    }
                } else if let Some(cur_env) = current
                    .as_ref()
                    .and_then(|c| c.get("env"))
                    .and_then(|e| e.as_object())
                {
                    for key in MANAGED_ENV_KEYS {
                        if let Some(val) = cur_env.get(key) {
                            obj.insert(key.to_string(), val.clone());
                        }
                    }
                }
            }
            write_settings(&edited)?;
        }
        Ok(profile.id)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn model_delete_profile(id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut list = load_profiles();
        if !list.iter().any(|p| p.id == id) {
            return Err("配置不存在".into());
        }
        if list.len() <= 1 {
            return Err("至少保留一个供应商".into());
        }
        list.retain(|p| p.id != id);
        save_profiles(&list)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn model_apply_profile(id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let profiles = load_profiles();
        let p = profiles
            .iter()
            .find(|x| x.id == id)
            .ok_or("配置不存在")?;
        let path = claude_settings_path().ok_or("未找到 Claude 配置")?;
        let mut v: Value = match fs::read_to_string(&path) {
            Ok(text) => serde_json::from_str(&text).map_err(|e| e.to_string())?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => default_settings(),
            Err(e) => return Err(e.to_string()),
        };
        if !v.get("env").map(|e| e.is_object()).unwrap_or(false) {
            v["env"] = json!({});
        }
        if let Some(obj) = v.get_mut("env").and_then(|e| e.as_object_mut()) {
            for key in MANAGED_ENV_KEYS {
                obj.remove(key);
            }
            for (k, val) in profile_env(p) {
                obj.insert(k, val);
            }
        }
        write_settings(&v)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn curl_models(url: &str, token: &str, x_api_key: bool) -> Result<String, String> {
    let mut cmd = Command::new("curl.exe");
    cmd.args(["-sS", "--max-time", "20", "-H", "Accept: application/json"]);
    let auth = if x_api_key {
        format!("x-api-key: {token}")
    } else {
        format!("Authorization: Bearer {token}")
    };
    cmd.args(["-H", &auth]);
    if x_api_key {
        cmd.args(["-H", "anthropic-version: 2023-06-01"]);
    }
    cmd.args(["-w", "\n%{http_code}", url]);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let out = cmd.output().map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&out.stdout).to_string();
    let (body, code) = text
        .rsplit_once('\n')
        .map(|(b, c)| (b.to_string(), c.trim().to_string()))
        .unwrap_or_default();
    if code.starts_with('2') {
        Ok(body)
    } else if code.is_empty() {
        Err("请求失败".into())
    } else {
        Err(format!("HTTP {code}"))
    }
}

fn parse_models(body: &str) -> Vec<String> {
    let Ok(v) = serde_json::from_str::<Value>(body) else {
        return Vec::new();
    };
    let arr = v
        .get("data")
        .and_then(|d| d.as_array())
        .or_else(|| v.get("models").and_then(|d| d.as_array()))
        .or_else(|| v.as_array());
    let Some(arr) = arr else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in arr {
        let id = item.as_str().map(str::to_string).or_else(|| {
            item.get("id")
                .and_then(|x| x.as_str())
                .map(str::to_string)
        });
        if let Some(id) = id {
            if !id.trim().is_empty() {
                out.push(id);
            }
        }
    }
    out.sort();
    out.dedup();
    out
}

#[tauri::command]
pub async fn model_fetch_models(base_url: String, token: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let base = base_url.trim().trim_end_matches('/').to_string();
        let token = token.trim().to_string();
        if base.is_empty() {
            return Err("请填写请求地址".into());
        }
        if !base.starts_with("https://") && !base.starts_with("http://") {
            return Err("请求地址无效".into());
        }
        if token.is_empty() {
            return Err("请填写 API Key".into());
        }
        if token.chars().any(|c| c.is_control()) {
            return Err("API Key 无效".into());
        }

        let mut urls: Vec<String> = Vec::new();
        let mut push = |u: String| {
            if !urls.contains(&u) {
                urls.push(u);
            }
        };
        if let Some(root) = base.strip_suffix("/anthropic") {
            push(format!("{root}/v1/models"));
            push(format!("{root}/models"));
        }
        push(format!("{base}/v1/models"));
        push(format!("{base}/models"));

        let mut last = String::from("获取模型列表失败");
        for x_api_key in [false, true] {
            for url in &urls {
                match curl_models(url, &token, x_api_key) {
                    Ok(body) => {
                        let list = parse_models(&body);
                        if !list.is_empty() {
                            return Ok(list);
                        }
                        last = "返回中没有模型".into();
                    }
                    Err(e) => last = e,
                }
            }
        }
        Err(last)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn open_model_manager(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;
    let label = "model-manager";
    if let Some(win) = app.get_webview_window(label) {
        let _ = win.set_focus();
        return Ok(());
    }
    let win = tauri::WebviewWindowBuilder::new(
        &app,
        label,
        tauri::WebviewUrl::App("model.html".into()),
    )
    .title("模型管理")
    .inner_size(900.0, 760.0)
    .min_inner_size(720.0, 560.0)
    .center()
    .additional_browser_args(crate::OBSERVER_BROWSER_ARGS)
    .build()
    .map_err(|e| e.to_string())?;
    let _ = win.set_focus();
    Ok(())
}

/* ---------------- Claude Code 版本管理 ---------------- */

#[derive(Serialize)]
pub struct InstalledVersion {
    version: String,
    active: bool,
    size: u64,
    mtime: i64,
}

#[derive(Serialize)]
pub struct ClaudeLocalInfo {
    installed: bool,
    current: Option<String>,
    path: Option<String>,
    dir: Option<String>,
    versions: Vec<InstalledVersion>,
}

#[derive(Serialize)]
pub struct RemoteVersions {
    stable: Option<String>,
    latest: Option<String>,
}

fn claude_dir_file() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    Some(exe.parent()?.join("claude-dir.txt"))
}

fn saved_claude_dir() -> Option<PathBuf> {
    let text = fs::read_to_string(claude_dir_file()?).ok()?;
    let dir = PathBuf::from(text.trim());
    if dir.is_dir() {
        Some(dir)
    } else {
        None
    }
}

fn save_claude_dir(dir: &Path) -> Result<(), String> {
    let file = claude_dir_file().ok_or("无法定位配置目录")?;
    fs::write(&file, dir.to_string_lossy().as_bytes()).map_err(|e| e.to_string())
}

fn find_claude() -> Option<PathBuf> {
    if let Some(dir) = saved_claude_dir() {
        let exe = dir.join("claude.exe");
        if exe.is_file() {
            return Some(exe);
        }
    }
    let mut cmd = Command::new("where");
    cmd.arg("claude");
    let text = run_output(&mut cmd)?;
    text.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(PathBuf::from)
        .find(|p| p.is_file() && p.extension().map(|e| e.eq_ignore_ascii_case("exe")).unwrap_or(false))
}

fn version_of(exe: &Path) -> Option<String> {
    let mut cmd = Command::new(exe);
    cmd.arg("--version");
    let text = run_output(&mut cmd)?;
    text.split_whitespace()
        .next()
        .filter(|v| v.chars().next().map(|c| c.is_ascii_digit()).unwrap_or(false))
        .map(|v| v.to_string())
}

fn ver_key(v: &str) -> Vec<u64> {
    v.split(['.', '-'])
        .map(|s| s.parse().unwrap_or(0))
        .collect()
}

fn scan_versions(dir: &Path, current: Option<&str>) -> Vec<InstalledVersion> {
    let mut out = Vec::new();
    if let Ok(entries) = fs::read_dir(dir) {
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            let Some(rest) = name.strip_prefix("claude.exe.") else {
                continue;
            };
            let Some(ver) = rest.strip_suffix(".bak") else {
                continue;
            };
            if ver.is_empty() {
                continue;
            }
            let meta = fs::metadata(e.path()).ok();
            out.push(InstalledVersion {
                version: ver.to_string(),
                active: current == Some(ver),
                size: meta.as_ref().map(|m| m.len()).unwrap_or(0),
                mtime: meta
                    .as_ref()
                    .and_then(|m| m.modified().ok())
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0),
            });
        }
    }
    if let Some(cur) = current {
        if !out.iter().any(|v| v.version == cur) {
            let meta = fs::metadata(dir.join("claude.exe")).ok();
            out.push(InstalledVersion {
                version: cur.to_string(),
                active: true,
                size: meta.as_ref().map(|m| m.len()).unwrap_or(0),
                mtime: 0,
            });
        }
    }
    out.sort_by(|a, b| ver_key(&b.version).cmp(&ver_key(&a.version)));
    out
}

fn validate_version(v: &str) -> bool {
    !v.is_empty()
        && v.len() <= 32
        && v.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_')
}

fn fetch_tag(tag: &str) -> Option<String> {
    let url = format!("https://downloads.claude.ai/claude-code-releases/{tag}");
    let mut cmd = Command::new("curl.exe");
    cmd.args(["-fsSL", "--max-time", "20", &url]);
    run_output(&mut cmd)
        .map(|s| s.trim().to_string())
        .filter(|s| validate_version(s))
}

fn fetch_history() -> Vec<String> {
    const URLS: [&str; 2] = [
        "https://registry.npmmirror.com/@anthropic-ai/claude-code",
        "https://registry.npmjs.org/@anthropic-ai/claude-code",
    ];
    for url in URLS {
        let mut cmd = Command::new("curl.exe");
        cmd.args([
            "-fsSL",
            "--max-time",
            "25",
            "-H",
            "Accept: application/vnd.npm.install-v1+json",
            url,
        ]);
        let Some(text) = run_output(&mut cmd) else {
            continue;
        };
        let Ok(v) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        let Some(versions) = v.get("versions").and_then(|x| x.as_object()) else {
            continue;
        };
        let mut list: Vec<String> = versions
            .keys()
            .filter(|k| validate_version(k))
            .cloned()
            .collect();
        list.sort_by(|a, b| ver_key(b).cmp(&ver_key(a)));
        if !list.is_empty() {
            return list;
        }
    }
    Vec::new()
}

fn install_root(dir: Option<&str>) -> Result<PathBuf, String> {
    if let Some(d) = dir {
        let p = PathBuf::from(d);
        fs::create_dir_all(&p).map_err(|e| e.to_string())?;
        return Ok(p);
    }
    if let Some(exe) = find_claude() {
        if let Some(dir) = exe.parent() {
            return Ok(dir.to_path_buf());
        }
    }
    Err("未安装 Claude Code，请选择安装目录".into())
}

fn install_version(version: &str, dir: Option<&str>) -> Result<String, String> {
    let root = install_root(dir)?;
    let first_install = find_claude().is_none();
    if first_install && dir.is_some() {
        save_claude_dir(&root)?;
    }
    let target = root.join(format!("claude.exe.{version}.bak"));
    if target.is_file() {
        return Err("该版本已安装".into());
    }
    let part = root.join(format!("claude.exe.{version}.download"));
    let url = format!(
        "https://downloads.claude.ai/claude-code-releases/{version}/win32-x64/claude.exe"
    );
    let mut cmd = Command::new("curl.exe");
    cmd.args(["-fL", "--retry", "2", "--connect-timeout", "20", "-o"])
        .arg(&part)
        .arg(&url);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    let out = cmd.output().map_err(|e| format!("下载失败：{e}"))?;
    if !out.status.success() {
        let _ = fs::remove_file(&part);
        return Err("下载失败".into());
    }
    let size = fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
    if size < 50_000_000 {
        let _ = fs::remove_file(&part);
        return Err("下载文件不完整".into());
    }
    let mut head = [0u8; 2];
    {
        use std::io::Read;
        let mut f = fs::File::open(&part).map_err(|e| e.to_string())?;
        f.read_exact(&mut head).map_err(|e| e.to_string())?;
    }
    if &head != b"MZ" {
        let _ = fs::remove_file(&part);
        return Err("下载文件无效".into());
    }
    if fs::rename(&part, &target).is_err() {
        fs::copy(&part, &target).map_err(|e| e.to_string())?;
        let _ = fs::remove_file(&part);
    }
    if first_install && !root.join("claude.exe").is_file() {
        fs::copy(&target, root.join("claude.exe")).map_err(|e| format!("激活失败：{e}"))?;
    }
    Ok(version.to_string())
}

#[tauri::command]
pub async fn claude_local_info() -> Result<ClaudeLocalInfo, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let exe = find_claude();
        let current = exe.as_ref().and_then(|p| version_of(p));
        let dir = exe.as_ref().and_then(|p| p.parent().map(|d| d.to_path_buf()));
        let versions = match (&dir, current.as_deref()) {
            (Some(d), cur) => scan_versions(d, cur),
            _ => Vec::new(),
        };
        ClaudeLocalInfo {
            installed: exe.is_some(),
            current,
            path: exe.as_ref().map(|p| p.to_string_lossy().to_string()),
            dir: dir.map(|d| d.to_string_lossy().to_string()),
            versions,
        }
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn claude_remote_versions() -> Result<RemoteVersions, String> {
    tauri::async_runtime::spawn_blocking(|| RemoteVersions {
        stable: fetch_tag("stable"),
        latest: fetch_tag("latest"),
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn claude_remote_history() -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(fetch_history)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn claude_check_versions(
    versions: Vec<String>,
) -> Result<std::collections::HashMap<String, bool>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use std::collections::{HashMap, HashSet};
        use std::sync::{Arc, Mutex};

        let mut seen = HashSet::new();
        let list: Vec<String> = versions
            .into_iter()
            .filter(|v| validate_version(v) && seen.insert(v.clone()))
            .collect();
        if list.is_empty() {
            return HashMap::new();
        }

        let jobs = Arc::new(Mutex::new(list.into_iter()));
        let results = Arc::new(Mutex::new(HashMap::new()));
        let workers = 8;
        let mut handles = Vec::with_capacity(workers);
        for _ in 0..workers {
            let jobs = Arc::clone(&jobs);
            let results = Arc::clone(&results);
            handles.push(std::thread::spawn(move || loop {
                let version = match jobs.lock().ok().and_then(|mut it| it.next()) {
                    Some(v) => v,
                    None => break,
                };
                let url = format!(
                    "https://downloads.claude.ai/claude-code-releases/{version}/win32-x64/claude.exe"
                );
                let mut cmd = Command::new("curl.exe");
                cmd.args([
                    "-sL", "-I", "-o", "NUL", "--max-time", "20", "-w", "%{http_code}", &url,
                ]);
                #[cfg(windows)]
                cmd.creation_flags(CREATE_NO_WINDOW);
                let ok = cmd
                    .output()
                    .ok()
                    .map(|o| String::from_utf8_lossy(&o.stdout).trim().starts_with('2'))
                    .unwrap_or(false);
                if let Ok(mut map) = results.lock() {
                    map.insert(version, ok);
                }
            }));
        }
        for h in handles {
            let _ = h.join();
        }
        match Arc::try_unwrap(results) {
            Ok(m) => m.into_inner().unwrap_or_default(),
            Err(arc) => arc.lock().map(|m| m.clone()).unwrap_or_default(),
        }
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn claude_install_version(
    version: String,
    dir: Option<String>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let v = version.trim().to_string();
        let d = dir.as_deref().map(str::trim).filter(|d| !d.is_empty());
        if v == "stable" || v == "latest" {
            let resolved = fetch_tag(&v).ok_or("获取版本号失败")?;
            return install_version(&resolved, d);
        }
        if !validate_version(&v) {
            return Err("版本号不合法".into());
        }
        install_version(&v, d)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn claude_choose_dir() -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let script = r#"[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = '选择 Claude Code 安装目录'; $d.ShowNewFolderButton = $true; if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) }"#;
        let mut cmd = Command::new("powershell.exe");
        cmd.args(["-NoProfile", "-STA", "-Command", script]);
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);
        let out = cmd.output().map_err(|e| e.to_string())?;
        let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
        Ok(if text.is_empty() { None } else { Some(text) })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn claude_open_dir() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(|| {
        let dir = find_claude()
            .and_then(|p| p.parent().map(|d| d.to_path_buf()))
            .or_else(saved_claude_dir)
            .ok_or("未安装 Claude Code")?;
        let mut cmd = Command::new("explorer.exe");
        cmd.arg(&dir);
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd.spawn().map_err(|e| e.to_string())?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn claude_switch_version(version: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        if !validate_version(&version) {
            return Err("版本号不合法".into());
        }
        let exe = find_claude().ok_or("未安装 Claude Code")?;
        let dir = exe.parent().ok_or("安装目录无效")?.to_path_buf();
        let target = dir.join(format!("claude.exe.{version}.bak"));
        if !target.is_file() {
            return Err("该版本未安装".into());
        }
        let current = version_of(&exe);
        if current.as_deref() == Some(version.as_str()) {
            return Ok(());
        }
        if let Some(cur) = current {
            let bak = dir.join(format!("claude.exe.{cur}.bak"));
            if !bak.exists() {
                fs::copy(&exe, &bak).map_err(|e| format!("备份当前版本失败：{e}"))?;
            }
        }
        fs::copy(&target, &exe)
            .map_err(|_| "切换失败，请先关闭正在运行的 Claude Code".to_string())?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn claude_remove_version(version: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        if !validate_version(&version) {
            return Err("版本号不合法".into());
        }
        let exe = find_claude().ok_or("未安装 Claude Code")?;
        if version_of(&exe).as_deref() == Some(version.as_str()) {
            return Err("不能删除正在使用的版本".into());
        }
        let dir = exe.parent().ok_or("安装目录无效")?.to_path_buf();
        let target = dir.join(format!("claude.exe.{version}.bak"));
        if !target.is_file() {
            return Err("该版本不存在".into());
        }
        fs::remove_file(&target).map_err(|e| format!("删除失败：{e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn open_version_manager(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;
    let label = "version-manager";
    if let Some(win) = app.get_webview_window(label) {
        let _ = win.set_focus();
        return Ok(());
    }
    let win = tauri::WebviewWindowBuilder::new(
        &app,
        label,
        tauri::WebviewUrl::App("version.html".into()),
    )
    .title("版本管理")
    .inner_size(860.0, 720.0)
    .min_inner_size(720.0, 560.0)
    .center()
    .additional_browser_args(crate::OBSERVER_BROWSER_ARGS)
    .build()
    .map_err(|e| e.to_string())?;
    let _ = win.set_focus();
    Ok(())
}

// 供排序时比较版本号（保留给前端使用的辅助函数，避免重复实现）
#[allow(dead_code)]
fn cmp_version(a: &str, b: &str) -> Ordering {
    ver_key(a).cmp(&ver_key(b))
}
