#[cfg(windows)]
mod platform {
    use tauri_winrt_notification::{Duration, Sound, Toast};
    use winreg::RegKey;
    use winreg::enums::HKEY_CURRENT_USER;

    const APP_USER_MODEL_ID: &str = "Achmad128.WhatsAppHL";
    const APP_DISPLAY_NAME: &str = "WhatsApp HL";

    fn resolve_notification_icon_path() -> Option<String> {
        let exe_dir = std::env::current_exe().ok()?.parent()?.to_path_buf();
        for candidate in ["whatsapp-icon.png", "icon.ico"] {
            let path = exe_dir.join(candidate);
            if path.is_file() {
                return Some(path.to_string_lossy().into_owned());
            }
        }
        None
    }

    pub fn register_windows_app_id() {
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let path = format!("Software\\Classes\\AppUserModelId\\{APP_USER_MODEL_ID}");
        if let Ok((key, _)) = hkcu.create_subkey(&path) {
            let _ = key.set_value("DisplayName", &APP_DISPLAY_NAME);
            if let Some(icon_path) = resolve_notification_icon_path() {
                let _ = key.set_value("IconUri", &icon_path);
            }
        }
    }

    pub fn show_message_toast(title: &str, body: &str) {
        let title = title.to_string();
        let body = body.to_string();
        std::thread::spawn(move || {
            let primary = Toast::new(APP_USER_MODEL_ID)
                .title(&title)
                .text1(&body)
                .sound(Some(Sound::IM))
                .duration(Duration::Short)
                .show();

            if let Err(err) = primary {
                tracing::debug!("Primary WinRT toast failed ({err}), falling back");
                let _ = Toast::new(Toast::POWERSHELL_APP_ID)
                    .title(&title)
                    .text1(&body)
                    .sound(Some(Sound::IM))
                    .duration(Duration::Short)
                    .show();
            }
        });
    }
}

#[cfg(not(windows))]
mod platform {
    pub fn register_windows_app_id() {}
    pub fn show_message_toast(_title: &str, _body: &str) {}
}

pub use platform::{register_windows_app_id, show_message_toast};
