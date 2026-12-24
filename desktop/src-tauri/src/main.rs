#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
//! Runs one lightweight `raptor --client` proxy per open desktop session and
//! relays its JSON lines to and from the window. The proxies attach to background
//! daemon sessions, so closing the window detaches while work keeps running.
//! Also maintains a system tray icon showing live daemon session status.
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};

#[derive(Default)]
struct Bridge(Mutex<HashMap<u32, ChildStdin>>);

/// Guards against opening two sign-in windows at once.
#[derive(Default)]
struct SignIn(Arc<AtomicBool>);

struct SignInGuard(Arc<AtomicBool>);

impl Drop for SignInGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct DaemonSessionSummary {
    id: String,
    title: String,
    status: String,
    busy: bool,
    pending: Option<String>,
}

#[derive(Default)]
struct TrayStatus {
    has_sessions: AtomicBool,
    wake: (Mutex<bool>, Condvar),
}

impl TrayStatus {
    fn notify_refresh(&self) {
        if let Ok(mut pending) = self.wake.0.lock() {
            *pending = true;
            self.wake.1.notify_all();
        }
    }

    fn wait_timeout(&self, duration: Duration) {
        if let Ok(mut pending) = self.wake.0.lock() {
            if !*pending {
                let (next, _) = self
                    .wake
                    .1
                    .wait_timeout(pending, duration)
                    .unwrap_or_else(|e| e.into_inner());
                pending = next;
            }
            *pending = false;
        }
    }
}

const LOGIN_WINDOW: &str = "signin";
const TRAY_ID: &str = "raptor-tray";
const LOGIN_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const COOKIE_POLL: Duration = Duration::from_millis(300);
const TRAY_POLL: Duration = Duration::from_secs(3);
const MAX_TRAY_SESSIONS: usize = 8;

fn domain_matches(cookie_domain: &str, host: &str) -> bool {
    let cookie_domain = cookie_domain.trim_start_matches('.').to_ascii_lowercase();
    let host = host.to_ascii_lowercase();
    !cookie_domain.is_empty()
        && (host == cookie_domain || host.ends_with(&format!(".{cookie_domain}")))
}

fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn clip_label(text: &str, max_chars: usize) -> String {
    let cleaned = text.trim();
    let count = cleaned.chars().count();
    if count <= max_chars {
        return cleaned.to_string();
    }
    let prefix: String = cleaned.chars().take(max_chars.saturating_sub(1)).collect();
    format!("{prefix}…")
}

