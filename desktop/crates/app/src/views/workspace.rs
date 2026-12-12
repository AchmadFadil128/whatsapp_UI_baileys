use std::path::PathBuf;
use std::rc::Rc;
use std::sync::OnceLock;

use gpui_kit::component::button::{Button, ButtonCustomVariant, ButtonVariant, ButtonVariants as _};
use gpui_kit::component::dialog::{DialogClose, DialogFooter};
use gpui_kit::component::input::{Input, Textarea};
use gpui_kit::component::menu::{ContextMenuExt as _, DropdownMenu as _, PopupMenuItem};
use gpui_kit::component::message_scroller::MessageScroller;
use gpui_kit::component::progress::Progress;
use gpui_kit::component::scroll::ScrollableElement as _;
use gpui_kit::component::tag::Tag;
use gpui_kit::component::text::{MarkdownExtensions, TextView};
use gpui_kit::component::{
    ActiveTheme as _, Disableable as _, IconName, Sizable as _, StyledExt as _, WindowExt as _,
    v_virtual_list,
};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use whatsapp_api::{ComposerFormat, MessageType, replace_mentions_with_names, to_safe_href};

use crate::media::{MediaEntry, open_path_in_windows};
use crate::shell::{
    AppShell, CHAT_ROW_HEIGHT_PX, ChatFilterTab, ChatRowItem, MessageRowItem, format_timestamp,
};

const IMAGE_BOX_W: f32 = 280.0;
const IMAGE_BOX_H: f32 = 220.0;
const STICKER_BOX_SIZE: f32 = 160.0;
const MUTE_8_HOURS_MS: i64 = 8 * 60 * 60 * 1000;
const MUTE_1_WEEK_MS: i64 = 7 * 24 * 60 * 60 * 1000;

fn wa_markdown_extensions() -> MarkdownExtensions {
    static EXT: OnceLock<MarkdownExtensions> = OnceLock::new();
    EXT.get_or_init(|| MarkdownExtensions::default().raw_html(false))
        .clone()
}

fn bubble_action_variant(from_me: bool, is_danger: bool, cx: &App) -> ButtonCustomVariant {
    if is_danger {
        ButtonCustomVariant::new(cx)
            .color(cx.theme().danger.opacity(0.15))
            .hover(cx.theme().danger.opacity(0.28))
            .active(cx.theme().danger.opacity(0.36))
            .foreground(cx.theme().danger)
    } else if from_me {
        ButtonCustomVariant::new(cx)
            .color(cx.theme().primary_foreground.opacity(0.12))
            .hover(cx.theme().primary_foreground.opacity(0.22))
            .active(cx.theme().primary_foreground.opacity(0.30))
            .foreground(cx.theme().primary_foreground)
    } else {
        ButtonCustomVariant::new(cx)
            .color(cx.theme().muted)
            .hover(cx.theme().accent)
            .active(cx.theme().accent)
            .foreground(cx.theme().foreground)
    }
}

fn render_top_bar(shell: &AppShell, cx: &mut Context<AppShell>) -> AnyElement {
    let status_tag = if shell.wa_state.is_connected() {
        Tag::success().small().child("WhatsApp Connected")
    } else {
        Tag::warning().small().child(shell.wa_state.label())
    };

    let realtime_tag = if shell.socket_connected {
        Tag::info().small().outline().child("Live")
    } else {
        Tag::secondary().small().outline().child("Reconnecting…")
    };

    div()
        .h(px(48.))
        .px_4()
        .border_b_1()
        .border_color(cx.theme().border)
        .bg(cx.theme().title_bar)
        .flex()
        .items_center()
        .justify_between()
        .child(
            div()
                .flex()
                .items_center()
                .gap_3()
                .child(div().font_semibold().child("WhatsApp HL"))
                .child(status_tag)
                .child(realtime_tag),
        )
        .child(
            div()
                .flex()
                .items_center()
                .gap_2()
                .child(
                    Button::new("sync-contacts")
                        .ghost()
                        .small()
                        .label(if shell.syncing_contacts {
                            "Syncing…"
                        } else {
                            "Sync Contacts"
                        })
                        .loading(shell.syncing_contacts)
                        .disabled(shell.syncing_contacts)
                        .on_click(cx.listener(|this, _, window, cx| {
                            this.sync_contacts(window, cx);
                        })),
                )
                .child(
                    Button::new("toggle-notifications")
                        .ghost()
                        .small()
                        .label(if shell.config.notifications_enabled {
                            "Notif On"
                        } else {
                            "Notif Off"
                        })
                        .tooltip("Toggle Windows desktop notifications")
                        .on_click(cx.listener(|this, _, window, cx| {
                            this.toggle_notifications(window, cx);
                        })),
                )
                .child(
                    Button::new("privacy-blur")
                        .ghost()
                        .small()
                        .icon(if shell.config.privacy_blur {
                            IconName::EyeOff
                        } else {
                            IconName::Eye
                        })
                        .label(if shell.config.privacy_blur {
                            "Blur On"
                        } else {
                            "Blur Off"
                        })
                        .tooltip("Toggle Privacy Blur (Alt + /)")
                        .on_click(cx.listener(|this, _, window, cx| {
                            this.toggle_privacy_blur(window, cx);
                        })),
                )
                .child(
                    Button::new("refresh-workspace")
                        .ghost()
                        .small()
                        .label("Refresh")
                        .on_click(cx.listener(|this, _, window, cx| {
                            this.refresh_status_and_chats(window, cx);
                        })),
                )
                .child(
                    Button::new("toggle-theme")
                        .ghost()
                        .small()
                        .label(if shell.config.dark_mode {
                            "Light"
                        } else {
                            "Dark"
                        })
                        .on_click(cx.listener(|this, _, window, cx| {
                            this.toggle_theme(window, cx);
                        })),
                )
                .child(
                    Button::new("workspace-signout")
                        .ghost()
                        .small()
                        .label("Sign Out")
                        .on_click(cx.listener(|this, _, window, cx| {
                            this.sign_out(window, cx);
                        })),
                ),
        )
        .into_any_element()
}

