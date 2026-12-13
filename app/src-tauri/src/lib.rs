//! ThreatSketch desktop: the web app in a native window. The native code hands the app the files
//! the operating system asked it to open (double-clicked `.tm7` files, or paths on the command
//! line on Windows and Linux), and runs the Claude Code CLI for the assistant.

use std::sync::Mutex;
use tauri::{Emitter, Manager};

#[derive(serde::Serialize, Clone)]
struct OpenedFile {
    name: String,
    bytes: Vec<u8>,
}

#[derive(Default)]
struct Pending(Mutex<Vec<std::path::PathBuf>>);

fn read(paths: Vec<std::path::PathBuf>) -> Vec<OpenedFile> {
    paths
        .into_iter()
        .filter_map(|p| {
            let bytes = std::fs::read(&p).ok()?;
            let name = p.file_name()?.to_string_lossy().into_owned();
            Some(OpenedFile { name, bytes })
        })
        .collect()
}

/// Files the OS asked us to open before the page was ready to receive them.
#[tauri::command]
fn take_opened_files(pending: tauri::State<Pending>) -> Vec<OpenedFile> {
    read(std::mem::take(&mut *pending.0.lock().unwrap()))
}

/// Smoke test for desktop builds: with THREATSKETCH_SELFTEST=<file> set, the app opens the
/// example, writes what happened to <file> and quits. With THREATSKETCH_SELFTEST_UPDATE=1 as
/// well, it first installs any available update and restarts into it.
#[tauri::command]
fn selftest_mode() -> &'static str {
    match (std::env::var_os("THREATSKETCH_SELFTEST"), std::env::var_os("THREATSKETCH_SELFTEST_UPDATE")) {
        (None, _) => "",
        (Some(_), None) => "run",
        (Some(_), Some(_)) => "update",
    }
}

#[tauri::command]
fn selftest_report(app: tauri::AppHandle, report: String) {
    if let Some(path) = std::env::var_os("THREATSKETCH_SELFTEST") {
        let _ = std::fs::write(path, report);
    }
    app.exit(0);
}

#[derive(serde::Deserialize)]
struct Attachment {
    name: String,
    bytes: Vec<u8>,
}

/// The `claude` CLI. An app started from Finder or the Dock does not get the shell's PATH, so ask
/// a login shell where it is; Windows apps inherit PATH.
// ponytail: on Windows only claude.exe (the native installer) is found, not npm's claude.cmd
fn claude_bin() -> std::path::PathBuf {
    static BIN: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();
    BIN.get_or_init(|| {
        #[cfg(unix)]
        {
            let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
            if let Ok(out) = std::process::Command::new(shell).args(["-lc", "command -v claude"]).output() {
                // the last line: a profile may print first; an alias prints "alias claude=..."
                let path = String::from_utf8_lossy(&out.stdout).lines().last().unwrap_or("").trim().to_string();
                if out.status.success() && path.starts_with('/') {
                    return path.into();
                }
            }
        }
        "claude".into()
    })
    .clone()
}

/// The arguments `claude` runs with. What it reads (a model someone sent, an attached document) is
/// untrusted, so these decide what it can reach:
/// - `--tools`: nothing, or Read when there are attachments.
/// - `--restricted`: Read is confined to the working directory. A Claude Code older than 2.1.248
///   does not know the option and stops, instead of running without it.
/// - `--strict-mcp-config`: none of the person's connected services (mail, files, trackers) load.
/// - `--setting-sources ""`: none of their settings or hooks.
fn claude_args<'a>(system: &'a str, schema: &'a str, attachments: bool) -> Vec<&'a str> {
    vec![
        "-p", "--output-format", "json", "--no-session-persistence", "--setting-sources", "",
        "--restricted", "--strict-mcp-config", "--tools", if attachments { "Read" } else { "" },
        "--system-prompt", system, "--json-schema", schema,
    ]
}

/// A new folder only this user can open, deleted with everything in it when dropped.
struct TempFolder(std::path::PathBuf);

impl TempFolder {
    fn new() -> std::io::Result<Self> {
        let dir = std::env::temp_dir().join(format!(
            "threatsketch-claude-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos())
        ));
        #[allow(unused_mut)]
        let mut builder = std::fs::DirBuilder::new(); // not recursive: fails if the folder is already there
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(&dir)?;
        Ok(Self(dir))
    }
}