/// Opens a persistent sign-in webview at `url` and resolves with the claude.ai
/// `sessionKey` cookie once the person finishes signing in. Closing the window
/// (or calling `cancel_sign_in`) resolves with `None`. The command is async and
/// polls on a worker thread because reading cookies deadlocks if done on the
/// main thread on Windows. The non-incognito profile is kept between sign-ins so
/// repeated sign-ins reuse the same browser session instead of creating a new one.
#[tauri::command]
async fn sign_in(app: AppHandle, url: Option<String>) -> Result<Option<String>, String> {
    let target = url.unwrap_or_else(|| "https://claude.ai/login".into());
    let parsed = tauri::Url::parse(&target).map_err(|e| format!("Invalid sign-in address: {e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("Sign-in address must start with http:// or https://.".into());
    }
    let host = parsed.host_str().ok_or("The sign-in address has no host.")?.to_string();
    let mut probe = parsed.clone();
    probe.set_path("/");
    probe.set_query(None);
    probe.set_fragment(None);

    let busy = app.state::<SignIn>().0.clone();
    if busy.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).is_err() {
        return Err("A sign-in window is already open.".into());
    }
    let _guard = SignInGuard(busy);

    if let Some(old) = app.get_webview_window(LOGIN_WINDOW) {
        let _ = old.destroy();
    }
    let window = WebviewWindowBuilder::new(&app, LOGIN_WINDOW, WebviewUrl::External(parsed))
        .title("Sign in to claude.ai")
        .inner_size(540.0, 780.0)
        .center()
        .build()
        .map_err(|e| format!("Could not open the sign-in window: {e}"))?;

    let poll_app = app.clone();
    tauri::async_runtime::spawn_blocking(move || -> Result<Option<String>, String> {
        let deadline = Instant::now() + LOGIN_TIMEOUT;
        loop {
            if poll_app.get_webview_window(LOGIN_WINDOW).is_none() {
                return Ok(None);
            }
            if let Ok(cookies) = window.cookies_for_url(probe.clone()) {
                let key = cookies
                    .iter()
                    .find(|c| {
                        c.name() == "sessionKey"
                            && !c.value().trim().is_empty()
                            && c.domain().is_some_and(|d| domain_matches(d, &host))
                    })
                    .map(|c| c.value().to_string());
                if let Some(key) = key {
                    let _ = window.destroy();
                    return Ok(Some(key));
                }
            }
            if Instant::now() >= deadline {
                let _ = window.destroy();
                return Err("Sign-in timed out. Try again.".into());
            }
            std::thread::sleep(COOKIE_POLL);
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Closes the sign-in window if one is open. Used when the prompt is dismissed.
#[tauri::command]
fn cancel_sign_in(app: AppHandle) {
    if let Some(window) = app.get_webview_window(LOGIN_WINDOW) {
        let _ = window.destroy();
    }
}

fn cli_path() -> String {
    std::env::var("RAPTOR_CLI")
        .unwrap_or_else(|_| concat!(env!("CARGO_MANIFEST_DIR"), "/../../dist/cli.js").into())
}

fn run_cli_args(args: &[String]) -> Result<String, String> {
    let mut command = Command::new("node");
    command.arg(cli_path()).args(args);
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut command, 0x0800_0000);
    let output = command.output().map_err(|e| format!("Could not run node: {e}"))?;
    if !output.status.success() {
        let detail = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if detail.is_empty() {
            "Command failed.".into()
        } else {
            detail
        });
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

fn run_cli_flag(flag: &str) -> Result<String, String> {
    run_cli_args(&[flag.to_string()])
}

/// Returns the update check result JSON from the configured manifest.
#[tauri::command]
fn update_check() -> Result<String, String> {
    run_cli_args(&["update".into(), "--check".into(), "--json".into()])
}

/// Saves (or clears, with an empty string) the update manifest URL.
#[tauri::command]
fn update_set_source(url: String) -> Result<String, String> {
    run_cli_args(&["update".into(), "--set-source".into(), url, "--json".into()])
}

/// Downloads and installs the update for both the CLI and this desktop app.
#[tauri::command]
fn update_install() -> Result<String, String> {
    let exe = std::env::current_exe().map_err(|e| format!("Could not find app path: {e}"))?;
    let pid = std::process::id().to_string();
    run_cli_args(&[
        "update".into(),
        "--json".into(),
        "--desktop-exe".into(),
        exe.display().to_string(),
        "--desktop-pid".into(),
        pid,
        "--restart".into(),
    ])
}

/// Exits the app, relaunching the current executable unless a scheduled
/// desktop update helper will launch the new one after this process exits.
#[tauri::command]
fn restart_app(app: AppHandle, relaunch: bool) {
    if relaunch {
        if let Ok(exe) = std::env::current_exe() {
            let mut command = Command::new(exe);
            command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
            #[cfg(windows)]
            std::os::windows::process::CommandExt::creation_flags(&mut command, 0x0800_0000);
            let _ = command.spawn();
        }
    }
    app.exit(0);
}

/// Lists running background daemon sessions as JSON (never starts a daemon).
#[tauri::command]
fn daemon_sessions() -> Result<String, String> {
    run_cli_flag("--daemon-list").map_err(|e| {
        if e == "Command failed." {
            "Could not list background sessions.".into()
        } else {
            e
        }
    })
}

/// Stops all running background daemon sessions cleanly.
#[tauri::command]
fn stop_all_daemon_sessions(app: AppHandle, tray: State<TrayStatus>) -> Result<String, String> {
    let result = run_cli_flag("--daemon-stop-all");
    tray.notify_refresh();
    let _ = app.emit("daemon-changed", ());
    result
}

const STARTUP_REG_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
const STARTUP_VALUE_NAME: &str = "raptor";

#[tauri::command]
fn get_launch_at_startup() -> bool {
    #[cfg(windows)]
    {
        let mut command = Command::new("reg");
        command.args(["query", STARTUP_REG_KEY, "/v", STARTUP_VALUE_NAME]);
        command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        std::os::windows::process::CommandExt::creation_flags(&mut command, 0x0800_0000);
        return command.status().map(|s| s.success()).unwrap_or(false);
    }
    #[cfg(not(windows))]
    {
        false
    }
}

#[tauri::command]
fn set_launch_at_startup(enabled: bool) -> Result<bool, String> {
    #[cfg(windows)]
    {
        let mut command = Command::new("reg");
        if enabled {
            let exe = std::env::current_exe().map_err(|e| format!("Could not find app path: {e}"))?;
            let value = format!("\"{}\"", exe.display());
            command.args([
                "add",
                STARTUP_REG_KEY,
                "/v",
                STARTUP_VALUE_NAME,
                "/t",
                "REG_SZ",
                "/d",
                &value,
                "/f",
            ]);
        } else {
            command.args(["delete", STARTUP_REG_KEY, "/v", STARTUP_VALUE_NAME, "/f"]);
        }
        command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
        std::os::windows::process::CommandExt::creation_flags(&mut command, 0x0800_0000);
        let output = command.output().map_err(|e| format!("Could not update startup setting: {e}"))?;
        if enabled && !output.status.success() {
            let detail = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(if detail.is_empty() {
                "Could not enable launch at startup.".into()
            } else {
                detail
            });
        }
        return Ok(get_launch_at_startup());
    }
    #[cfg(not(windows))]
    {
        let _ = enabled;
        Err("Launch at startup is currently supported on Windows only.".into())
    }
}

#[tauri::command]
fn hide_window(app: AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
    }
}

fn fetch_tray_sessions() -> (bool, Vec<DaemonSessionSummary>) {
    let Ok(raw) = run_cli_flag("--daemon-list") else {
        return (false, Vec::new());
    };
    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return (false, Vec::new());
    };
    let daemon = parsed.get("daemon").and_then(|v| v.as_bool()).unwrap_or(false);
    let mut sessions = Vec::new();
    if let Some(arr) = parsed.get("sessions").and_then(|v| v.as_array()) {
        for item in arr {
            let status = item
                .get("status")
                .and_then(|v| v.as_str())
                .unwrap_or("idle")
                .to_string();
            if status == "ended" {
                continue;
            }
            let id = item
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if id.is_empty() {
                continue;
            }
            let title_raw = item
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let title = if title_raw.is_empty() {
                let cwd = item.get("cwd").and_then(|v| v.as_str()).unwrap_or("");
                cwd.rsplit(['/', '\\'])
                    .find(|s| !s.is_empty())
                    .unwrap_or("Untitled session")
                    .to_string()
            } else {
                title_raw.to_string()
            };
            let busy = item.get("busy").and_then(|v| v.as_bool()).unwrap_or(false);
            let pending = item
                .get("pending")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            sessions.push(DaemonSessionSummary {
                id,
                title,
                status,
                busy,
                pending,
            });
        }
    }
    (daemon, sessions)
}

fn format_tray_tooltip(daemon: bool, sessions: &[DaemonSessionSummary]) -> String {
    if sessions.is_empty() {
        return if daemon {
            "raptor — daemon running (0 sessions)".into()
        } else {
            "raptor — no background sessions".into()
        };
    }
    let busy_count = sessions.iter().filter(|s| s.busy).count();
    let waiting_count = sessions
        .iter()
        .filter(|s| matches!(s.pending.as_deref(), Some("question") | Some("pick")))
        .count();
    let noun = if sessions.len() == 1 {
        "session"
    } else {
        "sessions"
    };
    let mut details = Vec::new();
    if busy_count > 0 {
        details.push(format!("{busy_count} busy"));
    }
    if waiting_count > 0 {
        details.push(format!("{waiting_count} waiting"));
    }
    if details.is_empty() {
        format!("raptor — {} background {noun} (idle)", sessions.len())
    } else {
        format!(
            "raptor — {} background {noun} ({})",
            sessions.len(),
            details.join(", ")
        )
    }
}

fn build_tray_menu(
    app: &AppHandle,
    daemon: bool,
    sessions: &[DaemonSessionSummary],
) -> tauri::Result<Menu<tauri::Wry>> {
    let menu = Menu::new(app)?;
    let header_text = if sessions.is_empty() {
        if daemon {
            "Daemon running (0 sessions)".to_string()
        } else {
            "No daemon sessions running".to_string()
        }
    } else if sessions.len() == 1 {
        "1 daemon session running".to_string()
    } else {
        format!("{} daemon sessions running", sessions.len())
    };
    let header = MenuItem::with_id(app, "header", header_text, false, None::<&str>)?;
    menu.append(&header)?;

    if !sessions.is_empty() {
        menu.append(&PredefinedMenuItem::separator(app)?)?;
        for session in sessions.iter().take(MAX_TRAY_SESSIONS) {
            let needs_input = matches!(session.pending.as_deref(), Some("question") | Some("pick"));
            let tag = if needs_input {
                "! input"
            } else if session.busy {
                "● busy"
            } else {
                "○ idle"
            };
            let label = format!("[{tag}] {}", clip_label(&session.title, 40));
            let id = format!("session:{}", session.id);
            let item = MenuItem::with_id(app, id, label, true, None::<&str>)?;
            menu.append(&item)?;
        }
        if sessions.len() > MAX_TRAY_SESSIONS {
            let extra = sessions.len() - MAX_TRAY_SESSIONS;
            let more = MenuItem::with_id(
                app,
                "more",
                format!("…and {extra} more"),
                false,
                None::<&str>,
            )?;
            menu.append(&more)?;
        }
    }

    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&MenuItem::with_id(app, "show", "Show raptor", true, None::<&str>)?)?;
    menu.append(&MenuItem::with_id(
        app,
        "refresh",
        "Refresh status",
        true,
        None::<&str>,
    )?)?;
    menu.append(&MenuItem::with_id(
        app,
        "stop-all",
        "Stop all background sessions",
        !sessions.is_empty(),
        None::<&str>,
    )?)?;
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&MenuItem::with_id(app, "quit", "Quit raptor", true, None::<&str>)?)?;
    Ok(menu)
}

fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let menu = build_tray_menu(app, false, &[])?;
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .tooltip("raptor — checking background sessions…")
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| {
            let id = event.id().as_ref();
            if id == "show" || id.starts_with("session:") {
                show_main_window(app);
            } else if id == "refresh" {
                app.state::<TrayStatus>().notify_refresh();
            } else if id == "stop-all" {
                let handle = app.clone();
                std::thread::spawn(move || {
                    let _ = run_cli_flag("--daemon-stop-all");
                    handle.state::<TrayStatus>().notify_refresh();
                    let _ = handle.emit("daemon-changed", ());
                });
            } else if id == "quit" {
                app.exit(0);
            }
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    let _tray = builder.build(app)?;

    let poll_app = app.clone();
    std::thread::spawn(move || {
        let mut last_state: Option<(bool, Vec<DaemonSessionSummary>)> = None;
        loop {
            let current = fetch_tray_sessions();
            poll_app
                .state::<TrayStatus>()
                .has_sessions
                .store(!current.1.is_empty(), Ordering::Release);
            if last_state.as_ref() != Some(&current) {
                let (daemon, ref sessions) = current;
                if let Some(tray) = poll_app.tray_by_id(TRAY_ID) {
                    if let Ok(menu) = build_tray_menu(&poll_app, daemon, sessions) {
                        let _ = tray.set_menu(Some(menu));
                    }
                    let _ = tray.set_tooltip(Some(format_tray_tooltip(daemon, sessions)));
                }
                last_state = Some(current);
            }
            poll_app.state::<TrayStatus>().wait_timeout(TRAY_POLL);
        }
    });
    Ok(())
}

