#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
//! Runs one `freecode --bridge` child per open desktop session and relays its
//! JSON lines to and from the window. Several sessions can run in parallel.
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{ChildStdin, Command, Stdio};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, State};

#[derive(Default)]
struct Bridge(Mutex<HashMap<u32, ChildStdin>>);

/// Starts a session in `cwd`. Each `session` id is its own child process, so
/// starting or switching sessions does not stop the others.
/// Events carry `session` so the window can route lines to the right view.
#[tauri::command]
fn start(app: AppHandle, bridge: State<Bridge>, cwd: String, session: u32, resume: Option<String>) -> Result<String, String> {
    let dir = if cwd.is_empty() { std::env::current_dir().map_err(|e| e.to_string())? } else { cwd.into() };
    let cli = std::env::var("FREECODE_CLI")
        .unwrap_or_else(|_| concat!(env!("CARGO_MANIFEST_DIR"), "/../../dist/cli.js").into());
    let mut command = Command::new("node");
    command.arg(cli).arg("--bridge");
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

/// Stop one session's child process (dropping its stdin closes the bridge).
#[tauri::command]
fn stop(bridge: State<Bridge>, session: u32) -> Result<(), String> {
    bridge.0.lock().map_err(|e| e.to_string())?.remove(&session);
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(Bridge::default())
        .invoke_handler(tauri::generate_handler![start, send, stop])
        .run(tauri::generate_context!())
        .expect("failed to run freecode desktop");
}