fn render_chat_row(
    row: &ChatRowItem,
    is_selected: bool,
    privacy_blur: bool,
    cx: &mut Context<AppShell>,
) -> AnyElement {
    let unread = row.unread_count;
    let display_name: SharedString = if privacy_blur {
        "••••••••••".into()
    } else {
        row.display_name.clone()
    };
    let preview: SharedString = if privacy_blur {
        "••••••••••••••••".into()
    } else {
        row.preview.clone()
    };

    let shell_entity = cx.entity();
    let click_chat_id = row.id.clone();
    let menu_chat_id = row.id.clone();
    let is_pinned = row.is_pinned;
    let is_muted = row.is_muted;
    let is_archived = row.is_archived;
    let has_unread = row.unread_count > 0;

    div()
        .id(row.element_id.clone())
        .w_full()
        .h(px(CHAT_ROW_HEIGHT_PX))
        .overflow_hidden()
        .px_3()
        .py_2()
        .rounded(cx.theme().radius)
        .cursor_pointer()
        .bg(if is_selected {
            cx.theme().list_active
        } else {
            cx.theme().transparent
        })
        .hover(|style| {
            style.bg(if is_selected {
                cx.theme().list_active
            } else {
                cx.theme().list_hover
            })
        })
        .on_click(cx.listener(move |this, _, window, cx| {
            this.select_chat(click_chat_id.clone(), window, cx);
        }))
        .flex()
        .flex_col()
        .justify_center()
        .gap_1()
        .child(
            div()
                .flex()
                .items_center()
                .justify_between()
                .gap_2()
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .overflow_hidden()
                        .whitespace_nowrap()
                        .font_medium()
                        .text_sm()
                        .truncate()
                        .child(display_name),
                )
                .child(
                    div()
                        .flex()
                        .flex_shrink_0()
                        .items_center()
                        .gap_1()
                        .when(row.is_pinned, |this| {
                            this.child(Tag::info().xsmall().outline().child("Pin"))
                        })
                        .when(row.is_muted, |this| {
                            this.child(Tag::secondary().xsmall().outline().child("Muted"))
                        })
                        .child(
                            div()
                                .text_xs()
                                .text_color(cx.theme().muted_foreground)
                                .child(row.time_label.clone()),
                        ),
                ),
        )
        .child(
            div()
                .flex()
                .items_center()
                .justify_between()
                .gap_2()
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .overflow_hidden()
                        .whitespace_nowrap()
                        .text_xs()
                        .text_color(cx.theme().muted_foreground)
                        .truncate()
                        .child(preview),
                )
                .when(unread > 0, |this| {
                    this.child(if row.is_muted {
                        Tag::secondary()
                            .xsmall()
                            .rounded_full()
                            .child(row.unread_label.clone())
                    } else {
                        Tag::primary()
                            .xsmall()
                            .rounded_full()
                            .child(row.unread_label.clone())
                    })
                }),
        )
        .context_menu(move |menu, window, cx| {
            let entity_pin = shell_entity.clone();
            let id_pin = menu_chat_id.clone();
            let entity_arch = shell_entity.clone();
            let id_arch = menu_chat_id.clone();
            let entity_read = shell_entity.clone();
            let id_read = menu_chat_id.clone();

            let menu = menu.item(
                PopupMenuItem::new(if is_pinned { "Unpin chat" } else { "Pin chat" }).on_click(
                    move |_, window, cx| {
                        entity_pin.update(cx, |shell, cx| {
                            shell.set_chat_pinned(id_pin.clone(), !is_pinned, window, cx);
                        });
                    },
                ),
            );

            let menu = if is_muted {
                let entity_unmute = shell_entity.clone();
                let id_unmute = menu_chat_id.clone();
                menu.item(PopupMenuItem::new("Unmute notifications").on_click(
                    move |_, window, cx| {
                        entity_unmute.update(cx, |shell, cx| {
                            shell.set_chat_muted(id_unmute.clone(), false, None, window, cx);
                        });
                    },
                ))
            } else {
                let entity_sub = shell_entity.clone();
                let id_sub = menu_chat_id.clone();
                menu.submenu("Mute notifications", window, cx, move |sub, _, _| {
                    let e8 = entity_sub.clone();
                    let id8 = id_sub.clone();
                    let e1w = entity_sub.clone();
                    let id1w = id_sub.clone();
                    let e_all = entity_sub.clone();
                    let id_all = id_sub.clone();
                    sub.item(PopupMenuItem::new("8 hours").on_click(move |_, window, cx| {
                        e8.update(cx, |shell, cx| {
                            shell.set_chat_muted(
                                id8.clone(),
                                true,
                                Some(MUTE_8_HOURS_MS),
                                window,
                                cx,
                            );
                        });
                    }))
                    .item(PopupMenuItem::new("1 week").on_click(move |_, window, cx| {
                        e1w.update(cx, |shell, cx| {
                            shell.set_chat_muted(
                                id1w.clone(),
                                true,
                                Some(MUTE_1_WEEK_MS),
                                window,
                                cx,
                            );
                        });
                    }))
                    .item(PopupMenuItem::new("Always").on_click(move |_, window, cx| {
                        e_all.update(cx, |shell, cx| {
                            shell.set_chat_muted(id_all.clone(), true, Some(-1), window, cx);
                        });
                    }))
                })
            };

            menu.separator()
                .item(
                    PopupMenuItem::new(if has_unread {
                        "Mark as read"
                    } else {
                        "Mark as unread"
                    })
                    .on_click(move |_, window, cx| {
                        entity_read.update(cx, |shell, cx| {
                            shell.toggle_chat_read(id_read.clone(), window, cx);
                        });
                    }),
                )
                .item(
                    PopupMenuItem::new(if is_archived {
                        "Unarchive chat"
                    } else {
                        "Archive chat"
                    })
                    .on_click(move |_, window, cx| {
                        entity_arch.update(cx, |shell, cx| {
                            shell.toggle_archive_chat(id_arch.clone(), window, cx);
                        });
                    }),
                )
        })
        .into_any_element()
}

fn render_filter_tab_btn(
    id: &'static str,
    label: &'static str,
    tab: ChatFilterTab,
    current: ChatFilterTab,
    cx: &mut Context<AppShell>,
) -> Button {
    let active = tab == current;
    let btn = Button::new(id)
        .xsmall()
        .label(label)
        .on_click(cx.listener(move |this, _, _, cx| {
            this.set_chat_filter(tab, cx);
        }));
    if active { btn.primary() } else { btn.ghost() }
}

