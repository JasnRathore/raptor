#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
//! Runs one lightweight `freecode --client` proxy per open desktop session and
//! relays its JSON lines to and from the window. The proxies attach to background
//! daemon sessions, so closing the window detaches while work keeps running.
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};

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

const LOGIN_WINDOW: &str = "signin";
const LOGIN_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const COOKIE_POLL: Duration = Duration::from_millis(300);

fn domain_matches(cookie_domain: &str, host: &str) -> bool {
    let cookie_domain = cookie_domain.trim_start_matches('.').to_ascii_lowercase();
    let host = host.to_ascii_lowercase();
    !cookie_domain.is_empty()
        && (host == cookie_domain || host.ends_with(&format!(".{cookie_domain}")))
}

/// Opens an ephemeral webview at `url` and resolves with the claude.ai
/// `sessionKey` cookie once the person finishes signing in. Closing the window
/// (or calling `cancel_sign_in`) resolves with `None`. The command is async and
/// polls on a worker thread because reading cookies deadlocks if done on the
/// main thread on Windows.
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
        .incognito(true)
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
    std::env::var("FREECODE_CLI")
        .unwrap_or_else(|_| concat!(env!("CARGO_MANIFEST_DIR"), "/../../dist/cli.js").into())
}

/// Lists running background daemon sessions as JSON (never starts a daemon).
#[tauri::command]
fn daemon_sessions() -> Result<String, String> {
    let mut command = Command::new("node");
    command.arg(cli_path()).arg("--daemon-list");
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut command, 0x0800_0000);
    let output = command.output().map_err(|e| format!("Could not run node: {e}"))?;
    if !output.status.success() {
        let detail = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if detail.is_empty() { "Could not list background sessions.".into() } else { detail });
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

/// Starts a session in `cwd`. Each `session` id is its own child proxy, so
/// starting or switching sessions does not stop the others. The proxy attaches
/// to a background daemon session (by `daemonSession` id) or resumes/creates one.
/// Events carry `session` so the window can route lines to the right view.
#[tauri::command]
fn start(
    app: AppHandle,
    bridge: State<Bridge>,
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
fn stop(bridge: State<Bridge>, session: u32) -> Result<(), String> {
    if let Some(mut stdin) = bridge.0.lock().map_err(|e| e.to_string())?.remove(&session) {
        let _ = writeln!(stdin, "{{\"type\":\"stop\"}}");
        let _ = stdin.flush();
    }
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(Bridge::default())
        .manage(SignIn::default())
        .invoke_handler(tauri::generate_handler![start, send, stop, daemon_sessions, sign_in, cancel_sign_in])
        .run(tauri::generate_context!())
        .expect("failed to run freecode desktop");
}