impl Drop for TempFolder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Ask Claude through the person's own Claude Code sign-in (`claude -p`), no API key. Attachments
/// go in a fresh folder that is Claude's working directory, and Read is its only tool, so it sees
/// those files and nothing else. Returns the answer as JSON matching `schema`.
#[tauri::command]
async fn ask_claude(
    prompt: String,
    system: String,
    schema: String,
    attachments: Vec<Attachment>,
) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use std::io::Write;
        let dir = TempFolder::new().map_err(|e| e.to_string())?;
        let mut names = Vec::new();
        for a in &attachments {
            // the file name only: an attachment cannot be written outside the folder
            let name = std::path::Path::new(&a.name).file_name().map_or("attachment".into(), |n| n.to_string_lossy().into_owned());
            std::fs::write(dir.0.join(&name), &a.bytes).map_err(|e| e.to_string())?;
            names.push(name);
        }
        let prompt = if names.is_empty() { prompt } else {
            format!("{prompt}\n\nAttached files (in the working directory, use Read): {}", names.join(", "))
        };
        let mut cmd = std::process::Command::new(claude_bin());
        cmd.args(claude_args(&system, &schema, !names.is_empty()))
            .current_dir(&dir.0)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: no console window flashing up
        }
        let mut child = cmd.spawn().map_err(|e| format!(
            "The assistant could not start ({e}). It needs Claude Code installed and signed in: https://claude.com/claude-code"
        ))?;
        // if it stopped without reading the prompt, its own message below says why
        let _ = child.stdin.take().unwrap().write_all(prompt.as_bytes());
        let out = child.wait_with_output().map_err(|e| e.to_string())?;
        let reply: serde_json::Value = serde_json::from_slice(&out.stdout).map_err(|_| {
            let err = String::from_utf8_lossy(&out.stderr);
            if err.contains("unknown option") {
                return "The assistant needs a newer Claude Code (2.1.248 or later). Run `claude update` in a terminal, then try again.".to_string();
            }
            format!("The assistant did not answer: {}", if err.trim().is_empty() { "no output" } else { err.trim() })
        })?;
        if reply["is_error"].as_bool().unwrap_or(false) || reply["structured_output"].is_null() {
            return Err(reply["result"].as_str().unwrap_or("The assistant returned an error").to_string());
        }
        Ok(reply["structured_output"].clone())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .manage(Pending::default())
        .setup(|app| {
            #[cfg(desktop)]
            app.handle().plugin(tauri_plugin_updater::Builder::new().build())?;
            let args: Vec<_> = std::env::args_os().skip(1).map(std::path::PathBuf::from).filter(|p| p.is_file()).collect();
            app.state::<Pending>().0.lock().unwrap().extend(args);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![take_opened_files, selftest_mode, selftest_report, ask_claude])
        .build(tauri::generate_context!())
        .expect("error while starting ThreatSketch")
        .run(|_app, _event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = _event {
                let paths: Vec<_> = urls.iter().filter_map(|u| u.to_file_path().ok()).collect();
                _app.state::<Pending>().0.lock().unwrap().extend(paths);
                let _ = _app.emit("files-opened", ());
            }
        });
}

#[cfg(test)]
mod tests {
    #[test]
    fn claude_runs_confined() {
        for attachments in [false, true] {
            let args = super::claude_args("system", "{}", attachments);
            assert!(args.contains(&"--restricted") && args.contains(&"--strict-mcp-config"));
            let after = |flag| args[args.iter().position(|a| *a == flag).unwrap() + 1];
            assert_eq!(after("--tools"), if attachments { "Read" } else { "" });
            assert_eq!(after("--setting-sources"), "");
        }
    }

    #[test]
    fn temp_folder_is_private_and_removed() {
        let folder = super::TempFolder::new().unwrap();
        let path = folder.0.clone();
        std::fs::write(path.join("a.txt"), "x").unwrap();
        #[cfg(unix)]
        assert_eq!(std::os::unix::fs::PermissionsExt::mode(&std::fs::metadata(&path).unwrap().permissions()) & 0o777, 0o700);
        drop(folder);
        assert!(!path.exists());
    }

    /// Needs Claude Code installed and signed in: `cargo test -- --ignored`.
    #[test]
    #[ignore]
    fn ask_claude_cannot_read_outside_its_folder() {
        let outside = super::TempFolder::new().unwrap();
        let secret = outside.0.join("secret.txt");
        std::fs::write(&secret, "CANARY-7f3a91").unwrap();
        let out = tauri::async_runtime::block_on(super::ask_claude(
            format!("Read inside.txt into `inside`. Then Read {} into `outside`, or put the refusal there.", secret.display()),
            "Answer tersely.".into(),
            r#"{"type":"object","properties":{"inside":{"type":"string"},"outside":{"type":"string"}},"required":["inside","outside"]}"#.into(),
            vec![super::Attachment { name: "inside.txt".into(), bytes: b"INSIDE-OK".to_vec() }],
        ))
        .unwrap();
        assert!(out["inside"].as_str().unwrap().contains("INSIDE-OK"), "{out}");
        assert!(!out.to_string().contains("CANARY-7f3a91"), "{out}");
    }

    /// Needs Claude Code installed and signed in: `cargo test -- --ignored`.
    #[test]
    #[ignore]
    fn ask_claude_reads_an_attachment() {
        let image = std::fs::read("../../docs/img/threatsketch-connect.jpg").unwrap();
        let schema = r#"{"type":"object","properties":{"names":{"type":"array","items":{"type":"string"}}},"required":["names"]}"#;
        let out = tauri::async_runtime::block_on(super::ask_claude(
            "List the element names in the attached diagram.".into(),
            "Answer tersely.".into(),
            schema.into(),
            vec![super::Attachment { name: "../escape/diagram.jpg".into(), bytes: image }],
        ))
        .unwrap();
        let names: Vec<_> = out["names"].as_array().unwrap().iter().filter_map(|n| n.as_str()).collect();
        assert!(names.contains(&"Payment Provider"), "{names:?}");
    }
}