fn render_sidebar(shell: &AppShell, cx: &mut Context<AppShell>) -> AnyElement {
    let is_empty = shell.filtered_chat_indices.is_empty();
    let privacy_blur = shell.config.privacy_blur;

    div()
        .w(px(320.))
        .h_full()
        .flex_shrink_0()
        .border_r_1()
        .border_color(cx.theme().sidebar_border)
        .bg(cx.theme().sidebar)
        .flex()
        .flex_col()
        .child(
            div()
                .p_3()
                .border_b_1()
                .border_color(cx.theme().sidebar_border)
                .flex()
                .flex_col()
                .gap_2()
                .child(
                    Input::new(&shell.chat_search_input)
                        .prefix(IconName::Search)
                        .cleanable(true),
                )
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap_1()
                        .child(render_filter_tab_btn(
                            "filter-all",
                            "All",
                            ChatFilterTab::All,
                            shell.chat_filter,
                            cx,
                        ))
                        .child(render_filter_tab_btn(
                            "filter-unread",
                            "Unread",
                            ChatFilterTab::Unread,
                            shell.chat_filter,
                            cx,
                        ))
                        .child(render_filter_tab_btn(
                            "filter-archived",
                            "Archived",
                            ChatFilterTab::Archived,
                            shell.chat_filter,
                            cx,
                        )),
                ),
        )
        .child(
            div()
                .relative()
                .flex_1()
                .min_h_0()
                .when(is_empty, |this| {
                    this.child(
                        div()
                            .p_4()
                            .text_sm()
                            .text_color(cx.theme().muted_foreground)
                            .child(if shell.loading_chats {
                                "Loading chats…"
                            } else {
                                "No chats found."
                            }),
                    )
                })
                .when(!is_empty, |this| {
                    this.child(
                        v_virtual_list(
                            cx.entity(),
                            "chat-list-virtual",
                            shell.chat_item_sizes.clone(),
                            move |shell, visible_range, _window, cx| {
                                let selected_id = shell.selected_chat_id.as_deref();
                                let blur = shell.config.privacy_blur;
                                visible_range
                                    .filter_map(|ix| shell.filtered_chat_indices.get(ix).copied())
                                    .filter_map(|row_ix| shell.chat_rows.get(row_ix))
                                    .map(|row| {
                                        render_chat_row(
                                            row,
                                            selected_id == Some(row.id.as_str()),
                                            blur,
                                            cx,
                                        )
                                    })
                                    .collect()
                            },
                        )
                        .track_scroll(&shell.chat_list_scroll)
                        .p_2(),
                    )
                    .vertical_scrollbar(&shell.chat_list_scroll)
                }),
        )
        .when(privacy_blur, |this| {
            this.child(
                div()
                    .px_3()
                    .py_1()
                    .border_t_1()
                    .border_color(cx.theme().sidebar_border)
                    .text_xs()
                    .text_color(cx.theme().muted_foreground)
                    .child("Privacy blur active (Alt+/)"),
            )
        })
        .into_any_element()
}

fn open_image_lightbox(path: PathBuf, window: &mut Window, cx: &mut App) {
    window.open_dialog(cx, move |dialog, _, _| {
        let open_path = path.clone();
        let display_path = path.clone();
        dialog
            .title("Media Preview")
            .w(px(820.))
            .child(
                div()
                    .w_full()
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(
                        img(display_path)
                            .max_w(px(760.))
                            .max_h(px(540.))
                            .object_fit(ObjectFit::Contain),
                    ),
            )
            .footer(
                DialogFooter::new()
                    .gap_2()
                    .child(
                        Button::new("lightbox-open-os")
                            .outline()
                            .label("Open in Windows")
                            .on_click(move |_, _, _| {
                                let _ = open_path_in_windows(&open_path);
                            }),
                    )
                    .child(
                        DialogClose::new().child(Button::new("lightbox-close").primary().label("Close")),
                    ),
            )
    });
}