/// Starts a session in `cwd`. Each `session` id is its own child proxy, so
/// starting or switching sessions does not stop the others. The proxy attaches
/// to a background daemon session (by `daemonSession` id) or resumes/creates one.
/// Events carry `session` so the window can route lines to the right view.
#[tauri::command]
fn start(
    app: AppHandle,
    bridge: State<Bridge>,
    tray: State<TrayStatus>,
    cwd: String,
    session: u32,
    resume: Option<String>,
    daemon_session: Option<String>,
) -> Result<String, String> {
    let dir = if cwd.is_empty() { std::env::current_dir().map_err(|e| e.to_string())? } else { cwd.into() };
    let mut command = Command::new("node");
    command.arg(cli_path()).arg("--client");
    if let Some(id) = daemon_session.as_deref().filter(|id| !id.is_empty()) {
        command.arg("--daemon-session").arg(id);
    }
    if let Some(id) = resume.as_deref().filter(|id| !id.is_empty()) {
        command.arg("--resume").arg(id);
    }
    command.current_dir(&dir)
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut command, 0x0800_0000); // no console window
    let mut child = command.spawn().map_err(|e| format!("Could not start node: {e}"))?;
    let stdin = child.stdin.take().ok_or("no stdin")?;
    let stdout = child.stdout.take().ok_or("no stdout")?;
    let stderr = child.stderr.take().ok_or("no stderr")?;
    // Replacing an entry drops the old child's stdin, which ends that process.
    bridge.0.lock().map_err(|e| e.to_string())?.insert(session, stdin);
    tray.notify_refresh();
    let errors = app.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            let _ = errors.emit("bridge-error", (session, line));
        }
    });
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let _ = app.emit("bridge", (session, line));
        }
        let _ = child.wait();
        if let Ok(mut guard) = app.state::<Bridge>().0.lock() {
            guard.remove(&session);
        }
        app.state::<TrayStatus>().notify_refresh();
        let _ = app.emit("bridge", (session, r#"{"type":"exit"}"#));
    });
    Ok(dir.display().to_string())
}

