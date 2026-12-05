//! Owned workspace chooser. Only the local shell command or the loopback webchat
//! WebMessageReceived bridge may invoke this dialog.
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Manager};

static PICKING: AtomicBool = AtomicBool::new(false);
struct Picking;
impl Drop for Picking { fn drop(&mut self) { PICKING.store(false, Ordering::Release); } }

fn is_valid_request_id(id: &str) -> bool {
    id.len() == 36 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'-'))
}

fn is_allowed_webchat_source(source: &str) -> bool {
    source == "http://127.0.0.1:3080" || source.starts_with("http://127.0.0.1:3080/")
}

async fn pick_for_hwnd(owner: isize) -> Result<Option<String>, String> {
    if PICKING.swap(true, Ordering::AcqRel) { return Err("A directory chooser is already open".into()); }
    let guard = Picking;
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = guard;
        #[cfg(windows)]
        unsafe { choose(owner).map_err(|e| format!("Directory chooser failed ({})", e.code())) }
        #[cfg(not(windows))]
        {
            let _ = owner;
            Err("Directory chooser is Windows-only".to_string())
        }
    }).await.map_err(|_| "Directory chooser worker failed".to_string())?
}

#[tauri::command]
pub async fn pick_workspace_directory(webview: tauri::Webview) -> Result<Option<String>, String> {
    if webview.label() != "main" { return Err("Unsupported webview".into()); }
    let owner = webview.window().hwnd().map_err(|_| "Window is unavailable")?.0 as isize;
    pick_for_hwnd(owner).await
}

/// Wire the WebView2 WebMessageReceived listener on the child `webchat` webview
/// so `directory-picker.js` can request the native folder picker without giving
/// the remote origin any Tauri IPC capabilities.
pub(crate) fn attach_webchat_bridge(app: AppHandle, webchat: &tauri::Webview) {
    #[cfg(windows)]
    {
        let bridge_app = app.clone();
        let _ = webchat.with_webview(move |webview| unsafe {
            use std::mem::MaybeUninit;
            use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2WebMessageReceivedEventArgs;
            use webview2_com::WebMessageReceivedEventHandler;
            use windows::core::{HSTRING, PWSTR};
            use windows::Win32::System::Com::CoTaskMemFree;

            let Ok(core) = webview.controller().CoreWebView2() else { return };
            let mut token = 0i64;
            let handler = WebMessageReceivedEventHandler::create(Box::new(move |_sender, args: Option<ICoreWebView2WebMessageReceivedEventArgs>| {
                let Some(args) = args else { return Ok(()) };
                let mut source_pw = MaybeUninit::<PWSTR>::zeroed();
                if args.Source(source_pw.as_mut_ptr()).is_err() {
                    return Ok(());
                }
                let source_ptr = source_pw.assume_init();
                let source = source_ptr.to_string().unwrap_or_default();
                CoTaskMemFree(Some(source_ptr.0.cast()));
                if !is_allowed_webchat_source(&source) {
                    return Ok(());
                }

                let mut msg_pw = MaybeUninit::<PWSTR>::zeroed();
                if args.WebMessageAsJson(msg_pw.as_mut_ptr()).is_err() {
                    return Ok(());
                }
                let msg_ptr = msg_pw.assume_init();
                let raw = msg_ptr.to_string().unwrap_or_default();
                CoTaskMemFree(Some(msg_ptr.0.cast()));

                let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) else { return Ok(()) };
                if value.get("type").and_then(|v| v.as_str()) != Some("dsh-directory-pick") {
                    return Ok(());
                }
                let Some(id) = value.get("id").and_then(|v| v.as_str()).map(str::to_string) else { return Ok(()) };
                if !is_valid_request_id(&id) {
                    return Ok(());
                }

                let task_app = bridge_app.clone();
                tauri::async_runtime::spawn(async move {
                    let payload = match task_app
                        .get_window("main")
                        .and_then(|w| w.hwnd().ok())
                        .map(|h| h.0 as isize)
                    {
                        Some(owner) => match pick_for_hwnd(owner).await {
                            Ok(path) => serde_json::json!({ "type": "dsh-directory-result", "id": id, "path": path }),
                            Err(err) => serde_json::json!({ "type": "dsh-directory-result", "id": id, "error": err }),
                        },
                        None => serde_json::json!({ "type": "dsh-directory-result", "id": id, "error": "Window is unavailable" }),
                    };
                    if let Some(chat) = task_app.get_webview("webchat") {
                        let json = payload.to_string();
                        let _ = chat.with_webview(move |wv| {
                            if let Ok(c) = wv.controller().CoreWebView2() {
                                let _ = c.PostWebMessageAsJson(&HSTRING::from(json.as_str()));
                            }
                        });
                    }
                });
                Ok(())
            }));
            let _ = core.add_WebMessageReceived(&handler, &mut token);
        });
    }
    #[cfg(not(windows))]
    {
        let _ = (app, webchat);
    }
}

#[cfg(windows)]
unsafe fn choose(owner: isize) -> windows::core::Result<Option<String>> {
    use windows::Win32::{Foundation::HWND, System::Com::{CoInitializeEx, CoUninitialize, CoCreateInstance, CoTaskMemFree, COINIT_APARTMENTTHREADED, CLSCTX_INPROC_SERVER}, UI::Shell::{IFileOpenDialog, FileOpenDialog, FOS_PICKFOLDERS, FOS_FORCEFILESYSTEM, FOS_PATHMUSTEXIST, FOS_NOCHANGEDIR, SIGDN_FILESYSPATH}};
    CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
    struct Apartment;
    impl Drop for Apartment { fn drop(&mut self) { unsafe { CoUninitialize(); } } }
    let _apartment = Apartment;
    let dialog: IFileOpenDialog = CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)?;
    dialog.SetOptions(dialog.GetOptions()? | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_NOCHANGEDIR)?;
    match dialog.Show(Some(HWND(owner as *mut _))) {
        Err(e) if e.code().0 as u32 == 0x800704c7 => return Ok(None),
        result => result?,
    }
    let path = dialog.GetResult()?.GetDisplayName(SIGDN_FILESYSPATH)?;
    let result = path.to_string();
    CoTaskMemFree(Some(path.0.cast()));
    Ok(Some(result?))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn validates_request_ids_and_sources() {
        assert!(is_valid_request_id("550e8400-e29b-41d4-a716-446655440000"));
        assert!(!is_valid_request_id(""));
        assert!(!is_valid_request_id("550E8400-E29B-41D4-A716-446655440000"));
        assert!(!is_valid_request_id("550e8400-e29b-41d4-a716-44665544000"));
        assert!(is_allowed_webchat_source("http://127.0.0.1:3080"));
        assert!(is_allowed_webchat_source("http://127.0.0.1:3080/chat/abc"));
        assert!(!is_allowed_webchat_source("http://127.0.0.1:3080.evil.test/"));
        assert!(!is_allowed_webchat_source("http://localhost:3080/"));
    }
}