fn render_media_content(
    row: &MessageRowItem,
    media_entry: Option<&MediaEntry>,
    privacy_blur: bool,
    shell_entity: Entity<AppShell>,
    cx: &App,
) -> Option<AnyElement> {
    let is_inline_image = matches!(row.msg_type, MessageType::Image | MessageType::Sticker);
    let is_attachment = matches!(
        row.msg_type,
        MessageType::Document | MessageType::Video | MessageType::Ptv | MessageType::Audio
    );

    if is_inline_image {
        let is_sticker = row.msg_type == MessageType::Sticker;
        let box_w = if is_sticker {
            px(STICKER_BOX_SIZE)
        } else {
            px(IMAGE_BOX_W)
        };
        let box_h = if is_sticker {
            px(STICKER_BOX_SIZE)
        } else {
            px(IMAGE_BOX_H)
        };

        let frame = div()
            .w(box_w)
            .h(box_h)
            .flex_shrink_0()
            .overflow_hidden()
            .rounded(cx.theme().radius)
            .bg(cx.theme().muted)
            .flex()
            .items_center()
            .justify_center();

        if privacy_blur {
            return Some(
                frame
                    .child(
                        div()
                            .text_xs()
                            .text_color(cx.theme().muted_foreground)
                            .child("[Media hidden by privacy blur]"),
                    )
                    .into_any_element(),
            );
        }

        let inner = match media_entry {
            Some(MediaEntry::Ready(path)) => {
                let click_path = path.clone();
                let img_path = path.clone();
                let fit = if is_sticker {
                    ObjectFit::Contain
                } else {
                    ObjectFit::Cover
                };
                div()
                    .id(SharedString::from(format!("img-{}", row.message_id)))
                    .w(box_w)
                    .h(box_h)
                    .overflow_hidden()
                    .cursor_pointer()
                    .on_click(move |_, window, cx| {
                        open_image_lightbox(click_path.clone(), window, cx);
                    })
                    .child(img(img_path).w(box_w).h(box_h).object_fit(fit))
                    .into_any_element()
            }
            Some(MediaEntry::Loading) => div()
                .text_xs()
                .text_color(cx.theme().muted_foreground)
                .child(if is_sticker {
                    "Loading sticker…"
                } else {
                    "Loading image…"
                })
                .into_any_element(),
            other => {
                let err_tip = if let Some(MediaEntry::Failed(err)) = other {
                    Some(err.clone())
                } else {
                    None
                };
                let label = match (is_sticker, err_tip.is_some()) {
                    (true, true) => "Retry Sticker",
                    (true, false) => "Load Sticker",
                    (false, true) => "Retry Image",
                    (false, false) => "Load Image",
                };
                let msg_id = row.message_id.clone();
                let mime = row.mimetype.clone();
                let name = row.file_name.as_ref().map(|s| s.to_string());
                let entity = shell_entity.clone();
                let mut btn = Button::new(SharedString::from(format!("load-img-{}", row.message_id)))
                    .xsmall()
                    .outline()
                    .label(label)
                    .on_click(move |_, window, cx| {
                        entity.update(cx, |shell, cx| {
                            shell.ensure_media_loaded(
                                msg_id.clone(),
                                mime.clone(),
                                name.clone(),
                                false,
                                window,
                                cx,
                            );
                        });
                    });
                if let Some(tip) = err_tip {
                    btn = btn.tooltip(tip);
                }
                btn.into_any_element()
            }
        };

        return Some(frame.child(inner).into_any_element());
    }

    if is_attachment {
        let label = row
            .file_name
            .clone()
            .unwrap_or_else(|| SharedString::from(row.media_tag.unwrap_or("[Attachment]")));
        let size_text = row.file_size_label.clone();
        let is_loading = matches!(media_entry, Some(MediaEntry::Loading));
        let ready_path = match media_entry {
            Some(MediaEntry::Ready(p)) => Some(p.clone()),
            _ => None,
        };
        let msg_id = row.message_id.clone();
        let mime = row.mimetype.clone();
        let name = row.file_name.as_ref().map(|s| s.to_string());
        let entity = shell_entity.clone();

        return Some(
            div()
                .p_2()
                .rounded(cx.theme().radius)
                .bg(cx.theme().muted)
                .text_color(cx.theme().foreground)
                .flex()
                .items_center()
                .justify_between()
                .gap_3()
                .child(
                    div()
                        .min_w_0()
                        .flex()
                        .flex_col()
                        .child(div().text_xs().font_medium().truncate().child(label))
                        .when_some(size_text, |this, sz| {
                            this.child(
                                div()
                                    .text_xs()
                                    .text_color(cx.theme().muted_foreground)
                                    .child(sz),
                            )
                        }),
                )
                .child(
                    Button::new(SharedString::from(format!("open-att-{}", row.message_id)))
                        .xsmall()
                        .outline()
                        .label(if is_loading {
                            "Downloading…"
                        } else if ready_path.is_some() {
                            "Open"
                        } else {
                            "Download & Open"
                        })
                        .disabled(is_loading)
                        .on_click(move |_, window, cx| {
                            if let Some(p) = &ready_path {
                                entity.update(cx, |shell, cx| shell.open_path(p, window, cx));
                            } else {
                                entity.update(cx, |shell, cx| {
                                    shell.ensure_media_loaded(
                                        msg_id.clone(),
                                        mime.clone(),
                                        name.clone(),
                                        true,
                                        window,
                                        cx,
                                    );
                                });
                            }
                        }),
                )
                .into_any_element(),
        );
    }

    row.media_tag
        .map(|badge| div().text_xs().font_medium().child(badge).into_any_element())
}

