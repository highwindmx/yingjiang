#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Deserialize;
use serde::Serialize;
use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use tauri::Emitter;
use tauri::Manager;
use tauri_plugin_dialog::DialogExt;
use tokio::sync::oneshot;

/// Windows 下隐藏子进程控制台窗口（防止运行时闪黑框）。
#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
fn hide_console(cmd: &mut Command) -> &mut Command {
    cmd.creation_flags(0x08000000) // CREATE_NO_WINDOW
}
#[cfg(not(windows))]
fn hide_console(cmd: &mut Command) -> &mut Command {
    cmd
}

/// 假死看门狗：每隔 STALL_POLL_SECS 轮询 stderr；若超过 STALL_LIMIT_SECS
/// 仍无任何输出且 ffmpeg 未退出，判定为假死并 kill，回报超时失败。
const STALL_POLL_SECS: u64 = 15;
const STALL_LIMIT_SECS: u64 = 120;

// ── 反序列化结构（与前端 FFmpegJob 对应，compile.ts 输出） ───────────────
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FFmpegJob {
    inputs: Vec<String>,
    /// 置于 -i 之前的全局参数（如 -hwaccel cuda）
    #[serde(default)]
    pre_args: Option<Vec<String>>,
    #[serde(default)]
    filter_complex: Option<String>,
    outputs: Vec<OutputSpec>,
}

#[derive(Deserialize)]
struct OutputSpec {
    maps: Vec<String>,
    args: Vec<String>,
    path: String,
}

/// 流式进度载荷（前端监听 "pipeline-progress"）。
#[derive(Serialize, Clone)]
struct ProgressPayload {
    job_id: String,
    time_sec: f64,
    total_sec: Option<f64>,
    speed: Option<f64>,
    frame: Option<u64>,
}

/// 完成载荷：作为 run_graph 命令的返回值（确定性，无事件时序竞态）交给前端。
#[derive(Serialize, Clone)]
struct DonePayload {
    job_id: String,
    success: bool,
    code: Option<i32>,
    stderr: String,
}

/// 实时日志行（前端监听 "pipeline-log"，用于队列里直接看 ffmpeg 运行输出）。
#[derive(Serialize, Clone)]
struct LogPayload {
    job_id: String,
    line: String,
}

#[derive(Serialize)]
struct FfmpegStatus {
    available: bool,
    version: String,
}

/// 程序根目录下的 ffmpeg_bin（resource_dir()/ffmpeg_bin）及其内是否已就位 ffmpeg 可执行文件
#[derive(Serialize)]
struct FfmpegRootDir {
    path: String,
    exists: bool,
}

/// 用户设置：目前只有自定义 ffmpeg 目录（null = 用默认候选目录查找）。
#[derive(Serialize, Deserialize, Default, Clone)]
struct AppSettings {
    ffmpeg_dir: Option<String>,
}

/// 作业注册表：job_id -> 子进程句柄（用于取消）。
struct JobRegistry(std::sync::Mutex<std::collections::HashMap<String, std::sync::Arc<std::sync::Mutex<std::process::Child>>>>);

impl Default for JobRegistry {
    fn default() -> Self {
        JobRegistry(std::sync::Mutex::new(std::collections::HashMap::new()))
    }
}

/// 计算 ffmpeg 候选目录（按优先级排序），与 bin_dir / ffmpeg_bin_dirs / setup 共用，避免重复拼装。
/// 1. 打包/双击 exe：resource_dir()/ffmpeg_bin（即 exe 同级根目录下的 ffmpeg_bin）
/// 2. 开发中：resource_dir()/binaries/ffmpeg_bin
/// 3. 开发中：项目根 tools/bin（备用）
/// 4. 兜底：app_config_dir()/ffmpeg_bin（一定可写，便于分发后 resources 只读时让用户有地方放二进制）
fn ffmpeg_candidate_dirs(app: &tauri::AppHandle) -> Vec<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(res) = app.path().resource_dir().ok() {
        candidates.push(res.join("ffmpeg_bin"));
        candidates.push(res.join("binaries").join("ffmpeg_bin"));
        candidates.push(res.join("..").join("tools").join("bin"));
    }
    if let Ok(cfg) = app.path().app_config_dir() {
        candidates.push(cfg.join("ffmpeg_bin"));
    }
    candidates
}

/// 启动即建立「可写」的 ffmpeg_bin 目录（忽略错误：只读位置会失败）。
/// 只建两处一定可写的位置：程序根目录的 ffmpeg_bin（开发期 target/release 可写）与用户数据目录的 ffmpeg_bin。
/// 注意：**不**自动建 `binaries/ffmpeg_bin` / `tools/bin`（它们只是查找候选；若程序包里没带，乱建反而污染目录）。
fn ensure_ffmpeg_dirs(app: &tauri::AppHandle) {
    let mut to_create: Vec<PathBuf> = Vec::new();
    if let Some(res) = app.path().resource_dir().ok() {
        to_create.push(res.join("ffmpeg_bin"));
    }
    if let Ok(cfg) = app.path().app_config_dir() {
        to_create.push(cfg.join("ffmpeg_bin"));
    }
    for p in to_create {
        let _ = std::fs::create_dir_all(&p);
    }
}

