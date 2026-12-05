use gpui_kit::component::alert::Alert;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::Input;
use gpui_kit::component::tag::Tag;
use gpui_kit::component::{ActiveTheme as _, Disableable as _, StyledExt as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use qrcode::{Color, QrCode};

use crate::shell::AppShell;

fn render_qr_matrix(qr_payload: &str, cx: &App) -> AnyElement {
    let Ok(code) = QrCode::new(qr_payload.as_bytes()) else {
        return div()
            .text_sm()
            .text_color(cx.theme().danger)
            .child("Unable to render QR payload")
            .into_any_element();
    };

    let width = code.width();
    let colors = code.to_colors();
    let module_px = if width > 45 { px(3.5) } else { px(4.5) };
    let dark = gpui_kit::black();
    let light = gpui_kit::white();

    let mut rows = Vec::with_capacity(width);
    for y in 0..width {
        let mut cells = Vec::with_capacity(width);
        for x in 0..width {
            let is_dark = colors[y * width + x] == Color::Dark;
            cells.push(
                div()
                    .w(module_px)
                    .h(module_px)
                    .bg(if is_dark { dark } else { light }),
            );
        }
        rows.push(div().flex().flex_row().children(cells));
    }

    div()
        .p_3()
        .rounded(cx.theme().radius)
        .bg(light)
        .border_1()
        .border_color(cx.theme().border)
        .flex()
        .flex_col()
        .children(rows)
        .into_any_element()
}

pub fn render_connect(
    shell: &AppShell,
    _window: &mut Window,
    cx: &mut Context<AppShell>,
) -> AnyElement {
    div()
        .size_full()
        .flex()
        .items_center()
        .justify_center()
        .p_6()
        .child(
            div()
                .w(px(520.))
                .p_6()
                .rounded(cx.theme().radius_lg)
                .border_1()
                .border_color(cx.theme().border)
                .bg(cx.theme().group_box)
                .flex()
                .flex_col()
                .gap_4()
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .child(
                            div()
                                .text_xl()
                                .font_semibold()
                                .child("Link WhatsApp Session"),
                        )
                        .child(Tag::info().child(shell.wa_state.label())),
                )
                .child(
                    div()
                        .text_sm()
                        .text_color(cx.theme().muted_foreground)
                        .child("WhatsApp stays connected on your private server. Scan the QR code or request a pairing code."),
                )
                .when_some(shell.connect_error.clone(), |this, err| {
                    this.child(Alert::error("connect-error", err))
                })
                .when_some(shell.qr_code.as_deref(), |this, qr| {
                    this.child(
                        div()
                            .flex()
                            .flex_col()
                            .items_center()
                            .gap_2()
                            .py_2()
                            .child(render_qr_matrix(qr, cx))
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(cx.theme().muted_foreground)
                                    .child("Open WhatsApp → Linked Devices → Link a Device"),
                            ),
                    )
                })
                .when_some(shell.pairing_code.clone(), |this, code| {
                    this.child(
                        div()
                            .p_4()
                            .rounded(cx.theme().radius)
                            .bg(cx.theme().secondary)
                            .border_1()
                            .border_color(cx.theme().border)
                            .flex()
                            .flex_col()
                            .items_center()
                            .gap_1()
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(cx.theme().muted_foreground)
                                    .child("Pairing Code"),
                            )
                            .child(div().text_2xl().font_bold().child(code)),
                    )
                })
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap_2()
                        .child(div().flex_1().child(Input::new(&shell.phone_input)))
                        .child(
                            Button::new("request-pair")
                                .outline()
                                .label("Get Pairing Code")
                                .disabled(shell.connect_loading)
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.request_pairing_code(window, cx);
                                })),
                        ),
                )
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .pt_2()
                        .child(
                            Button::new("connect-signout")
                                .ghost()
                                .label("Sign Out")
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.sign_out(window, cx);
                                })),
                        )
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap_2()
                                .child(
                                    Button::new("connect-refresh")
                                        .outline()
                                        .label("Refresh")
                                        .on_click(cx.listener(|this, _, window, cx| {
                                            this.refresh_status_and_chats(window, cx);
                                        })),
                                )
                                .child(
                                    Button::new("connect-start")
                                        .primary()
                                        .label("Connect WhatsApp")
                                        .loading(shell.connect_loading)
                                        .disabled(shell.connect_loading)
                                        .on_click(cx.listener(|this, _, window, cx| {
                                            this.connect_whatsapp(window, cx);
                                        })),
                                ),
                        ),
                ),
        )
        .into_any_element()
}