fn render_message_bubble(
    row: &MessageRowItem,
    media_entry: Option<&MediaEntry>,
    privacy_blur: bool,
    shell_entity: Entity<AppShell>,
    cx: &App,
) -> AnyElement {
    let bubble_bg = if row.from_me {
        cx.theme().primary
    } else {
        cx.theme().secondary
    };
    let bubble_fg = if row.from_me {
        cx.theme().primary_foreground
    } else {
        cx.theme().secondary_foreground
    };

    let media_el = render_media_content(row, media_entry, privacy_blur, shell_entity.clone(), cx);
    let is_sticker_failed = row.msg_type == MessageType::Sticker
        && matches!(media_entry, Some(MediaEntry::Failed(_)));

    let body_el: Option<AnyElement> = if row.msg_type == MessageType::Sticker {
        if is_sticker_failed {
            Some(
                div()
                    .text_sm()
                    .child("Sticker tidak dapat dimuat")
                    .into_any_element(),
            )
        } else {
            None
        }
    } else if row.body_markdown.is_empty() {
        None
    } else if privacy_blur {
        Some(
            div()
                .text_sm()
                .child("••••••••••••••••••••••••")
                .into_any_element(),
        )
    } else {
        Some(
            div()
                .min_w_0()
                .child(
                    TextView::markdown(
                        SharedString::from(format!("msg-body-{}", row.message_id)),
                        row.body_markdown.clone(),
                    )
                    .min_w_0()
                    .text_sm()
                    .text_color(bubble_fg)
                    .selectable(true)
                    .markdown_extensions(wa_markdown_extensions())
                    .on_link_click(|url, event, _window, cx| {
                        let activate = match event {
                            ClickEvent::Mouse(click) => {
                                matches!(click.up.button, MouseButton::Left | MouseButton::Middle)
                            }
                            ClickEvent::Keyboard(_) => true,
                            ClickEvent::Touch(click) => !click.long_press,
                        };
                        if !activate || url.starts_with("wa-mention:") {
                            return;
                        }
                        if let Some(safe_url) = to_safe_href(url.as_ref()) {
                            cx.open_url(&safe_url);
                        }
                    }),
                )
                .into_any_element(),
        )
    };

    let copy_text = if !privacy_blur && !row.copy_text.is_empty() {
        Some(row.copy_text.clone())
    } else {
        None
    };

    let normal_action = bubble_action_variant(row.from_me, false, cx);
    let danger_action = bubble_action_variant(row.from_me, true, cx);
    let copy_action_variant = normal_action;

    let reply_id = row.message_id.clone();
    let star_id = row.message_id.clone();
    let del_id = row.message_id.clone();
    let is_starred = row.is_starred;
    let entity_for_reply = shell_entity.clone();
    let entity_for_star = shell_entity.clone();
    let entity_for_del = shell_entity;

    div()
        .id(row.element_id.clone())
        .w_full()
        .flex()
        .when(row.from_me, |r| r.justify_end())
        .when(!row.from_me, |r| r.justify_start())
        .child(
            div()
                .when(row.msg_type == MessageType::Image, |b| {
                    b.w(px(IMAGE_BOX_W + 24.0)).overflow_hidden()
                })
                .when(row.msg_type != MessageType::Image, |b| b.max_w(px(540.)))
                .px_3()
                .py_2()
                .rounded(cx.theme().radius_lg)
                .bg(bubble_bg)
                .text_color(bubble_fg)
                .flex()
                .flex_col()
                .gap_1()
                .when_some(row.sender_label.clone(), |this, name| {
                    let display = if privacy_blur {
                        SharedString::from("••••••••")
                    } else {
                        name
                    };
                    this.child(div().text_xs().font_semibold().child(display))
                })
                .when_some(row.quoted_author.clone(), |this, author| {
                    let q_author = if privacy_blur {
                        SharedString::from("••••••")
                    } else {
                        author
                    };
                    let q_text = if privacy_blur {
                        SharedString::from("••••••••••••")
                    } else {
                        row.quoted_text.clone().unwrap_or_default()
                    };
                    this.child(
                        div()
                            .px_2()
                            .py_1()
                            .rounded(cx.theme().radius)
                            .bg(cx.theme().muted)
                            .text_color(cx.theme().muted_foreground)
                            .flex()
                            .flex_col()
                            .child(div().text_xs().font_medium().child(q_author))
                            .child(div().text_xs().truncate().child(q_text)),
                    )
                })
                .when_some(media_el, |this, el| this.child(el))
                .when_some(body_el, |this, el| this.child(el))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .gap_3()
                        .pt_0p5()
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap_1()
                                .when_some(copy_text, |actions, text_to_copy| {
                                    let copy_id =
                                        SharedString::from(format!("copy-{}", row.message_id));
                                    actions.child(
                                        Button::new(copy_id)
                                            .xsmall()
                                            .custom(copy_action_variant)
                                            .label("Copy")
                                            .on_click(move |_, window, cx| {
                                                cx.write_to_clipboard(ClipboardItem::new_string(
                                                    text_to_copy.to_string(),
                                                ));
                                                window.push_notification("Message copied", cx);
                                            }),
                                    )
                                })
                                .child(
                                    Button::new(SharedString::from(format!(
                                        "reply-{}",
                                        row.message_id
                                    )))
                                    .xsmall()
                                    .custom(normal_action)
                                    .label("Reply")
                                    .on_click(move |_, _, cx| {
                                        entity_for_reply.update(cx, |shell, cx| {
                                            shell.set_reply_target(&reply_id, cx);
                                        });
                                    }),
                                )
                                .child(
                                    Button::new(SharedString::from(format!(
                                        "star-{}",
                                        row.message_id
                                    )))
                                    .xsmall()
                                    .custom(normal_action)
                                    .label(if is_starred { "Unstar" } else { "Star" })
                                    .on_click(move |_, window, cx| {
                                        entity_for_star.update(cx, |shell, cx| {
                                            shell.toggle_star_message(
                                                star_id.clone(),
                                                is_starred,
                                                window,
                                                cx,
                                            );
                                        });
                                    }),
                                )
                                .child(
                                    Button::new(SharedString::from(format!(
                                        "del-msg-{}",
                                        row.message_id
                                    )))
                                    .xsmall()
                                    .custom(danger_action)
                                    .label("Delete")
                                    .on_click(move |_, window, cx| {
                                        let entity = entity_for_del.clone();
                                        let id_to_delete = del_id.clone();
                                        window.open_alert_dialog(cx, move |alert, _, _| {
                                            let entity = entity.clone();
                                            let id_to_delete = id_to_delete.clone();
                                            alert
                                                .title("Delete this message?")
                                                .description("This removes the message for you on this account.")
                                                .confirm()
                                                .ok_text("Delete")
                                                .ok_variant(ButtonVariant::Danger)
                                                .on_ok(move |_, window, cx| {
                                                    entity.update(cx, |shell, cx| {
                                                        shell.delete_message_confirmed(
                                                            id_to_delete.clone(),
                                                            window,
                                                            cx,
                                                        );
                                                    });
                                                    true
                                                })
                                        });
                                    }),
                                ),
                        )
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .gap_1()
                                .text_xs()
                                .opacity(0.75)
                                .when(is_starred, |this| this.child("★"))
                                .child(row.time_label.clone())
                                .when(!row.tick_label.is_empty(), |this| {
                                    this.child(row.tick_label)
                                }),
                        ),
                ),
        )
        .into_any_element()
}

fn render_search_panel(shell: &AppShell, cx: &mut Context<AppShell>) -> AnyElement {
    let blur = shell.config.privacy_blur;

    div()
        .border_b_1()
        .border_color(cx.theme().border)
        .bg(cx.theme().secondary)
        .p_3()
        .flex()
        .flex_col()
        .gap_2()
        .child(
            div()
                .flex()
                .items_center()
                .gap_2()
                .child(div().flex_1().child(Input::new(&shell.message_search_input)))
                .child(
                    Button::new("run-msg-search")
                        .primary()
                        .small()
                        .label(if shell.searching_messages {
                            "Searching…"
                        } else {
                            "Search"
                        })
                        .loading(shell.searching_messages)
                        .disabled(shell.searching_messages)
                        .on_click(cx.listener(|this, _, window, cx| {
                            this.run_message_search(window, cx);
                        })),
                )
                .child(
                    Button::new("close-msg-search")
                        .ghost()
                        .small()
                        .icon(IconName::Close)
                        .on_click(cx.listener(|this, _, window, cx| {
                            this.toggle_message_search(window, cx);
                        })),
                ),
        )
        .when(!shell.message_search_results.is_empty(), |this| {
            this.child(
                div()
                    .id("msg-search-results")
                    .max_h(px(180.))
                    .overflow_y_scrollbar()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .children(shell.message_search_results.iter().map(|res| {
                        let chat_id = res.chat_id.clone();
                        let title = if blur {
                            "••••••••".to_string()
                        } else {
                            res.chat_name
                                .clone()
                                .unwrap_or_else(|| res.chat_id.clone())
                        };
                        let snippet = if blur {
                            "••••••••••••••••".to_string()
                        } else {
                            let raw = res.text.as_deref().unwrap_or("[Media]");
                            replace_mentions_with_names(raw, |id| {
                                res.mentions
                                    .as_ref()
                                    .and_then(|m| m.get(id))
                                    .map(String::as_str)
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                    .or_else(|| shell.mention_names.get(id).map(String::as_str))
                            })
                        };
                        let time = format_timestamp(res.timestamp);

                        div()
                            .id(SharedString::from(format!("search-hit-{}", res.id)))
                            .p_2()
                            .rounded(cx.theme().radius)
                            .bg(cx.theme().background)
                            .cursor_pointer()
                            .hover(|s| s.bg(cx.theme().list_hover))
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.open_search_result(chat_id.clone(), window, cx);
                            }))
                            .flex()
                            .items_center()
                            .justify_between()
                            .gap_2()
                            .child(
                                div()
                                    .min_w_0()
                                    .flex()
                                    .flex_col()
                                    .child(div().text_xs().font_semibold().child(title))
                                    .child(div().text_xs().truncate().child(snippet)),
                            )
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(cx.theme().muted_foreground)
                                    .child(time),
                            )
                    })),
            )
        })
        .into_any_element()
}

