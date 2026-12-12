use gpui_kit::component::alert::Alert;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::form::{Field, Form};
use gpui_kit::component::input::{Input, InputContentType};
use gpui_kit::component::spinner::Spinner;
use gpui_kit::component::{ActiveTheme as _, Disableable as _, Sizable as _, StyledExt as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use crate::shell::AppShell;

pub fn render_checking_session(cx: &mut Context<AppShell>) -> AnyElement {
    div()
        .size_full()
        .flex()
        .flex_col()
        .items_center()
        .justify_center()
        .gap_3()
        .child(Spinner::new().large())
        .child(
            div()
                .text_sm()
                .text_color(cx.theme().muted_foreground)
                .child("Checking saved session…"),
        )
        .into_any_element()
}

pub fn render_login(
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
                .w(px(420.))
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
                        .flex_col()
                        .gap_1()
                        .child(div().text_xl().font_semibold().child("WhatsApp HL"))
                        .child(
                            div()
                                .text_sm()
                                .text_color(cx.theme().muted_foreground)
                                .child("Sign in to your private server"),
                        ),
                )
                .when_some(shell.auth_error.clone(), |this, err| {
                    this.child(Alert::error("login-error", err))
                })
                .child(
                    Form::new()
                        .child(
                            Field::new()
                                .label("Server URL")
                                .child(Input::new(&shell.server_url_input)),
                        )
                        .child(
                            Field::new()
                                .label("Email")
                                .child(
                                    Input::new(&shell.email_input)
                                        .content_type(InputContentType::EmailAddress),
                                ),
                        )
                        .child(
                            Field::new().label("Password").child(
                                Input::new(&shell.password_input)
                                    .content_type(InputContentType::Password)
                                    .mask_toggle(),
                            ),
                        )
                        .footer(
                            Button::new("sign-in-btn")
                                .primary()
                                .label(if shell.auth_loading {
                                    "Signing in…"
                                } else {
                                    "Sign In"
                                })
                                .loading(shell.auth_loading)
                                .disabled(shell.auth_loading)
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.submit_login(window, cx);
                                })),
                        ),
                ),
        )
        .into_any_element()
}

pub fn render_two_factor(
    shell: &AppShell,
    _window: &mut Window,
    cx: &mut Context<AppShell>,
) -> AnyElement {
    let label = if shell.use_backup_code {
        "Backup Recovery Code"
    } else {
        "6-Digit Authenticator Code"
    };

    div()
        .size_full()
        .flex()
        .items_center()
        .justify_center()
        .p_6()
        .child(
            div()
                .w(px(420.))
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
                        .flex_col()
                        .gap_1()
                        .child(div().text_xl().font_semibold().child("Two-Factor Verification"))
                        .child(
                            div()
                                .text_sm()
                                .text_color(cx.theme().muted_foreground)
                                .child("Verify your identity to unlock this session"),
                        ),
                )
                .when_some(shell.auth_error.clone(), |this, err| {
                    this.child(Alert::error("twofa-error", err))
                })
                .child(
                    Form::new()
                        .child(
                            Field::new()
                                .label(label)
                                .child(Input::new(&shell.totp_input)),
                        )
                        .footer(
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .w_full()
                                .gap_2()
                                .child(
                                    Button::new("twofa-back")
                                        .ghost()
                                        .label("Back")
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.back_to_login(cx);
                                        })),
                                )
                                .child(
                                    div()
                                        .flex()
                                        .items_center()
                                        .gap_2()
                                        .child(
                                            Button::new("twofa-toggle-mode")
                                                .outline()
                                                .label(if shell.use_backup_code {
                                                    "Use TOTP"
                                                } else {
                                                    "Use Backup Code"
                                                })
                                                .on_click(cx.listener(|this, _, window, cx| {
                                                    this.toggle_backup_code(window, cx);
                                                })),
                                        )
                                        .child(
                                            Button::new("twofa-verify")
                                                .primary()
                                                .label(if shell.auth_loading {
                                                    "Verifying…"
                                                } else {
                                                    "Verify"
                                                })
                                                .loading(shell.auth_loading)
                                                .disabled(shell.auth_loading)
                                                .on_click(cx.listener(|this, _, window, cx| {
                                                    this.submit_two_factor(window, cx);
                                                })),
                                        ),
                                ),
                        ),
                ),
        )
        .into_any_element()
}

pub fn render_whatsapp_unavailable(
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
                .w(px(460.))
                .max_w_full()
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
                        .flex_col()
                        .gap_1()
                        .child(div().text_xl().font_semibold().child("WhatsApp Not Connected"))
                        .child(
                            div()
                                .text_sm()
                                .text_color(cx.theme().muted_foreground)
                                .child(format!("Current server status: {}", shell.wa_state.label())),
                        ),
                )
                .child(
                    div()
                        .text_sm()
                        .text_color(cx.theme().foreground)
                        .child(
                            "Please link or reconnect your WhatsApp session from the Web App (QR / Pairing), then click Refresh below.",
                        ),
                )
                .when_some(shell.status_error.clone(), |this, err| {
                    this.child(Alert::error("wa-status-error", err))
                })
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap_2()
                        .pt_2()
                        .child(
                            Button::new("wa-unavailable-signout")
                                .ghost()
                                .label("Sign Out")
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.sign_out(window, cx);
                                })),
                        )
                        .child(
                            Button::new("wa-unavailable-refresh")
                                .primary()
                                .label(if shell.loading_chats {
                                    "Checking…"
                                } else {
                                    "Refresh"
                                })
                                .loading(shell.loading_chats)
                                .disabled(shell.loading_chats)
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.refresh_status_and_chats(window, cx);
                                })),
                        ),
                ),
        )
        .into_any_element()
}
