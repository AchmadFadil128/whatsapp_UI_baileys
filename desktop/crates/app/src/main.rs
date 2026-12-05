#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod media;
mod notify;
mod runtime;
mod shell;
mod views;

use gpui_kit::component::{Theme, ThemeMode};
use gpui_kit::*;
use tracing_subscriber::EnvFilter;
use whatsapp_api::AppConfig;

use crate::shell::AppShell;

actions!(whatsapp_desktop, [Quit, TogglePrivacyBlur]);

fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    notify::register_windows_app_id();
    let initial_config = AppConfig::load_or_default();

    gpui_kit::application()
        .with_assets(gpui_kit::assets::Assets)
        .run(move |cx| {
            gpui_kit::init(cx);

            let mode = if initial_config.dark_mode {
                ThemeMode::Dark
            } else {
                ThemeMode::Light
            };
            Theme::change(mode, None, cx);

            cx.bind_keys([KeyBinding::new("alt-/", TogglePrivacyBlur, None)]);
            cx.on_action(|_: &Quit, cx| cx.quit());

            let bounds = Bounds::centered(None, size(px(1200.), px(780.)), cx);
            let options = WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                window_min_size: Some(size(px(860.), px(580.))),
                titlebar: Some(TitlebarOptions {
                    title: Some("WhatsApp HL".into()),
                    ..Default::default()
                }),
                ..Default::default()
            };

            gpui_kit::open_window(options, cx, |window, cx| {
                cx.new(|cx| AppShell::new(initial_config, window, cx))
            })
            .expect("failed to open main window");
        });
}