fn render_conversation(shell: &AppShell, cx: &mut Context<AppShell>) -> AnyElement {
    let Some(chat) = shell.active_chat() else {
        return div()
            .flex_1()
            .h_full()
            .flex()
            .flex_col()
            .items_center()
            .justify_center()
            .gap_2()
            .child(div().text_lg().font_medium().child("Select a conversation"))
            .child(
                div()
                    .text_sm()
                    .text_color(cx.theme().muted_foreground)
                    .child("Choose a chat on the left to read and send messages in real time."),
            )
            .into_any_element();
    };

    let raw_name = if chat.name.trim().is_empty() {
        chat.id.clone()
    } else {
        chat.name.clone()
    };
    let chat_name = if shell.config.privacy_blur {
        "••••••••••".to_string()
    } else {
        raw_name.clone()
    };
    let is_pinned = chat.is_pinned.unwrap_or(false);
    let is_muted = chat.is_muted.unwrap_or(false);
    let is_archived = chat.is_archived.unwrap_or(false);
    let typing_label = shell
        .typing_by_chat
        .get(&chat.id)
        .map(|t| t.label.clone());

    let message_rows = Rc::clone(&shell.message_rows);
    let shell_entity = cx.entity();
    let mut row_style = StyleRefinement::default();
    row_style.padding.bottom = Some(px(8.).into());

    div()
        .flex_1()
        .min_w_0()
        .h_full()
        .flex()
        .flex_col()
        .child(
            div()
                .h(px(54.))
                .px_4()
                .border_b_1()
                .border_color(cx.theme().border)
                .bg(cx.theme().group_box)
                .flex()
                .items_center()
                .justify_between()
                .gap_2()
                .child(
                    div()
                        .min_w_0()
                        .flex()
                        .flex_col()
                        .child(div().font_semibold().truncate().child(chat_name))
                        .when_some(typing_label, |this, label| {
                            this.child(
                                div()
                                    .text_xs()
                                    .text_color(cx.theme().primary)
                                    .child(label),
                            )
                        }),
                )
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap_1()
                        .when(shell.has_more_messages, |this| {
                            this.child(
                                Button::new("load-older")
                                    .outline()
                                    .xsmall()
                                    .label(if shell.loading_messages {
                                        "Loading…"
                                    } else {
                                        "Load Older"
                                    })
                                    .disabled(shell.loading_messages)
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.load_older_messages(window, cx);
                                    })),
                            )
                        })
                        .child(
                            Button::new("toggle-msg-search")
                                .ghost()
                                .xsmall()
                                .icon(IconName::Search)
                                .label("Search")
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.toggle_message_search(window, cx);
                                })),
                        )
                        .child({
                            let btn = Button::new("pin-chat")
                                .xsmall()
                                .label(if is_pinned { "Unpin" } else { "Pin" })
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.toggle_pin_active_chat(window, cx);
                                }));
                            if is_pinned {
                                btn.outline()
                            } else {
                                btn.ghost()
                            }
                        })
                        .child(if is_muted {
                            Button::new("mute-chat")
                                .outline()
                                .xsmall()
                                .label("Unmute")
                                .on_click(cx.listener(|this, _, window, cx| {
                                    if let Some(chat) = this.active_chat().cloned() {
                                        this.set_chat_muted(chat.id, false, None, window, cx);
                                    }
                                }))
                                .into_any_element()
                        } else {
                            let active_id = chat.id.clone();
                            let entity_for_mute = cx.entity();
                            Button::new("mute-chat")
                                .ghost()
                                .xsmall()
                                .label("Mute")
                                .dropdown_menu_with_anchor(Anchor::TopRight, move |menu, _, _| {
                                    let e8 = entity_for_mute.clone();
                                    let id8 = active_id.clone();
                                    let e1w = entity_for_mute.clone();
                                    let id1w = active_id.clone();
                                    let e_all = entity_for_mute.clone();
                                    let id_all = active_id.clone();
                                    menu.item(PopupMenuItem::new("Mute 8 hours").on_click(
                                        move |_, window, cx| {
                                            e8.update(cx, |shell, cx| {
                                                shell.set_chat_muted(
                                                    id8.clone(),
                                                    true,
                                                    Some(MUTE_8_HOURS_MS),
                                                    window,
                                                    cx,
                                                );
                                            });
                                        },
                                    ))
                                    .item(PopupMenuItem::new("Mute 1 week").on_click(
                                        move |_, window, cx| {
                                            e1w.update(cx, |shell, cx| {
                                                shell.set_chat_muted(
                                                    id1w.clone(),
                                                    true,
                                                    Some(MUTE_1_WEEK_MS),
                                                    window,
                                                    cx,
                                                );
                                            });
                                        },
                                    ))
                                    .item(PopupMenuItem::new("Mute always").on_click(
                                        move |_, window, cx| {
                                            e_all.update(cx, |shell, cx| {
                                                shell.set_chat_muted(
                                                    id_all.clone(),
                                                    true,
                                                    Some(-1),
                                                    window,
                                                    cx,
                                                );
                                            });
                                        },
                                    ))
                                })
                                .into_any_element()
                        })
                        .child(
                            Button::new("archive-chat")
                                .ghost()
                                .xsmall()
                                .label(if is_archived { "Unarchive" } else { "Archive" })
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.toggle_archive_active_chat(window, cx);
                                })),
                        )
                        .child(
                            Button::new("unread-chat")
                                .ghost()
                                .xsmall()
                                .label("Unread")
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.mark_active_chat_unread(window, cx);
                                })),
                        )
                        .child({
                            let entity = cx.entity();
                            let confirm_name = raw_name;
                            Button::new("delete-chat")
                                .danger()
                                .xsmall()
                                .label("Delete")
                                .on_click(move |_, window, cx| {
                                    let entity = entity.clone();
                                    let title = format!("Delete \"{}\"?", confirm_name);
                                    window.open_alert_dialog(cx, move |alert, _, _| {
                                        let entity = entity.clone();
                                        alert
                                            .title(title.clone())
                                            .description("This permanently removes the conversation from your WhatsApp session.")
                                            .confirm()
                                            .ok_text("Delete")
                                            .ok_variant(ButtonVariant::Danger)
                                            .on_ok(move |_, window, cx| {
                                                entity.update(cx, |shell, cx| {
                                                    shell.delete_active_chat_confirmed(window, cx);
                                                });
                                                true
                                            })
                                    });
                                })
                        }),
                ),
        )
        .when(shell.message_search_open, |this| {
            this.child(render_search_panel(shell, cx))
        })
        .child(
            div()
                .relative()
                .flex_1()
                .min_h_0()
                .flex()
                .flex_col()
                .when(shell.loading_messages && shell.message_rows.is_empty(), |this| {
                    this.child(
                        div()
                            .p_4()
                            .text_sm()
                            .text_color(cx.theme().muted_foreground)
                            .child("Loading messages…"),
                    )
                })
                .when(!shell.message_rows.is_empty(), |this| {
                    this.child(
                        MessageScroller::new(
                            "messages-scroller",
                            shell.message_scroller.clone(),
                            move |ix, _window, cx| {
                                let state = shell_entity.read(cx);
                                let blur = state.config.privacy_blur;
                                if let Some(row) = message_rows.get(ix) {
                                    let media_entry = state.media_cache.get(&row.message_id);
                                    render_message_bubble(
                                        row,
                                        media_entry,
                                        blur,
                                        shell_entity.clone(),
                                        cx,
                                    )
                                } else {
                                    div().into_any_element()
                                }
                            },
                        )
                        .with_row_style(row_style)
                        .with_bottom_fade(cx.theme().background)
                        .flex_1()
                        .min_h_0(),
                    )
                }),
        )
        .when_some(shell.active_upload.clone(), |this, upload| {
            this.child(
                div()
                    .px_4()
                    .py_2()
                    .border_t_1()
                    .border_color(cx.theme().border)
                    .bg(cx.theme().secondary)
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .text_xs()
                            .child(upload.file_name)
                            .child(upload.stage_label),
                    )
                    .child(Progress::new("media-upload-progress").value(upload.progress)),
            )
        })
        .when_some(shell.reply_target.clone(), |this, reply| {
            this.child(
                div()
                    .px_4()
                    .py_2()
                    .border_t_1()
                    .border_color(cx.theme().border)
                    .bg(cx.theme().secondary)
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_2()
                    .child(
                        div()
                            .min_w_0()
                            .flex()
                            .flex_col()
                            .child(
                                div()
                                    .text_xs()
                                    .font_semibold()
                                    .text_color(cx.theme().primary)
                                    .child(format!("Replying to {}", reply.sender_name)),
                            )
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(cx.theme().muted_foreground)
                                    .truncate()
                                    .child(if shell.config.privacy_blur {
                                        SharedString::from("••••••••••••")
                                    } else {
                                        reply.preview
                                    }),
                            ),
                    )
                    .child(
                        Button::new("cancel-reply")
                            .ghost()
                            .xsmall()
                            .icon(IconName::Close)
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.clear_reply_target(cx);
                            })),
                    ),
            )
        })
        .when(!shell.staged_attachments.is_empty(), |this| {
            let count = shell.staged_attachments.len();
            this.child(
                div()
                    .px_4()
                    .py_2()
                    .border_t_1()
                    .border_color(cx.theme().border)
                    .bg(cx.theme().secondary)
                    .flex()
                    .flex_col()
                    .gap_2()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .text_xs()
                            .child(
                                div()
                                    .font_semibold()
                                    .text_color(cx.theme().foreground)
                                    .child(format!(
                                        "{count} attachment{} staged (caption applies to first item)",
                                        if count == 1 { "" } else { "s" }
                                    )),
                            )
                            .when(count > 1, |row| {
                                row.child(
                                    Button::new("clear-staged-attachments")
                                        .ghost()
                                        .xsmall()
                                        .label("Clear all")
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.clear_staged_attachments(cx);
                                        })),
                                )
                            }),
                    )
                    .child(
                        div()
                            .id("staged-attachments-strip")
                            .flex()
                            .items_center()
                            .gap_2()
                            .overflow_x_scrollbar()
                            .children(shell.staged_attachments.iter().map(|att| {
                                let att_id = att.id;
                                div()
                                    .id(SharedString::from(format!("staged-att-{}", att.id)))
                                    .relative()
                                    .p_1p5()
                                    .rounded(cx.theme().radius)
                                    .border_1()
                                    .border_color(cx.theme().border)
                                    .bg(cx.theme().background)
                                    .flex()
                                    .items_center()
                                    .gap_2()
                                    .when(att.is_image, |card| {
                                        card.child(
                                            img(att.path.clone())
                                                .w(px(52.))
                                                .h(px(52.))
                                                .rounded(px(6.))
                                                .object_fit(ObjectFit::Cover),
                                        )
                                    })
                                    .child(
                                        div()
                                            .max_w(px(140.))
                                            .flex()
                                            .flex_col()
                                            .child(
                                                div()
                                                    .text_xs()
                                                    .font_medium()
                                                    .truncate()
                                                    .child(att.file_name.clone()),
                                            )
                                            .child(
                                                div()
                                                    .text_xs()
                                                    .text_color(cx.theme().muted_foreground)
                                                    .child(att.size_label.clone()),
                                            ),
                                    )
                                    .child(
                                        Button::new(SharedString::from(format!(
                                            "remove-staged-{}",
                                            att.id
                                        )))
                                        .ghost()
                                        .xsmall()
                                        .icon(IconName::Close)
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.remove_staged_attachment(att_id, cx);
                                        })),
                                    )
                            })),
                    ),
            )
        })
        .when(!shell.composer_preview_markdown.is_empty(), |this| {
            let preview_md = shell.composer_preview_markdown.clone();
            this.child(
                div()
                    .px_4()
                    .py_1p5()
                    .border_t_1()
                    .border_color(cx.theme().border)
                    .bg(cx.theme().secondary)
                    .flex()
                    .items_start()
                    .gap_2()
                    .child(
                        div()
                            .text_xs()
                            .font_semibold()
                            .text_color(cx.theme().primary)
                            .child("Preview:"),
                    )
                    .child(
                        div().flex_1().min_w_0().text_xs().child(
                            TextView::markdown("composer-format-preview", preview_md)
                                .markdown_extensions(wa_markdown_extensions())
                                .selectable(false),
                        ),
                    ),
            )
        })
        .child({
            let shell_for_paste = cx.entity();
            let send_disabled = shell.sending_message || shell.active_upload.is_some();
            div()
                .p_3()
                .pt_2()
                .border_t_1()
                .border_color(cx.theme().border)
                .bg(cx.theme().group_box)
                .flex()
                .flex_col()
                .gap_2()
                .child(
                    div()
                        .flex()
                        .items_center()
                        .flex_wrap()
                        .gap_1()
                        .child(
                            Button::new("fmt-bold")
                                .outline()
                                .xsmall()
                                .label("B")
                                .tooltip("Bold (Ctrl+B)")
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.apply_composer_format(ComposerFormat::Bold, window, cx);
                                })),
                        )
                        .child(
                            Button::new("fmt-italic")
                                .outline()
                                .xsmall()
                                .label("I")
                                .tooltip("Italic (Ctrl+I)")
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.apply_composer_format(ComposerFormat::Italic, window, cx);
                                })),
                        )
                        .child(
                            Button::new("fmt-strike")
                                .outline()
                                .xsmall()
                                .label("S")
                                .tooltip("Strikethrough (Ctrl+Shift+X)")
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.apply_composer_format(ComposerFormat::Strike, window, cx);
                                })),
                        )
                        .child(
                            Button::new("fmt-code")
                                .outline()
                                .xsmall()
                                .label("<>")
                                .tooltip("Inline Code (Ctrl+E)")
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.apply_composer_format(ComposerFormat::InlineCode, window, cx);
                                })),
                        )
                        .child(
                            Button::new("fmt-codeblock")
                                .outline()
                                .xsmall()
                                .label("Code")
                                .tooltip("Code Block")
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.apply_composer_format(ComposerFormat::CodeBlock, window, cx);
                                })),
                        )
                        .child(
                            Button::new("fmt-quote")
                                .outline()
                                .xsmall()
                                .label("Quote")
                                .tooltip("Quote")
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.apply_composer_format(ComposerFormat::Quote, window, cx);
                                })),
                        )
                        .child(
                            Button::new("fmt-bullet")
                                .outline()
                                .xsmall()
                                .label("• List")
                                .tooltip("Bulleted List")
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.apply_composer_format(ComposerFormat::BulletList, window, cx);
                                })),
                        )
                        .child(
                            Button::new("fmt-numbered")
                                .outline()
                                .xsmall()
                                .label("1. List")
                                .tooltip("Numbered List")
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.apply_composer_format(ComposerFormat::NumberedList, window, cx);
                                })),
                        ),
                )
                .child(
                    div()
                        .flex()
                        .items_end()
                        .gap_2()
                        .on_key_down(cx.listener(|this, ev: &KeyDownEvent, window, cx| {
                            if ev.keystroke.modifiers.control || ev.keystroke.modifiers.platform {
                                let key = ev.keystroke.key.as_str();
                                if key.eq_ignore_ascii_case("b") && !ev.keystroke.modifiers.shift {
                                    this.apply_composer_format(ComposerFormat::Bold, window, cx);
                                    cx.stop_propagation();
                                } else if key.eq_ignore_ascii_case("i")
                                    && !ev.keystroke.modifiers.shift
                                {
                                    this.apply_composer_format(ComposerFormat::Italic, window, cx);
                                    cx.stop_propagation();
                                } else if key.eq_ignore_ascii_case("x")
                                    && ev.keystroke.modifiers.shift
                                {
                                    this.apply_composer_format(ComposerFormat::Strike, window, cx);
                                    cx.stop_propagation();
                                } else if key.eq_ignore_ascii_case("e")
                                    && !ev.keystroke.modifiers.shift
                                {
                                    this.apply_composer_format(
                                        ComposerFormat::InlineCode,
                                        window,
                                        cx,
                                    );
                                    cx.stop_propagation();
                                }
                            }
                        }))
                        .child(
                            Button::new("attach-media")
                                .outline()
                                .icon(IconName::Plus)
                                .tooltip("Stage files or photos (or Ctrl+V to paste image)")
                                .disabled(shell.active_upload.is_some())
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.pick_files_to_stage(window, cx);
                                })),
                        )
                        .child(
                            div().flex_1().min_w_0().child(
                                Textarea::new(&shell.composer_input).on_paste(
                                    move |item, window, cx| {
                                        shell_for_paste.update(cx, |shell, cx| {
                                            shell.stage_clipboard_item(item, window, cx)
                                        })
                                    },
                                ),
                            ),
                        )
                        .child(
                            Button::new("send-message")
                                .primary()
                                .label(if shell.sending_message || shell.active_upload.is_some() {
                                    "Sending…"
                                } else {
                                    "Send"
                                })
                                .loading(send_disabled)
                                .disabled(send_disabled)
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.send_current_message(window, cx);
                                })),
                        ),
                )
        })
        .into_any_element()
}

pub fn render_workspace(
    shell: &AppShell,
    _window: &mut Window,
    cx: &mut Context<AppShell>,
) -> AnyElement {
    div()
        .size_full()
        .flex()
        .flex_col()
        .child(render_top_bar(shell, cx))
        .child(
            div()
                .flex_1()
                .min_h_0()
                .flex()
                .flex_row()
                .child(render_sidebar(shell, cx))
                .child(render_conversation(shell, cx)),
        )
        .into_any_element()
}