/// 配置根目录：<root>/config（便携：exe 同级；不可写则回退系统用户配置目录）。
fn config_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    if let Some(res) = app.path().resource_dir().ok() {
        let candidate = res.join("config");
        if std::fs::create_dir_all(&candidate).is_ok() {
            let probe = candidate.join(".writable_test");
            if std::fs::write(&probe, b"").is_ok() {
                let _ = std::fs::remove_file(&probe);
                return Ok(candidate);
            }
        }
    }
    let base = app
        .path()
        .app_config_dir()
        .map_err(|e| e.to_string())?
        .join("config");
    std::fs::create_dir_all(&base).map_err(|e| format!("创建配置目录失败: {e}"))?;
    Ok(base)
}

fn settings_file(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(config_root(app)?.join("settings.json"))
}

fn read_settings(app: &tauri::AppHandle) -> Option<AppSettings> {
    let f = settings_file(app).ok()?;
    let s = std::fs::read_to_string(&f).ok()?;
    serde_json::from_str(&s).ok()
}

/// 解析 ffmpeg 二进制所在目录（按顺序查找，命中即返回）。
/// 优先级：① 用户在设置里指定的自定义目录（若该目录下确有 ffmpeg）→ ② 默认候选目录顺序查找。
fn bin_dir(app: &tauri::AppHandle) -> Option<PathBuf> {
    if let Some(s) = read_settings(app) {
        if let Some(custom) = s.ffmpeg_dir {
            let p = PathBuf::from(custom);
            if p.join(if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" }).exists() {
                return Some(p);
            }
        }
    }
    ffmpeg_candidate_dirs(app)
        .into_iter()
        .find(|p| p.join(if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" }).exists())
}

/// 注入 bin 目录到 PATH，保证 ffmpeg.exe 能找到同目录的 av*.dll 等依赖。
fn with_bin_path(cmd: &mut Command, bin: &PathBuf) {
    let existing = std::env::var("PATH").unwrap_or_default();
    cmd.env(
        "PATH",
        format!("{}{}{}", bin.to_string_lossy(), std::path::MAIN_SEPARATOR, existing),
    );
}

#[tauri::command]
async fn check_ffmpeg(app: tauri::AppHandle) -> FfmpegStatus {
    match bin_dir(&app) {
        Some(dir) => {
            let bin = dir.join(if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" });
            let mut cmd = Command::new(&bin);
            hide_console(&mut cmd);
            with_bin_path(&mut cmd, &dir);
            match cmd.arg("-version").output() {
                Ok(o) if o.status.success() => {
                    let v = String::from_utf8_lossy(&o.stdout);
                    FfmpegStatus {
                        available: true,
                        version: v.lines().next().unwrap_or("").to_string(),
                    }
                }
                Ok(o) => FfmpegStatus {
                    available: false,
                    version: format!("ffmpeg 退出码 {:?}", o.status.code()),
                },
                Err(e) => FfmpegStatus {
                    available: false,
                    version: format!("执行失败: {e}"),
                },
            }
        }
        None => FfmpegStatus {
            available: false,
            version: "未找到 ffmpeg（resources 未打包或开发环境未放置二进制）".into(),
        },
    }
}

/// 只返回「程序根目录的 ffmpeg_bin」这一处（resource_dir()/ffmpeg_bin），以及其中是否已有 ffmpeg 可执行文件。
/// 缺失引导弹窗的「第二步」只盯这一处，并提供「打开文件夹」按钮。
#[tauri::command]
fn ffmpeg_root_bin_dir(app: tauri::AppHandle) -> FfmpegRootDir {
    let p = app
        .path()
        .resource_dir()
        .ok()
        .map(|r| r.join("ffmpeg_bin"))
        .unwrap_or_default();
    let bin = p.join(if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" });
    FfmpegRootDir {
        path: p.to_string_lossy().into_owned(),
        exists: bin.exists(),
    }
}

/// 在系统文件管理器里打开目录（目录不存在则先建好）。用于 ffmpeg 缺失引导的「打开文件夹」按钮。
#[tauri::command]
fn open_folder(path: String) -> Result<(), String> {
    let _ = std::fs::create_dir_all(&path);
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(&path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(&path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 直接在系统文件管理器里打开「我的预设」目录
#[tauri::command]
fn open_presets_folder(app: tauri::AppHandle) -> Result<(), String> {
    let dir = presets_dir(&app)?;
    open_folder(dir.to_string_lossy().into_owned())
}

/// 读取用户设置（自定义 ffmpeg 目录等）。无文件时返回默认值（ffmpeg_dir = null，走默认查找）。
#[tauri::command]
fn get_settings(app: tauri::AppHandle) -> AppSettings {
    read_settings(&app).unwrap_or_default()
}

/// 设置/清除自定义 ffmpeg 目录。传 null 表示恢复默认查找逻辑。
/// 会校验目录存在且内含 ffmpeg 可执行文件，校验失败返回错误（前端据此提示）。
#[tauri::command]
fn set_ffmpeg_dir(app: tauri::AppHandle, path: Option<String>) -> Result<(), String> {
    if let Some(p) = &path {
        let p = p.trim();
        if p.is_empty() {
            return Err("路径不能为空".into());
        }
        let pb = PathBuf::from(p);
        if !pb.is_dir() {
            return Err("目录不存在".into());
        }
        let bin = pb.join(if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" });
        if !bin.exists() {
            return Err("该目录下未找到 ffmpeg 可执行文件".into());
        }
    }
    let mut s = read_settings(&app).unwrap_or_default();
    s.ffmpeg_dir = path;
    let f = settings_file(&app)?;
    if let Some(parent) = f.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    std::fs::write(&f, serde_json::to_string_pretty(&s).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// 打开系统文件夹选择器，返回选中目录路径（取消则返回 null）。用于设置自定义 ffmpeg 目录。
#[tauri::command]
fn pick_folder(app: tauri::AppHandle) -> Option<String> {
    app.dialog()
        .file()
        .blocking_pick_folder()
        .map(|p| p.to_string())
}

/// 启动一条图作业（异步、非阻塞）：spawn 子进程后立刻返回，
/// 进度通过事件 pipeline-progress{job_id} 流式回传；结束通过 oneshot 把 DonePayload 作为命令返回值交给前端（不再依赖 pipeline-done 事件）。
#[tauri::command]
async fn run_graph(
    state: tauri::State<'_, JobRegistry>,
    app: tauri::AppHandle,
    job_id: String,
    job: FFmpegJob,
) -> Result<DonePayload, String> {
    if job.inputs.is_empty() {
        return Err("图缺少输入文件".into());
    }
    if job.outputs.is_empty() {
        return Err("图缺少输出节点".into());
    }

    let dir = bin_dir(&app).ok_or_else(|| "未找到 ffmpeg 二进制".to_string())?;
    let bin = dir.join(if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" });

    // 拼 argv：[-y] [preArgs] [-i in]... [-filter_complex ...] ([-map m] args path)...
    let mut argv: Vec<String> = vec!["-y".into()];
    if let Some(pre) = &job.pre_args {
        argv.extend(pre.clone());
    }
    for inp in &job.inputs {
        argv.push("-i".into());
        argv.push(inp.clone());
    }
    if let Some(fc) = &job.filter_complex {
        argv.push("-filter_complex".into());
        argv.push(fc.clone());
    }
    for o in &job.outputs {
        for m in &o.maps {
            argv.push("-map".into());
            argv.push(m.clone());
        }
        argv.extend(o.args.clone());
        argv.push(o.path.clone());
    }

    let mut cmd = Command::new(&bin);
    hide_console(&mut cmd);
    with_bin_path(&mut cmd, &dir);
    cmd.args(&argv);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动 ffmpeg 失败: {e}"))?;
    let stderr_pipe = child.stderr.take().expect("stderr 已设为 piped");
    let child = std::sync::Arc::new(std::sync::Mutex::new(child));
    state
        .0
        .lock()
        .unwrap()
        .insert(job_id.clone(), child.clone());

    // 假死看门狗共享状态：最近一次有输出时间 + 是否已回报完成（保证只 emit 一次）
    let last_active = std::sync::Arc::new(std::sync::Mutex::new(Instant::now()));
    let done_emitted = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    // 完成信号：既发事件（兼容/兜底），也通过 oneshot 让 run_graph 命令直接返回结果，
    // 前端 await invoke 即可拿到成败，彻底消除「事件早于回调注册」导致的状态卡死。
    let (done_tx, done_rx) = oneshot::channel::<DonePayload>();
    // oneshot::Sender 不可 Copy，而 emit_done 是可被多次调用的 Fn；用 Mutex<Option> 包起来，
    // 只在首次（done_emitted 抢到 true 的那次）取出并 send，其余调用安全跳过。
    let done_tx = std::sync::Mutex::new(Some(done_tx));
    let emit_done: std::sync::Arc<dyn Fn(DonePayload) + Send + Sync> = {
        let done_emitted = done_emitted.clone();
        let tx = done_tx;
        std::sync::Arc::new(move |payload: DonePayload| {
            if done_emitted
                .compare_exchange(
                    false,
                    true,
                    std::sync::atomic::Ordering::SeqCst,
                    std::sync::atomic::Ordering::SeqCst,
                )
                .is_ok()
            {
                if let Some(sender) = tx.lock().unwrap().take() {
                    let _ = sender.send(payload);
                }
            }
        })
    };

    // 静默任务判定：输出用了流拷贝（-c copy / -c:v copy / -c:a copy）时不输出周期进度，
    // 看门狗不应因为"长时间无输出"而误杀，应等 ffmpeg 自己退出。
    let quiet_ok = job.outputs.iter().any(|o| {
        let mut it = o.args.iter().peekable();
        while let Some(a) = it.next() {
            if *a == "-c" || *a == "-c:v" || *a == "-c:a" {
                if it.peek().map(|v| **v == "copy").unwrap_or(false) {
                    return true;
                }
            }
        }
        false
    });

    // 读线程：持续消费 stderr 解析进度；ffmpeg 退出后回收并回报结果
    let reader_app = app.clone();
    let reader_child = child.clone();
    let reader_jid = job_id.clone();
    let reader_last = last_active.clone();
    let reader_emit = emit_done.clone();
    std::thread::spawn(move || {
        let mut pipe = stderr_pipe;
        let mut buf = [0u8; 4096];
        let mut leftover = String::new();
        let mut full = String::new();
        let mut total_sec: Option<f64> = None;
        loop {
            match pipe.read(&mut buf) {
                Ok(0) => break, // 管道关闭 = ffmpeg 已退出
                Ok(n) => {
                    *reader_last.lock().unwrap() = Instant::now();
                    let chunk = String::from_utf8_lossy(&buf[..n]);
                    full.push_str(&chunk);
                    leftover.push_str(&chunk);
                    while let Some(pos) = leftover.find('\n') {
                        let line = leftover[..pos].trim_end().to_string();
                        leftover.replace_range(..pos + 1, "");
                        if let Some((t, sp)) = parse_progress(&line) {
                            let _ = reader_app.emit(
                                "pipeline-progress",
                                ProgressPayload {
                                    job_id: reader_jid.clone(),
                                    time_sec: t,
                                    total_sec,
                                    speed: sp,
                                    frame: parse_frame(&line),
                                },
                            );
                        }
                        // 实时日志：每行都回传，前端可在队列里直接看到 ffmpeg 运行输出
                        let _ = reader_app.emit(
                            "pipeline-log",
                            LogPayload { job_id: reader_jid.clone(), line: line.clone() },
                        );
                        // 普通任务也能拿到真实总时长：捕获首个 "Duration: HH:MM:SS.ss"
                        if total_sec.is_none() {
                            if let Some(sec) = parse_duration(&line) {
                                total_sec = Some(sec);
                            }
                        }
                    }
                }
                Err(_) => break,
            }
        }
        let status = reader_child.lock().unwrap().wait();
        let (success, code) = match status {
            Ok(s) => (s.success(), s.code()),
            Err(_) => (false, None),
        };
        reader_emit(DonePayload {
            job_id: reader_jid.clone(),
            success,
            code,
            stderr: full,
        });
        if let Some(reg) = reader_app.try_state::<JobRegistry>() {
            reg.0.lock().unwrap().remove(&reader_jid);
        }
    });

    // 看门狗线程：若 ffmpeg 超过阈值仍无任何输出且未退出，判定假死并 kill
    let wd_child = child.clone();
    let wd_jid = job_id.clone();
    let wd_last = last_active.clone();
    let wd_emit = emit_done.clone();
    let wd_done = done_emitted.clone();
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(Duration::from_secs(STALL_POLL_SECS));
            if wd_done.load(std::sync::atomic::Ordering::SeqCst) {
                break;
            }
            if wd_last.lock().unwrap().elapsed() > Duration::from_secs(STALL_LIMIT_SECS) {
                // 静默任务（流拷贝）正常无周期输出：只要进程还活着就不杀，等它自己退出
                if quiet_ok {
                    match wd_child.lock().unwrap().try_wait() {
                        Ok(Some(_)) => {
                            // 已自行退出：交给读线程回报完成，看门狗直接收尾（绝不能落到下面的 kill+误报失败）
                            break;
                        }
                        _ => {
                            // 仍活着：重置计时，继续等待（不杀）
                            *wd_last.lock().unwrap() = Instant::now();
                            continue;
                        }
                    }
                }
                let _ = wd_child.lock().unwrap().kill();
                wd_emit(DonePayload {
                    job_id: wd_jid.clone(),
                    success: false,
                    code: None,
                    stderr: format!(
                        "处理超时：已超过 {} 秒无任何输出，ffmpeg 可能已假死，已自动终止。",
                        STALL_LIMIT_SECS
                    ),
                });
                break;
            }
        }
    });

    // 等待 ffmpeg 真正结束（读线程/看门狗回报），把完成结果作为命令返回值交给前端。
    // 这是确定性的完成信号，不再依赖事件时序，从根本上消除「状态卡在运行中」。
    let done = done_rx
        .await
        .map_err(|_| "ffmpeg 进程通信中断（未收到完成信号）".to_string())?;
    Ok(done)
}

/// 取消一条正在运行的作业（kill 子进程）。返回是否找到该作业。
#[tauri::command]
async fn cancel_graph(state: tauri::State<'_, JobRegistry>, job_id: String) -> Result<bool, String> {
    let map = state.0.lock().unwrap();
    if let Some(child) = map.get(&job_id) {
        let _ = child.lock().unwrap().kill();
        Ok(true)
    } else {
        Ok(false)
    }
}

/// 从 ffmpeg 进度行解析 time=HH:MM:SS.ss 与 speed=。
fn parse_progress(line: &str) -> Option<(f64, Option<f64>)> {
    let t = line.find("time=")?;
    let rest = &line[t + 5..];
    let tok: String = rest
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == ':' || *c == '.')
        .collect();
    let parts: Vec<&str> = tok.split(':').collect();
    if parts.len() != 3 {
        return None;
    }
    let h: f64 = parts[0].parse().ok()?;
    let m: f64 = parts[1].parse().ok()?;
    let s: f64 = parts[2].parse().ok()?;
    let time_sec = h * 3600.0 + m * 60.0 + s;
    let speed = line.find("speed=").and_then(|i| {
        let r = &line[i + 6..];
        let t2: String = r.chars().take_while(|c| c.is_ascii_digit() || *c == '.').collect();
        t2.parse::<f64>().ok()
    });
    Some((time_sec, speed))
}

/// 解析 ffmpeg 进度行的 frame=NNN。
fn parse_frame(line: &str) -> Option<u64> {
    let i = line.find("frame=")?;
    let r = &line[i + 6..];
    let t: String = r.chars().take_while(|c| c.is_ascii_digit()).collect();
    t.parse::<u64>().ok()
}

/// 从 ffmpeg 的输入信息行解析总时长，形如 "  Duration: 00:02:15.40, start: ..."。
fn parse_duration(line: &str) -> Option<f64> {
    let idx = line.find("Duration: ")?;
    let rest = &line[idx + "Duration: ".len()..];
    let tok: String = rest
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == ':' || *c == '.')
        .collect();
    let parts: Vec<&str> = tok.split(':').collect();
    if parts.len() != 3 {
        return None;
    }
    let h: f64 = parts[0].parse().ok()?;
    let m: f64 = parts[1].parse().ok()?;
    let s: f64 = parts[2].parse().ok()?;
    Some(h * 3600.0 + m * 60.0 + s)
}

/// 原生文件选择对话框（返回完整绝对路径）。WebView2 的 <input type=file> 拿不到真实路径，
/// 因此文件选择统一走 Rust 端对话框，保证路径完整可用。
#[tauri::command]
fn pick_file(app: tauri::AppHandle) -> Option<String> {
    app.dialog()
        .file()
        .blocking_pick_file()
        .map(|p| p.to_string())
}

/// 判断路径是否已存在（用于「输出文件已存在」的覆盖前提示）。
#[tauri::command]
fn file_exists(path: String) -> bool {
    std::path::Path::new(&path).exists()
}

#[tauri::command]
fn pick_files(app: tauri::AppHandle) -> Option<Vec<String>> {
    app.dialog()
        .file()
        .blocking_pick_files()
        .map(|v| v.into_iter().map(|p| p.to_string()).collect())
}

/// 探测本机可用硬件加速（解码 -hwaccel 与硬件编码器）。
#[derive(Serialize, Default)]
struct HwAccelInfo {
    decoders: Vec<String>,
    encoders: Vec<String>,
}

/// 实跑一小段合成视频来验证某个硬件编码器是否真的能用。
/// 只看「-encoders 里列出来」是不够的：ffmpeg 编译进去了不代表本机有对应显卡/驱动。
fn probe_encoder(bin: &PathBuf, dir: &PathBuf, enc: &str) -> bool {
    let mut cmd = Command::new(bin);
    hide_console(&mut cmd);
    with_bin_path(&mut cmd, dir);
    cmd.args([
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=black:s=320x240:r=25:d=0.2",
        "-frames:v",
        "2",
        "-c:v",
        enc,
        "-f",
        "null",
        "-",
    ]);
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    matches!(cmd.status(), Ok(s) if s.success())
}

/// 验证某个 -hwaccel 方法能否真的初始化出硬件设备。
fn probe_hwdevice(bin: &PathBuf, dir: &PathBuf, method: &str) -> bool {
    let mut cmd = Command::new(bin);
    hide_console(&mut cmd);
    with_bin_path(&mut cmd, dir);
    cmd.args([
        "-hide_banner",
        "-loglevel",
        "error",
        "-init_hw_device",
        &format!("{method}=probe"),
        "-f",
        "lavfi",
        "-i",
        "nullsrc=s=64x64:d=0.1",
        "-frames:v",
        "1",
        "-f",
        "null",
        "-",
    ]);
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    matches!(cmd.status(), Ok(s) if s.success())
}

#[tauri::command]
async fn detect_hwaccel(app: tauri::AppHandle) -> HwAccelInfo {
    let mut info = HwAccelInfo::default();
    let Some(dir) = bin_dir(&app) else { return info };
    let bin = dir.join(if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" });

    // 第一步：拿到「编译进 ffmpeg 的候选集」
    let mut dec_cands: Vec<String> = Vec::new();
    if let Ok(o) = {
        let mut cmd = Command::new(&bin);
        hide_console(&mut cmd);
        with_bin_path(&mut cmd, &dir);
        cmd.arg("-hwaccels").output()
    } {
        for line in String::from_utf8_lossy(&o.stdout).lines() {
            let l = line.trim();
            if l.is_empty() || l.starts_with("Hardware") || l.starts_with("ffmpeg") {
                continue;
            }
            // 这几种要么不是真设备、要么在桌面场景没意义，直接排除
            if matches!(l, "none" | "drm" | "opencl" | "vulkan") {
                continue;
            }
            dec_cands.push(l.to_string());
        }
    }

    let mut enc_cands: Vec<String> = Vec::new();
    if let Ok(o) = {
        let mut cmd = Command::new(&bin);
        hide_console(&mut cmd);
        with_bin_path(&mut cmd, &dir);
        cmd.arg("-encoders").output()
    } {
        for line in String::from_utf8_lossy(&o.stdout).lines() {
            let t = line.trim();
            if !t.starts_with('V') {
                continue; // 只要视频编码器
            }
            let Some(name) = t.split_whitespace().nth(1) else { continue };
            let lower = name.to_lowercase();
            if lower.ends_with("_nvenc")
                || lower.ends_with("_qsv")
                || lower.ends_with("_amf")
                || lower.ends_with("_videotoolbox")
                || lower.ends_with("_vaapi")
                || lower.ends_with("_mf")
            {
                enc_cands.push(name.to_string());
            }
        }
        enc_cands.sort();
        enc_cands.dedup();
    }

    // 第二步：并发冒烟测试，只保留真能跑起来的
    let mut handles = Vec::new();
    for e in enc_cands {
        let (b, d) = (bin.clone(), dir.clone());
        handles.push(std::thread::spawn(move || {
            if probe_encoder(&b, &d, &e) { Some(("enc", e)) } else { None }
        }));
    }
    for m in dec_cands {
        let (b, d) = (bin.clone(), dir.clone());
        handles.push(std::thread::spawn(move || {
            if probe_hwdevice(&b, &d, &m) { Some(("dec", m)) } else { None }
        }));
    }
    for h in handles {
        if let Ok(Some((kind, name))) = h.join() {
            if kind == "enc" {
                info.encoders.push(name);
            } else {
                info.decoders.push(name);
            }
        }
    }
    info.encoders.sort();
    info.decoders.sort();
    info
}

// ── 媒体探测与帧预览（时长剪切节点用） ─────────────────────────────────
#[derive(Serialize, Default)]
struct MediaInfo {
    duration: f64,
    width: u32,
    height: u32,
    has_audio: bool,
}

/// 用完整解码（ffmpeg -f null）得到真实时长（秒）。
/// 规避某些 mp3 的 VBR 头/容器时长字段误报（会比真实采样长近一倍），
/// 那种情况下静止视频（图片+音频）会按错误时长截断、后半段只剩静音。
/// 仅对纯音频（无视频流）文件调用，避免长视频完整解码拖慢探测。
fn probe_true_duration(app: &tauri::AppHandle, path: &str) -> Option<f64> {
    let dir = bin_dir(app)?;
    let bin = dir.join(if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" });
    let mut cmd = Command::new(&bin);
    hide_console(&mut cmd);
    with_bin_path(&mut cmd, &dir);
    cmd.args(["-hide_banner", "-i", path, "-f", "null", "-"]);
    let Ok(out) = cmd.output() else { return None };
    let stderr = String::from_utf8_lossy(&out.stderr);
    // 取最后一个 time= 后的时间戳：解码收尾时的真实进度（HH:MM:SS.xx 或 SS.xx）
    let mut last: Option<f64> = None;
    for tok in stderr.split("time=").skip(1) {
        let s: String = tok
            .chars()
            .take_while(|c| c.is_ascii_digit() || *c == ':' || *c == '.')
            .collect();
        if let Some(secs) = parse_hms(&s) {
            last = Some(secs);
        }
    }
    last
}

/// 解析 ffmpeg 的 time= 字段：HH:MM:SS.xx 或 SS.xx，都转成秒。
fn parse_hms(s: &str) -> Option<f64> {
    if s.is_empty() {
        return None;
    }
    let mut total = 0.0;
    for p in s.split(':') {
        let v: f64 = p.parse().ok()?;
        total = total * 60.0 + v;
    }
    Some(total)
}

/// 用 ffprobe 拿时长/分辨率/是否有音轨。失败时返回全 0，前端自行降级。
#[tauri::command]
async fn probe_media(app: tauri::AppHandle, path: String) -> MediaInfo {
    let mut info = MediaInfo::default();
    let Some(dir) = bin_dir(&app) else { return info };
    let probe = dir.join(if cfg!(windows) { "ffprobe.exe" } else { "ffprobe" });
    let mut cmd = Command::new(&probe);
    hide_console(&mut cmd);
    with_bin_path(&mut cmd, &dir);
    cmd.args([
        "-v",
        "error",
        "-show_entries",
        "format=duration:stream=codec_type,width,height",
        "-of",
        "json",
        &path,
    ]);
    let Ok(o) = cmd.output() else { return info };
    let Ok(v) = serde_json::from_slice::<serde_json::Value>(&o.stdout) else { return info };
    info.duration = v["format"]["duration"]
        .as_str()
        .and_then(|s| s.parse::<f64>().ok())
        .unwrap_or(0.0);
    // 纯音频（无视频流）：用完整解码覆盖容器头时长，规避元数据误报
    if info.has_audio && info.width == 0 {
        if let Some(t) = probe_true_duration(&app, &path) {
            if t > 0.0 {
                info.duration = t;
            }
        }
    }
    if let Some(streams) = v["streams"].as_array() {
        for s in streams {
            match s["codec_type"].as_str() {
                Some("video") => {
                    if info.width == 0 {
                        info.width = s["width"].as_u64().unwrap_or(0) as u32;
                        info.height = s["height"].as_u64().unwrap_or(0) as u32;
                    }
                }
                Some("audio") => info.has_audio = true,
                _ => {}
            }
        }
    }
    info
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn base64_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity((data.len() + 2) / 3 * 4);
    for chunk in data.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        out.push(B64[(n >> 18 & 63) as usize] as char);
        out.push(B64[(n >> 12 & 63) as usize] as char);
        out.push(if chunk.len() > 1 { B64[(n >> 6 & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { B64[(n & 63) as usize] as char } else { '=' });
    }
    out
}

/// 抽取指定时间点的一帧，返回 data:image/jpeg;base64 供 <img> 直接显示。
/// 走 pipe:1 拿字节，不落临时文件。
#[tauri::command]
async fn extract_frame(app: tauri::AppHandle, path: String, time_sec: f64, width: Option<u32>) -> Result<String, String> {
    let dir = bin_dir(&app).ok_or_else(|| "未找到 ffmpeg".to_string())?;
    let bin = dir.join(if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" });
    let w = width.unwrap_or(320).max(80);
    let mut cmd = Command::new(&bin);
    hide_console(&mut cmd);
    with_bin_path(&mut cmd, &dir);
    cmd.args([
        "-hide_banner",
        "-loglevel",
        "error",
        "-ss",
        &format!("{:.3}", time_sec.max(0.0)),
        "-i",
        &path,
        "-frames:v",
        "1",
        "-vf",
        &format!("scale={w}:-2"),
        "-f",
        "image2",
        "-c:v",
        "mjpeg",
        "-q:v",
        "4",
        "pipe:1",
    ]);
    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let out = cmd.output().map_err(|e| format!("抽帧失败: {e}"))?;
    if out.stdout.is_empty() {
        return Err(format!(
            "该时间点取不到画面：{}",
            String::from_utf8_lossy(&out.stderr).lines().last().unwrap_or("")
        ));
    }
    Ok(format!("data:image/jpeg;base64,{}", base64_encode(&out.stdout)))
}

// ── 节点图存取：原生对话框 + 预设库 ───────────────────────────────────
#[tauri::command]
fn save_graph_file(app: tauri::AppHandle, content: String, default_name: String) -> Result<Option<String>, String> {
    let picked = app
        .dialog()
        .file()
        .add_filter("影匠节点图", &["yjgraph"])
        .set_file_name(&default_name)
        .blocking_save_file();
    let Some(p) = picked else { return Ok(None) };
    let path = p.into_path().map_err(|e| e.to_string())?;
    std::fs::write(&path, content).map_err(|e| format!("写入失败: {e}"))?;
    Ok(Some(path.to_string_lossy().to_string()))
}

#[derive(Serialize)]
struct LoadedGraph {
    path: String,
    content: String,
}

#[tauri::command]
fn open_graph_file(app: tauri::AppHandle) -> Result<Option<LoadedGraph>, String> {
    let picked = app
        .dialog()
        .file()
        .add_filter("影匠节点图", &["yjgraph", "json"])
        .blocking_pick_file();
    let Some(p) = picked else { return Ok(None) };
    let path = p.into_path().map_err(|e| e.to_string())?;
    let content = std::fs::read_to_string(&path).map_err(|e| format!("读取失败: {e}"))?;
    Ok(Some(LoadedGraph {
        path: path.to_string_lossy().to_string(),
        content,
    }))
}

/// 配置目录：优先 exe 同级根目录下的 config/<sub>（便携部署，与 ffmpeg_bin 思路一致），
/// 若该位置不可写（如装在 Program Files）则回退到系统用户配置目录 config/<sub>。
fn config_dir(app: &tauri::AppHandle, sub: &str) -> Result<PathBuf, String> {
    if let Some(res) = app.path().resource_dir().ok() {
        let candidate = res.join("config").join(sub);
        if std::fs::create_dir_all(&candidate).is_ok() {
            let probe = candidate.join(".writable_test");
            if std::fs::write(&probe, b"").is_ok() {
                let _ = std::fs::remove_file(&probe);
                return Ok(candidate);
            }
        }
    }
    let base = app
        .path()
        .app_config_dir()
        .map_err(|e| e.to_string())?
        .join("config")
        .join(sub);
    std::fs::create_dir_all(&base).map_err(|e| format!("创建配置目录失败: {e}"))?;
    Ok(base)
}

fn presets_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    config_dir(app, "presets")
}

#[derive(Serialize)]
struct PresetItem {
    name: String,
    content: String,
}

#[tauri::command]
fn list_presets(app: tauri::AppHandle) -> Result<Vec<PresetItem>, String> {
    let dir = presets_dir(&app)?;
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir(&dir) else { return Ok(out) };
    for entry in rd.flatten() {
        let p = entry.path();
        if p.extension().and_then(|e| e.to_str()) != Some("yjgraph") {
            continue;
        }
        let name = p.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
        if let Ok(content) = std::fs::read_to_string(&p) {
            out.push(PresetItem { name, content });
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(out)
}

/// 文件名清洗：预设名/节点 id 由用户输入，必须挡掉路径穿越与非法字符。
/// 额外处理三类 Windows 坑：控制字符、尾随点、保留设备名(CON/NUL/COM1…)。
fn safe_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .filter(|c| !matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .filter(|c| !c.is_control())
        .collect();
    // Windows 会静默剥掉尾随的 '.' 和空格，导致存/删文件名对不上
    let trimmed = cleaned.trim().trim_end_matches('.').trim();
    if trimmed.is_empty() || trimmed.chars().all(|c| c == '.') {
        return String::new();
    }
    // 保留设备名即便带扩展名也仍指向设备，写入会挂起
    const RESERVED: [&str; 22] = [
        "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7",
        "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    ];
    if RESERVED.iter().any(|r| trimmed.eq_ignore_ascii_case(r)) {
        return format!("_{trimmed}");
    }
    trimmed.to_string()
}

#[tauri::command]
fn save_preset(app: tauri::AppHandle, name: String, content: String) -> Result<(), String> {
    let n = safe_name(&name);
    if n.is_empty() {
        return Err("预设名不能为空".into());
    }
    let dir = presets_dir(&app)?;
    std::fs::write(dir.join(format!("{n}.yjgraph")), content).map_err(|e| format!("保存失败: {e}"))
}

#[tauri::command]
fn delete_preset(app: tauri::AppHandle, name: String) -> Result<(), String> {
    let n = safe_name(&name);
    if n.is_empty() {
        return Err("预设名不合法".into());
    }
    let f = presets_dir(&app)?.join(format!("{n}.yjgraph"));
    if f.exists() {
        std::fs::remove_file(&f).map_err(|e| format!("删除失败: {e}"))?;
    }
    Ok(())
}

// ── 自定义节点：表单定义的节点类型，按 <id>.json 原样存取 ─────────────────
fn custom_nodes_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    config_dir(app, "custom_nodes")
}

#[derive(Serialize)]
struct CustomNodeItem {
    id: String,
    json: String,
}

#[tauri::command]
fn list_custom_nodes(app: tauri::AppHandle) -> Result<Vec<CustomNodeItem>, String> {
    let dir = custom_nodes_dir(&app)?;
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir(&dir) else { return Ok(out) };
    for entry in rd.flatten() {
        let p = entry.path();
        if p.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let id = p.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
        if let Ok(json) = std::fs::read_to_string(&p) {
            out.push(CustomNodeItem { id, json });
        }
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(out)
}

#[tauri::command]
fn save_custom_node(app: tauri::AppHandle, id: String, json: String) -> Result<(), String> {
    let n = safe_name(&id);
    if n.is_empty() {
        return Err("节点 id 不能为空".into());
    }
    if serde_json::from_str::<serde_json::Value>(&json).is_err() {
        return Err("节点定义不是合法的 JSON".into());
    }
    let dir = custom_nodes_dir(&app)?;
    std::fs::write(dir.join(format!("{n}.json")), json).map_err(|e| format!("保存失败: {e}"))
}

#[tauri::command]
fn delete_custom_node(app: tauri::AppHandle, id: String) -> Result<(), String> {
    let n = safe_name(&id);
    if n.is_empty() {
        return Err("节点 id 不合法".into());
    }
    let f = custom_nodes_dir(&app)?.join(format!("{n}.json"));
    if f.exists() {
        std::fs::remove_file(&f).map_err(|e| format!("删除失败: {e}"))?;
    }
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .manage(JobRegistry::default())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            // 启动即建立 ffmpeg_bin 候选目录（根目录 + 用户数据目录），缺失自动建好
            ensure_ffmpeg_dirs(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            check_ffmpeg,
            ffmpeg_root_bin_dir,
            open_folder,
            run_graph,
            cancel_graph,
            file_exists,
            pick_file,
            pick_files,
            detect_hwaccel,
            probe_media,
            extract_frame,
            save_graph_file,
            open_graph_file,
            list_presets,
            save_preset,
            delete_preset,
            list_custom_nodes,
            save_custom_node,
            delete_custom_node,
            open_url,
            open_presets_folder,
            get_settings,
            set_ffmpeg_dir,
            pick_folder
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

/// 用系统默认浏览器打开外部链接（Tauri WebView 不处理 <a target=_blank> 点击）。
///
/// 安全：只放行 http/https。Windows 上 `cmd /c start` 会把参数当「程序或文档」执行，
/// 若 url 可被外部数据污染（导入的图/预设等），传 `calc.exe` 之类就是任意程序执行。
#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    let u = url.trim();
    if !(u.starts_with("http://") || u.starts_with("https://")) {
        return Err("只允许打开 http/https 链接".into());
    }
    // 换行/回车会被 cmd 解析成新命令，直接拒绝
    if u.contains(['\r', '\n', '"']) {
        return Err("链接包含非法字符".into());
    }
    let url = u.to_string();
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("cmd")
            .args(["/c", "start", "", &url])
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&url)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(&url)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}
