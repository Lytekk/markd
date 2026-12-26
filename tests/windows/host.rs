// Only compiled by run.ps1 in a disposable copy. Do not call run(): the
// user's single-instance window, persisted scopes and updater must stay out.

use std::sync::atomic::{AtomicUsize, Ordering};
struct Fixtures(PathBuf);
static PICK: AtomicUsize = AtomicUsize::new(0);
static PENDING: AtomicUsize = AtomicUsize::new(0);

impl Fixtures {
    fn file(&self, id: usize) -> PathBuf {
        assert!(id < 100);
        match id {
            40 | 45 => self.0.parent().unwrap().join(format!("case{id}.md")),
            41 | 42 => self
                .0
                .join("old-folder")
                .join("sub")
                .join(format!("case{id}.md")),
            43 | 44 => self
                .0
                .join("moved-folder")
                .join("sub")
                .join(format!("case{}.md", id - 2)),
            _ => self.0.join(format!("case{id}.md")),
        }
    }
}

#[tauri::command]
fn open(app: tauri::AppHandle, root: State<'_, Fixtures>) -> String {
    app.fs_scope().allow_directory(&root.0, true).unwrap();
    root.0.to_str().unwrap().to_owned()
}

// Exercise normal save_target, scope checks and write_file with a scripted
// picker answer. Never invoke an OS dialog in an unattended GUI test.
#[tauri::command]
fn save(app: tauri::AppHandle, root: State<'_, Fixtures>) -> String {
    let file = root.file(PICK.load(Ordering::SeqCst));
    app.fs_scope().allow_file(&file).unwrap();
    file.to_str().unwrap().to_owned()
}

#[tauri::command]
fn fixture(
    app: tauri::AppHandle,
    root: State<'_, Fixtures>,
    id: usize,
    action: String,
    text: String,
) -> String {
    let file = root.file(id);
    let path = file.to_str().unwrap().to_owned();
    match action.as_str() {
        "read" => return std::fs::read_to_string(file).unwrap(),
        // The test window never receives physical focus. WSL shares may
        // lack change events, so exercise the app's focus recheck separately.
        "refocus" => app
            .emit_to(tauri::EventTarget::window("main"), "tauri://focus", ())
            .unwrap(),
        "choose" => PICK.store(id, Ordering::SeqCst),
        "children" => {
            // Also called after the move to put identical bytes back at the
            // old names. A stale save would pass a byte-only guard.
            std::fs::create_dir(root.0.join("old-folder")).unwrap();
            std::fs::create_dir(root.0.join("old-folder/sub")).unwrap();
            std::fs::write(root.file(41), "original A").unwrap();
            std::fs::write(root.file(42), "original B").unwrap();
        }
        "reopen-wsl-alias" => {
            // The two standard WSL server names present the same distro.
            // Open via one spelling and rename its parent via the other.
            let (from, to) = if path.starts_with(r"\\wsl$\") {
                (r"\\wsl$\", r"\\wsl.localhost\")
            } else {
                (r"\\wsl.localhost\", r"\\wsl$\")
            };
            assert!(path.starts_with(from));
            let alias = PathBuf::from(path.replacen(from, to, 1));
            let granted = grant_file_access(&app, &alias).unwrap();
            let display = file_ops::display_path(&granted);
            app.emit("open-file-in-tab", display.to_str().unwrap())
                .unwrap();
        }
        "open" | "reopen" | "outside" => {
            if action != "reopen" {
                std::fs::write(&file, text).unwrap();
            }
            if action != "outside" {
                grant_file_access(&app, &file).unwrap();
                app.emit("open-file-in-tab", path.clone()).unwrap();
            }
        }
        "waiting" => return PENDING.load(Ordering::SeqCst).to_string(),
        "release" => PENDING.store(0, Ordering::SeqCst),
        "pass" | "fail" => {
            println!("MARKD {} {text}", action.to_uppercase());
            app.exit(if action == "pass" { 0 } else { 1 });
        }
        _ => panic!("unknown fixture action"),
    }
    path
}

include!("native/lib.rs");

// Hold only a selected IPC request before dispatch. All writes, including
// the released request, go through the application's generated command.
fn commands() -> impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool {
    tauri::generate_handler![
        get_opened_file,
        take_pending_opens,
        read_file,
        read_dir,
        rename_path,
        save_target,
        write_file,
        path_exists,
        watch_file,
        unwatch_file,
        fixture
    ]
}

fn dispatch(request: tauri::ipc::Invoke<tauri::Wry>) -> bool {
    if request.message.command() == "write_file"
        && matches!(request.message.payload(), tauri::ipc::InvokeBody::Json(value)
            if value["content"] == "held edit")
    {
        PENDING.store(1, Ordering::SeqCst);
        tauri::async_runtime::spawn_blocking(move || {
            for _ in 0..1000 {
                if PENDING.load(Ordering::SeqCst) == 0 {
                    commands()(request);
                    return;
                }
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            panic!("test did not release pending write");
        });
        true
    } else {
        commands()(request)
    }
}

fn main() {
    let launch = PathBuf::from(std::env::args_os().nth(1).unwrap());
    let root = Fixtures(launch.parent().unwrap().to_owned());
    assert!(root.0.is_absolute() && root.0.ends_with("fixtures"));
    assert_eq!(launch, root.file(0));
    // create_dir is deliberately exclusive. Never reuse a fixture tree.
    std::fs::create_dir(&root.0).unwrap();
    std::fs::write(
        root.file(0),
        "[link](https://example.com \"hover\")\n\ntail",
    )
    .unwrap();
    let profile = std::env::current_dir().unwrap().join("profile");
    tauri::Builder::default()
        .manage(PendingOpens::default())
        .manage(FileWatchState::default())
        .manage(root)
        .plugin(tauri_plugin_fs::init())
        .plugin(
            tauri::plugin::Builder::<tauri::Wry>::new("dialog")
                .invoke_handler(tauri::generate_handler![save, open])
                .build(),
        )
        .invoke_handler(dispatch)
        .setup(move |app| {
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(150));
                eprintln!("MARKD FAIL timeout");
                handle.exit(2);
            });
            let window = tauri::WebviewWindowBuilder::new(
                app,
                "main",
                tauri::WebviewUrl::App("index.html".into()),
            )
            .visible(false)
            .focused(false)
            .focusable(false)
            .skip_taskbar(true)
            .devtools(false)
            .data_directory(profile)
            .inner_size(1280.0, 800.0)
            .initialization_script(include_str!("integrity.js"))
            .build()?;
            assert!(!window.is_visible()? && !window.is_focused()?);
            Ok(())
        })
        .run(tauri::generate_context!())
        .unwrap();
}