#[tauri::command]
fn send(bridge: State<Bridge>, session: u32, line: String) -> Result<(), String> {
    let mut guard = bridge.0.lock().map_err(|e| e.to_string())?;
    let stdin = guard.get_mut(&session).ok_or("No session is running")?;
    writeln!(stdin, "{line}").map_err(|e| e.to_string())
}

/// Explicitly stop one background session: ask the worker to stop, then drop
/// the proxy's stdin so the proxy exits. (Closing the window without calling
/// this only drops stdin, which detaches and leaves the worker running.)
#[tauri::command]
fn stop(app: AppHandle, bridge: State<Bridge>, tray: State<TrayStatus>, session: u32) -> Result<(), String> {
    if let Some(mut stdin) = bridge.0.lock().map_err(|e| e.to_string())?.remove(&session) {
        let _ = writeln!(stdin, "{{\"type\":\"stop\"}}");
        let _ = stdin.flush();
    }
    tray.notify_refresh();
    let _ = app.emit("daemon-changed", ());
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(Bridge::default())
        .manage(SignIn::default())
        .manage(TrayStatus::default())
        .setup(|app| {
            setup_tray(app.handle())?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    // Keep the tray icon visible while background daemon sessions are running.
                    if window.app_handle().state::<TrayStatus>().has_sessions.load(Ordering::Acquire) {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            start,
            send,
            stop,
            daemon_sessions,
            stop_all_daemon_sessions,
            get_launch_at_startup,
            set_launch_at_startup,
            hide_window,
            sign_in,
            cancel_sign_in,
            update_check,
            update_set_source,
            update_install,
            restart_app
        ])
        .run(tauri::generate_context!())
        .expect("failed to run raptor desktop");
}
