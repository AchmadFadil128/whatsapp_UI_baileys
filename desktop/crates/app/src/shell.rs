use std::collections::HashMap;
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

use chrono::{DateTime, Local};
use gpui_kit::component::input::{InputEvent, InputState, TextareaState};
use gpui_kit::component::message_scroller::MessageScrollerState;
use gpui_kit::component::{
    ActiveTheme as _, Theme, ThemeMode, VirtualListScrollHandle, WindowExt,
};
use gpui_kit::*;
use tokio::sync::mpsc;
use whatsapp_api::{
    ApiClient, ApiError, AppConfig, Chat, ComposerFormat, Contact, MediaUploadStage, Message,
    MessageType, RealtimeCommand, RealtimeEvent, SignInOutcome, StoredSession,
    WhatsAppConnectionState, apply_composer_format, build_mention_lookup,
    format_message_plain_for_copy, format_message_to_markdown, has_whatsapp_formatting,
    is_regular_chat_id, normalize_server_url, replace_mentions_with_names, should_notify_message,
    spawn_realtime_client,
};

use crate::TogglePrivacyBlur;
use crate::media::{
    MediaEntry, find_existing_cached_media, format_file_size, is_image_file_path,
    open_path_in_windows, save_clipboard_image_temp, save_media_to_cache,
};
use crate::notify;
use crate::runtime::{run_on_tokio, tokio_runtime};
use crate::views;

pub const CHAT_ROW_HEIGHT_PX: f32 = 64.0;
const MAX_AUTO_PREFETCH_IMAGES: usize = 20;

static UPLOAD_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ChatFilterTab {
    #[default]
    All,
    Unread,
    Archived,
}

#[derive(Clone, Debug)]
pub struct ReplyTarget {
    pub message_id: String,
    pub sender_name: SharedString,
    pub preview: SharedString,
}

#[derive(Clone, Debug)]
pub struct StagedAttachment {
    pub id: u64,
    pub path: PathBuf,
    pub file_name: SharedString,
    pub size_label: SharedString,
    pub is_image: bool,
    pub is_temp: bool,
}

#[derive(Clone, Debug)]
pub struct TypingIndicator {
    pub label: SharedString,
    pub generation: u64,
}

#[derive(Clone, Debug)]
pub struct ActiveUpload {
    pub id: String,
    pub file_name: SharedString,
    pub stage_label: SharedString,
    pub progress: f32,
}

#[derive(Clone, Debug)]
pub struct ChatRowItem {
    pub id: String,
    pub element_id: SharedString,
    pub display_name: SharedString,
    pub preview: SharedString,
    pub time_label: SharedString,
    pub unread_count: u32,
    pub unread_label: SharedString,
    pub is_pinned: bool,
    pub is_muted: bool,
    pub is_archived: bool,
    search_haystack: String,
}

#[derive(Clone, Debug)]
pub struct MessageRowItem {
    pub message_id: String,
    pub element_id: SharedString,
    pub from_me: bool,
    pub msg_type: MessageType,
    pub is_starred: bool,
    pub sender_label: Option<SharedString>,
    pub quoted_author: Option<SharedString>,
    pub quoted_text: Option<SharedString>,
    pub media_tag: Option<&'static str>,
    pub file_name: Option<SharedString>,
    pub file_size_label: Option<SharedString>,
    pub mimetype: Option<String>,
    pub body_markdown: SharedString,
    pub copy_text: SharedString,
    pub time_label: SharedString,
    pub tick_label: &'static str,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AppScreen {
    CheckingSession,
    Login,
    TwoFactor,
    WhatsAppUnavailable,
    Workspace,
}

pub struct AppShell {
    pub screen: AppScreen,
    pub config: AppConfig,
    pub client: ApiClient,

    pub server_url_input: Entity<InputState>,
    pub email_input: Entity<InputState>,
    pub password_input: Entity<InputState>,
    pub totp_input: Entity<InputState>,
    pub chat_search_input: Entity<InputState>,
    pub message_search_input: Entity<InputState>,
    pub composer_input: Entity<TextareaState>,
    pub composer_preview_markdown: SharedString,

    pub auth_loading: bool,
    pub auth_error: Option<String>,
    pub use_backup_code: bool,

    pub wa_state: WhatsAppConnectionState,
    pub socket_connected: bool,
    pub status_error: Option<String>,

    pub chats: Vec<Chat>,
    pub contacts: Vec<Contact>,
    pub mention_names: HashMap<String, String>,
    pub chat_rows: Vec<ChatRowItem>,
    pub filtered_chat_indices: Vec<usize>,
    pub chat_item_sizes: Rc<Vec<Size<Pixels>>>,
    pub chat_list_scroll: VirtualListScrollHandle,
    pub chat_filter: ChatFilterTab,

    pub selected_chat_id: Option<String>,
    pub messages: Vec<Message>,
    pub message_rows: Rc<Vec<MessageRowItem>>,
    pub message_scroller: Entity<MessageScrollerState>,

    pub reply_target: Option<ReplyTarget>,
    pub staged_attachments: Vec<StagedAttachment>,
    pub active_upload: Option<ActiveUpload>,
    pub media_cache: HashMap<String, MediaEntry>,

    pub message_search_open: bool,
    pub message_search_results: Vec<Message>,
    pub searching_messages: bool,

    pub loading_chats: bool,
    pub loading_messages: bool,
    pub sending_message: bool,
    pub has_more_messages: bool,
    pub syncing_contacts: bool,
    pub typing_by_chat: HashMap<String, TypingIndicator>,
    pub search_query: String,

    typing_gen_counter: u64,
    outgoing_typing_chat: Option<String>,
    outgoing_typing_gen: u64,
    realtime_tx: Option<mpsc::UnboundedSender<RealtimeCommand>>,
    _realtime_task: Option<Task<()>>,
    _subscriptions: Vec<Subscription>,
}

pub fn format_timestamp(ts: i64) -> String {
    if ts <= 0 {
        return String::new();
    }
    let secs = if ts > 10_000_000_000 { ts / 1000 } else { ts };
    let Some(utc) = DateTime::from_timestamp(secs, 0) else {
        return String::new();
    };
    let local: DateTime<Local> = utc.with_timezone(&Local);
    local.format("%H:%M").to_string()
}

fn collapse_whitespace(input: &str) -> String {
    input.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn resolve_from_msg_or_map<'a>(
    id: &str,
    msg_mentions: Option<&'a HashMap<String, String>>,
    fallback: &'a HashMap<String, String>,
) -> Option<&'a str> {
    msg_mentions
        .and_then(|m| m.get(id))
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| fallback.get(id).map(String::as_str))
}

fn build_chat_row(chat: &Chat, mention_names: &HashMap<String, String>) -> ChatRowItem {
    let raw_name = if chat.name.trim().is_empty() {
        chat.id.as_str()
    } else {
        chat.name.as_str()
    };
    let display_name = collapse_whitespace(raw_name);
    let display_name = if display_name.is_empty() {
        chat.id.clone()
    } else {
        display_name
    };
    let with_mentions = replace_mentions_with_names(&chat.last_message, |id| {
        mention_names.get(id).map(String::as_str)
    });
    let raw_preview = collapse_whitespace(&with_mentions);
    let preview = if raw_preview.is_empty() {
        "No messages yet".to_string()
    } else {
        raw_preview
    };
    let time_label = format_timestamp(chat.last_message_timestamp);
    let unread_label = if chat.unread_count > 99 {
        "99+".to_string()
    } else {
        chat.unread_count.to_string()
    };
    let search_haystack = format!(
        "{}\n{}",
        display_name.to_lowercase(),
        preview.to_lowercase()
    );

    ChatRowItem {
        id: chat.id.clone(),
        element_id: SharedString::from(format!("chat-{}", chat.id)),
        display_name: SharedString::from(display_name),
        preview: SharedString::from(preview),
        time_label: SharedString::from(time_label),
        unread_count: chat.unread_count,
        unread_label: SharedString::from(unread_label),
        is_pinned: chat.is_pinned.unwrap_or(false),
        is_muted: chat.is_muted.unwrap_or(false),
        is_archived: chat.is_archived.unwrap_or(false),
        search_haystack,
    }
}

fn build_message_row(
    msg: &Message,
    is_group: bool,
    mention_names: &HashMap<String, String>,
) -> MessageRowItem {
    let sender_label = if is_group && !msg.from_me {
        msg.sender_name
            .clone()
            .or_else(|| msg.push_name.clone())
            .filter(|s| !s.trim().is_empty())
            .or_else(|| Some(msg.sender_id.clone()))
            .map(SharedString::from)
    } else {
        None
    };

    let (quoted_author, quoted_text) = if let Some(quoted) = msg.quoted_message.as_ref() {
        let author = quoted
            .sender_name
            .clone()
            .unwrap_or_else(|| quoted.sender.clone());
        let raw_q = quoted.text.as_deref().unwrap_or("[Message]");
        let resolved_q = replace_mentions_with_names(raw_q, |id| {
            resolve_from_msg_or_map(id, msg.mentions.as_ref(), mention_names)
        });
        (
            Some(SharedString::from(author)),
            Some(SharedString::from(resolved_q)),
        )
    } else {
        (None, None)
    };

    let file_name = msg
        .media
        .as_ref()
        .and_then(|m| m.file_name.clone())
        .filter(|s| !s.trim().is_empty())
        .map(SharedString::from);
    let file_size_label = msg
        .media
        .as_ref()
        .and_then(|m| m.file_size)
        .filter(|s| *s > 0)
        .map(format_file_size)
        .map(SharedString::from);
    let mimetype = msg.media.as_ref().and_then(|m| m.mimetype.clone());

    let body_text = msg
        .text
        .clone()
        .or_else(|| msg.media.as_ref().and_then(|m| m.caption.clone()))
        .unwrap_or_default();

    let body_markdown = if body_text.is_empty() || msg.r#type == MessageType::Sticker {
        String::new()
    } else {
        format_message_to_markdown(&body_text, msg.mentions.as_ref(), |id| {
            mention_names.get(id).map(String::as_str)
        })
    };
    let copy_text = if body_text.is_empty() {
        String::new()
    } else {
        format_message_plain_for_copy(&body_text, msg.mentions.as_ref(), |id| {
            mention_names.get(id).map(String::as_str)
        })
    };

    let tick_label = if msg.from_me {
        msg.status.map(|s| s.tick_label()).unwrap_or("")
    } else {
        ""
    };

    MessageRowItem {
        message_id: msg.id.clone(),
        element_id: SharedString::from(format!("msg-{}", msg.id)),
        from_me: msg.from_me,
        msg_type: msg.r#type,
        is_starred: msg.is_starred.unwrap_or(false),
        sender_label,
        quoted_author,
        quoted_text,
        media_tag: msg.r#type.media_badge(),
        file_name,
        file_size_label,
        mimetype,
        body_markdown: SharedString::from(body_markdown),
        copy_text: SharedString::from(copy_text),
        time_label: SharedString::from(format_timestamp(msg.timestamp)),
        tick_label,
    }
}

impl AppShell {
    pub fn new(config: AppConfig, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let saved_session = StoredSession::load();
        let initial_url = saved_session
            .as_ref()
            .map(|s| s.server_url.clone())
            .unwrap_or_else(|| config.server_url.clone());

        let client = ApiClient::new(&initial_url)
            .or_else(|_| ApiClient::new(whatsapp_api::DEFAULT_SERVER_URL))
            .expect("default server URL must be valid");
        if let Some(session) = &saved_session {
            client.set_cookie_header(&session.cookie_header);
        }

        let server_url_input = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("https://example.com")
                .default_value(initial_url)
        });
        let email_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("you@example.com"));
        let password_input = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("Password")
                .masked(true)
        });
        let totp_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("6-digit code"));
        let chat_search_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("Search chats…"));
        let message_search_input =
            cx.new(|cx| InputState::new(window, cx).placeholder("Search messages…"));
        let composer_input = cx.new(|cx| {
            TextareaState::new(window, cx)
                .auto_grow(1, 5)
                .soft_wrap(true)
                .submit_on_enter(true)
                .placeholder("Type a message…")
        });

        let message_scroller =
            cx.new(|cx| MessageScrollerState::new(0, cx).with_uniform_item_height(px(72.)));

        let mut subscriptions = Vec::new();

        subscriptions.push(cx.subscribe_in(
            &chat_search_input,
            window,
            |this, state, event, _, cx| {
                if matches!(event, InputEvent::Change) {
                    this.search_query = state.read(cx).value().to_string();
                    this.rebuild_filtered_chats();
                    cx.notify();
                }
            },
        ));

        subscriptions.push(cx.subscribe_in(
            &message_search_input,
            window,
            |this, _, event, window, cx| {
                if matches!(event, InputEvent::PressEnter { .. }) {
                    this.run_message_search(window, cx);
                }
            },
        ));

        subscriptions.push(cx.subscribe_in(
            &composer_input,
            window,
            |this, state, event, window, cx| match event {
                InputEvent::PressEnter { shift: false, .. } => {
                    this.send_current_message(window, cx);
                }
                InputEvent::Change => {
                    let text = state.read(cx).value().to_string();
                    this.update_composer_preview(&text);
                    if text.trim().is_empty() {
                        this.stop_outgoing_typing();
                    } else {
                        this.notify_typing(window, cx);
                    }
                    cx.notify();
                }
                _ => {}
            },
        ));

        subscriptions.push(cx.subscribe_in(
            &password_input,
            window,
            |this, _, event, window, cx| {
                if matches!(event, InputEvent::PressEnter { .. }) {
                    this.submit_login(window, cx);
                }
            },
        ));

        subscriptions.push(cx.subscribe_in(
            &totp_input,
            window,
            |this, _, event, window, cx| {
                if matches!(event, InputEvent::PressEnter { .. }) {
                    this.submit_two_factor(window, cx);
                }
            },
        ));

        let initial_screen = if saved_session.is_some() {
            AppScreen::CheckingSession
        } else {
            AppScreen::Login
        };

        let mut shell = Self {
            screen: initial_screen,
            config,
            client,
            server_url_input,
            email_input,
            password_input,
            totp_input,
            chat_search_input,
            message_search_input,
            composer_input,
            composer_preview_markdown: SharedString::default(),
            auth_loading: false,
            auth_error: None,
            use_backup_code: false,
            wa_state: WhatsAppConnectionState::Disconnected,
            socket_connected: false,
            status_error: None,
            chats: Vec::new(),
            contacts: Vec::new(),
            mention_names: HashMap::new(),
            chat_rows: Vec::new(),
            filtered_chat_indices: Vec::new(),
            chat_item_sizes: Rc::new(Vec::new()),
            chat_list_scroll: VirtualListScrollHandle::new(),
            chat_filter: ChatFilterTab::All,
            selected_chat_id: None,
            messages: Vec::new(),
            message_rows: Rc::new(Vec::new()),
            message_scroller,
            reply_target: None,
            staged_attachments: Vec::new(),
            active_upload: None,
            media_cache: HashMap::new(),
            message_search_open: false,
            message_search_results: Vec::new(),
            searching_messages: false,
            loading_chats: false,
            loading_messages: false,
            sending_message: false,
            has_more_messages: false,
            syncing_contacts: false,
            typing_by_chat: HashMap::new(),
            search_query: String::new(),
            typing_gen_counter: 0,
            outgoing_typing_chat: None,
            outgoing_typing_gen: 0,
            realtime_tx: None,
            _realtime_task: None,
            _subscriptions: subscriptions,
        };

        if saved_session.is_some() {
            shell.verify_initial_session(window, cx);
        }

        shell
    }

    pub fn active_chat(&self) -> Option<&Chat> {
        let id = self.selected_chat_id.as_deref()?;
        self.chats.iter().find(|c| c.id == id)
    }

    pub fn set_chat_filter(&mut self, tab: ChatFilterTab, cx: &mut Context<Self>) {
        if self.chat_filter != tab {
            self.chat_filter = tab;
            self.rebuild_filtered_chats();
            cx.notify();
        }
    }

    fn rebuild_mention_lookup(&mut self) {
        self.mention_names = build_mention_lookup(&self.contacts, &self.chats);
    }

    fn rebuild_chat_cache(&mut self) {
        let mention_names = &self.mention_names;
        self.chat_rows = self
            .chats
            .iter()
            .map(|c| build_chat_row(c, mention_names))
            .collect();
        self.rebuild_filtered_chats();
    }

    fn rebuild_filtered_chats(&mut self) {
        let query = self.search_query.trim().to_lowercase();
        let filter = self.chat_filter;
        self.filtered_chat_indices = self
            .chat_rows
            .iter()
            .enumerate()
            .filter_map(|(idx, row)| {
                let tab_matches = match filter {
                    ChatFilterTab::All => !row.is_archived,
                    ChatFilterTab::Unread => !row.is_archived && row.unread_count > 0,
                    ChatFilterTab::Archived => row.is_archived,
                };
                if !tab_matches {
                    return None;
                }
                if query.is_empty() || row.search_haystack.contains(&query) {
                    Some(idx)
                } else {
                    None
                }
            })
            .collect();
        let row_size = size(px(304.), px(CHAT_ROW_HEIGHT_PX));
        self.chat_item_sizes = Rc::new(vec![row_size; self.filtered_chat_indices.len()]);
    }

    fn rebuild_message_cache(&mut self) {
        let is_group = self.active_chat().is_some_and(|c| c.is_group);
        let mention_names = &self.mention_names;
        let rows: Vec<MessageRowItem> = self
            .messages
            .iter()
            .map(|msg| build_message_row(msg, is_group, mention_names))
            .collect();
        self.message_rows = Rc::new(rows);
    }

    fn reset_message_scroller(&mut self, scroll_to_end: bool, cx: &mut Context<Self>) {
        let count = self.message_rows.len();
        self.message_scroller.update(cx, |scroller, cx| {
            scroller.reset(count, cx);
            if scroll_to_end && count > 0 {
                scroller.scroll_to_end(cx);
            }
        });
    }

    pub fn toggle_theme(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.config.dark_mode = !self.config.dark_mode;
        let next_mode = if self.config.dark_mode {
            ThemeMode::Dark
        } else {
            ThemeMode::Light
        };
        Theme::change(next_mode, Some(window), cx);
        let _ = self.config.save();
        cx.notify();
    }

    pub fn toggle_privacy_blur(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.config.privacy_blur = !self.config.privacy_blur;
        let _ = self.config.save();
        let msg = if self.config.privacy_blur {
            "Privacy blur enabled (Alt+/)"
        } else {
            "Privacy blur disabled (Alt+/)"
        };
        window.push_notification(msg, cx);
        cx.notify();
    }

    pub fn toggle_notifications(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.config.notifications_enabled = !self.config.notifications_enabled;
        let _ = self.config.save();
        let msg = if self.config.notifications_enabled {
            "Desktop notifications enabled"
        } else {
            "Desktop notifications muted"
        };
        window.push_notification(msg, cx);
        cx.notify();
    }

    fn update_composer_preview(&mut self, text: &str) {
        if has_whatsapp_formatting(text) {
            let md = format_message_to_markdown(text, None, |id| {
                self.mention_names.get(id).map(String::as_str)
            });
            self.composer_preview_markdown = SharedString::from(md);
        } else if !self.composer_preview_markdown.is_empty() {
            self.composer_preview_markdown = SharedString::default();
        }
    }

    pub fn apply_composer_format(
        &mut self,
        format: ComposerFormat,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let (current_text, selected_range) = {
            let state = self.composer_input.read(cx);
            (state.value().to_string(), state.selected_range())
        };
        let (next_text, next_range) =
            apply_composer_format(&current_text, selected_range, format);

        self.composer_input.update(cx, |state, cx| {
            state.replace_all(next_text.clone(), window, cx);
            state.set_selected_range(next_range, cx);
            state.focus(window, cx);
        });
        self.update_composer_preview(&next_text);
        if !next_text.trim().is_empty() {
            self.notify_typing(window, cx);
        }
        cx.notify();
    }

    fn notify_typing(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(chat_id) = self.selected_chat_id.clone() else {
            return;
        };
        if !is_regular_chat_id(&chat_id) {
            return;
        }
        if self.outgoing_typing_chat.as_deref() != Some(chat_id.as_str()) {
            self.stop_outgoing_typing();
            if let Some(tx) = &self.realtime_tx {
                let _ = tx.send(RealtimeCommand::TypingStart(chat_id.clone()));
            }
            self.outgoing_typing_chat = Some(chat_id.clone());
        } else if let Some(tx) = &self.realtime_tx {
            let _ = tx.send(RealtimeCommand::TypingStart(chat_id.clone()));
        }

        self.outgoing_typing_gen = self.outgoing_typing_gen.wrapping_add(1);
        let generation = self.outgoing_typing_gen;
        let rx = run_on_tokio(async move {
            tokio::time::sleep(std::time::Duration::from_millis(2500)).await;
        });

        cx.spawn_in(window, async move |this, cx| {
            let _ = rx.await;
            let _ = this.update_in(cx, |shell, _, _| {
                if shell.outgoing_typing_gen == generation
                    && shell.outgoing_typing_chat.as_deref() == Some(chat_id.as_str())
                {
                    shell.stop_outgoing_typing();
                }
            });
        })
        .detach();
    }

    fn stop_outgoing_typing(&mut self) {
        self.outgoing_typing_gen = self.outgoing_typing_gen.wrapping_add(1);
        if let Some(prev_chat) = self.outgoing_typing_chat.take()
            && let Some(tx) = &self.realtime_tx
        {
            let _ = tx.send(RealtimeCommand::TypingStop(prev_chat));
        }
    }

    pub fn sync_contacts(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.syncing_contacts {
            return;
        }
        self.syncing_contacts = true;
        cx.notify();

        let client = self.client.clone();
        let rx = run_on_tokio(async move { client.sync_contacts().await });
        cx.spawn_in(window, async move |this, cx| {
            let res = rx.await;
            let _ = this.update_in(cx, |shell, window, cx| {
                shell.syncing_contacts = false;
                match res {
                    Ok(Ok(stats)) => {
                        window.push_notification(
                            format!(
                                "Contacts synced: {} chats updated, {} new mappings",
                                stats.synced_chats, stats.newly_mapped
                            ),
                            cx,
                        );
                        shell.fetch_chats(cx);
                    }
                    Ok(Err(ApiError::Unauthorized)) => shell.handle_unauthorized(window, cx),
                    Ok(Err(err)) => {
                        window.push_notification(format!("Sync failed: {err}"), cx);
                    }
                    Err(_) => {}
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn toggle_backup_code(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.use_backup_code = !self.use_backup_code;
        self.auth_error = None;
        self.totp_input.update(cx, |state, cx| {
            state.set_value("", window, cx);
        });
        cx.notify();
    }

    pub fn back_to_login(&mut self, cx: &mut Context<Self>) {
        self.screen = AppScreen::Login;
        self.auth_error = None;
        self.auth_loading = false;
        cx.notify();
    }

    fn persist_session(&self) {
        let cookie = self.client.cookie_header();
        if !cookie.is_empty() {
            let session = StoredSession {
                server_url: self.client.base_url(),
                cookie_header: cookie,
            };
            let _ = session.save();
        }
    }

    fn stop_realtime(&mut self) {
        if let Some(tx) = self.realtime_tx.take() {
            let _ = tx.send(RealtimeCommand::Shutdown);
        }
        self._realtime_task = None;
        self.socket_connected = false;
    }

    fn start_realtime(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.stop_realtime();
        let base_url = self.client.base_url();
        let cookie = self.client.cookie_header();
        let (cmd_tx, mut ev_rx) =
            spawn_realtime_client(tokio_runtime().handle(), base_url, cookie);
        self.realtime_tx = Some(cmd_tx);

        let task = cx.spawn_in(window, async move |this, cx| {
            while let Some(event) = ev_rx.recv().await {
                let Ok(_) = this.update_in(cx, |shell, window, cx| {
                    shell.handle_realtime_event(event, window, cx);
                }) else {
                    break;
                };
            }
        });
        self._realtime_task = Some(task);
    }

    fn handle_realtime_event(
        &mut self,
        event: RealtimeEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let mut changed = false;

        match event {
            RealtimeEvent::SocketConnected => {
                if !self.socket_connected {
                    self.socket_connected = true;
                    changed = true;
                }
                if let Some(active_id) = self.selected_chat_id.as_deref()
                    && is_regular_chat_id(active_id)
                    && let Some(tx) = &self.realtime_tx
                {
                    let _ = tx.send(RealtimeCommand::SubscribePresence(active_id.to_string()));
                }
            }
            RealtimeEvent::SocketDisconnected(_) => {
                if self.socket_connected {
                    self.socket_connected = false;
                    changed = true;
                }
            }
            RealtimeEvent::WhatsAppConnection(update) => {
                self.wa_state = update.state;
                self.status_error = update.error;
                if update.state.is_connected() && self.screen == AppScreen::WhatsAppUnavailable {
                    self.screen = AppScreen::Workspace;
                    self.fetch_chats(cx);
                } else if !update.state.is_connected() && self.screen == AppScreen::Workspace {
                    self.screen = AppScreen::WhatsAppUnavailable;
                }
                changed = true;
            }
            RealtimeEvent::MessageReceived(msg) => {
                if !is_regular_chat_id(&msg.chat_id) {
                    return;
                }
                if !msg.from_me {
                    self.typing_by_chat.remove(&msg.chat_id);
                }

                let should_notify = should_notify_message(&msg)
                    && self.config.notifications_enabled
                    && !self
                        .chats
                        .iter()
                        .any(|c| c.id == msg.chat_id && c.is_muted.unwrap_or(false))
                    && (!window.is_window_active()
                        || self.selected_chat_id.as_deref() != Some(msg.chat_id.as_str()));

                if should_notify {
                    if self.config.privacy_blur {
                        notify::show_message_toast("WhatsApp HL", "New message received");
                    } else {
                        let chat_title = self
                            .chats
                            .iter()
                            .find(|c| c.id == msg.chat_id)
                            .map(|c| c.name.trim())
                            .filter(|s| !s.is_empty())
                            .map(str::to_string)
                            .or_else(|| msg.chat_name.clone())
                            .or_else(|| msg.sender_name.clone())
                            .or_else(|| msg.push_name.clone())
                            .unwrap_or_else(|| "WhatsApp".to_string());

                        let raw_body = msg
                            .text
                            .as_deref()
                            .or_else(|| msg.media.as_ref().and_then(|m| m.caption.as_deref()))
                            .or_else(|| msg.r#type.media_badge())
                            .unwrap_or("New message");
                        let with_mentions = replace_mentions_with_names(raw_body, |id| {
                            resolve_from_msg_or_map(id, msg.mentions.as_ref(), &self.mention_names)
                        });
                        let mut clean_body = collapse_whitespace(&with_mentions);
                        if clean_body.chars().count() > 140 {
                            clean_body = clean_body.chars().take(137).collect::<String>() + "…";
                        }
                        if msg.sender_name.as_deref().is_some()
                            && self
                                .chats
                                .iter()
                                .any(|c| c.id == msg.chat_id && c.is_group)
                            && let Some(sender) = msg
                                .sender_name
                                .as_deref()
                                .or(msg.push_name.as_deref())
                                .filter(|s| !s.trim().is_empty())
                        {
                            clean_body = format!("{sender}: {clean_body}");
                        }
                        notify::show_message_toast(&chat_title, &clean_body);
                    }
                }

                if self.selected_chat_id.as_deref() == Some(msg.chat_id.as_str()) {
                    if let Some(existing) = self.messages.iter_mut().find(|m| m.id == msg.id) {
                        *existing = msg.clone();
                        self.rebuild_message_cache();
                        self.reset_message_scroller(false, cx);
                    } else {
                        let is_tail = self
                            .messages
                            .last()
                            .is_none_or(|last| msg.timestamp >= last.timestamp);
                        self.messages.push(msg.clone());
                        if is_tail {
                            self.rebuild_message_cache();
                            self.message_scroller.update(cx, |s, cx| {
                                s.append(1, cx);
                            });
                        } else {
                            self.messages.sort_by_key(|m| m.timestamp);
                            self.rebuild_message_cache();
                            self.reset_message_scroller(false, cx);
                        }
                    }
                    if matches!(msg.r#type, MessageType::Image | MessageType::Sticker) {
                        let mimetype = msg.media.as_ref().and_then(|m| m.mimetype.clone());
                        let file_name = msg.media.as_ref().and_then(|m| m.file_name.clone());
                        self.ensure_media_loaded(
                            msg.id.clone(),
                            mimetype,
                            file_name,
                            false,
                            window,
                            cx,
                        );
                    }
                    // Always keep Read Receipts OFF on desktop (clear only local unread count)
                }
                self.bump_chat_from_message(&msg);
                changed = true;
            }
            RealtimeEvent::MessageUpdated(ev) => {
                if !is_regular_chat_id(&ev.chat_id) {
                    return;
                }
                if self.selected_chat_id.as_deref() == Some(ev.chat_id.as_str())
                    && let Some(msg) = self.messages.iter_mut().find(|m| m.id == ev.message_id)
                {
                    msg.status = Some(ev.status);
                    if let Some(starred) = ev.is_starred {
                        msg.is_starred = Some(starred);
                    }
                    self.rebuild_message_cache();
                    changed = true;
                }
            }
            RealtimeEvent::MessageDeleted {
                message_id,
                chat_id,
            } => {
                if !is_regular_chat_id(&chat_id) {
                    return;
                }
                if self.selected_chat_id.as_deref() == Some(chat_id.as_str()) {
                    let prev_len = self.messages.len();
                    self.messages.retain(|m| m.id != message_id);
                    if self.messages.len() != prev_len {
                        self.rebuild_message_cache();
                        self.reset_message_scroller(false, cx);
                        changed = true;
                    }
                }
            }
            RealtimeEvent::ChatUpdated(updated) => {
                if !is_regular_chat_id(&updated.id) {
                    return;
                }
                self.upsert_chat(updated);
                changed = true;
            }
            RealtimeEvent::ChatDeleted { chat_id } => {
                if !is_regular_chat_id(&chat_id) {
                    return;
                }
                let prev_len = self.chats.len();
                self.chats.retain(|c| c.id != chat_id);
                if self.chats.len() != prev_len {
                    self.rebuild_chat_cache();
                    changed = true;
                }
                if self.selected_chat_id.as_deref() == Some(chat_id.as_str()) {
                    self.selected_chat_id = None;
                    self.messages.clear();
                    self.reply_target = None;
                    self.rebuild_message_cache();
                    self.reset_message_scroller(false, cx);
                    changed = true;
                }
            }
            RealtimeEvent::TypingUpdated(ev) => {
                if !is_regular_chat_id(&ev.chat_id) {
                    return;
                }
                if ev.is_typing {
                    let is_group = self
                        .chats
                        .iter()
                        .find(|c| c.id == ev.chat_id)
                        .is_some_and(|c| c.is_group);
                    let label: SharedString = if is_group {
                        let sender_raw = ev.sender_id.split('@').next().unwrap_or(&ev.sender_id);
                        let sender_key = sender_raw.split(':').next().unwrap_or(sender_raw);
                        let display = ev
                            .sender_name
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .or_else(|| self.mention_names.get(sender_key).map(String::as_str))
                            .unwrap_or(sender_key);
                        if display.is_empty() {
                            "typing…".into()
                        } else {
                            format!("{display} is typing…").into()
                        }
                    } else {
                        "typing…".into()
                    };

                    self.typing_gen_counter = self.typing_gen_counter.wrapping_add(1);
                    let generation = self.typing_gen_counter;
                    self.typing_by_chat.insert(
                        ev.chat_id.clone(),
                        TypingIndicator { label, generation },
                    );

                    let chat_id_for_timeout = ev.chat_id.clone();
                    let rx = run_on_tokio(async move {
                        tokio::time::sleep(std::time::Duration::from_secs(12)).await;
                    });
                    cx.spawn_in(window, async move |this, cx| {
                        let _ = rx.await;
                        let _ = this.update_in(cx, |shell, _, cx| {
                            if shell
                                .typing_by_chat
                                .get(&chat_id_for_timeout)
                                .is_some_and(|t| t.generation == generation)
                            {
                                shell.typing_by_chat.remove(&chat_id_for_timeout);
                                cx.notify();
                            }
                        });
                    })
                    .detach();
                    changed = true;
                } else if self.typing_by_chat.remove(&ev.chat_id).is_some() {
                    changed = true;
                }
            }
            RealtimeEvent::HistorySynced { .. } => {
                self.fetch_chats(cx);
                changed = true;
            }
            RealtimeEvent::MediaUploadProgress(ev) => {
                if let Some(upload) = self.active_upload.as_mut()
                    && upload.id == ev.upload_id
                {
                    upload.stage_label = match ev.stage {
                        MediaUploadStage::UploadingToServer => "Uploading to server…".into(),
                        MediaUploadStage::UploadingToWhatsapp => ev
                            .detail
                            .clone()
                            .unwrap_or_else(|| "Sending to WhatsApp…".to_string())
                            .into(),
                        MediaUploadStage::Completed => "Sent".into(),
                        MediaUploadStage::Failed => ev
                            .error
                            .clone()
                            .unwrap_or_else(|| "Upload failed".to_string())
                            .into(),
                    };
                    upload.progress = f32::from(ev.progress).clamp(0.0, 100.0);
                    changed = true;
                }
            }
        }

        if changed {
            cx.notify();
        }
    }

    fn bump_chat_from_message(&mut self, msg: &Message) {
        if !is_regular_chat_id(&msg.chat_id) {
            return;
        }
        let raw_preview = msg
            .text
            .clone()
            .or_else(|| msg.media.as_ref().and_then(|m| m.caption.clone()))
            .or_else(|| msg.r#type.media_badge().map(str::to_string))
            .unwrap_or_default();
        let preview = replace_mentions_with_names(&raw_preview, |id| {
            resolve_from_msg_or_map(id, msg.mentions.as_ref(), &self.mention_names)
        });

        if let Some(chat) = self.chats.iter_mut().find(|c| c.id == msg.chat_id) {
            if msg.timestamp >= chat.last_message_timestamp {
                chat.last_message = preview;
                chat.last_message_timestamp = msg.timestamp;
            }
            if !msg.from_me && self.selected_chat_id.as_deref() != Some(msg.chat_id.as_str()) {
                chat.unread_count = chat.unread_count.saturating_add(1);
            }
        }
        self.sort_chats();
        self.rebuild_chat_cache();
    }

    fn upsert_chat(&mut self, updated: Chat) {
        if !is_regular_chat_id(&updated.id) {
            return;
        }
        if !updated.is_group {
            let name = updated.name.trim();
            if !name.is_empty() {
                let raw_key = updated.id.split('@').next().unwrap_or(&updated.id);
                let user_key = raw_key.split(':').next().unwrap_or(raw_key);
                if user_key != name {
                    self.mention_names
                        .entry(user_key.to_string())
                        .or_insert_with(|| name.to_string());
                }
            }
        }
        if let Some(existing) = self.chats.iter_mut().find(|c| c.id == updated.id) {
            *existing = updated;
        } else {
            self.chats.push(updated);
        }
        self.sort_chats();
        self.rebuild_chat_cache();
    }

    fn sort_chats(&mut self) {
        self.chats.sort_by(|a, b| {
            let a_pin = a.is_pinned.unwrap_or(false);
            let b_pin = b.is_pinned.unwrap_or(false);
            b_pin
                .cmp(&a_pin)
                .then_with(|| b.last_message_timestamp.cmp(&a.last_message_timestamp))
        });
    }

    fn verify_initial_session(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let client = self.client.clone();
        let rx = run_on_tokio(async move { client.check_session().await });

        cx.spawn_in(window, async move |this, cx| {
            let result = rx.await;
            let _ = this.update_in(cx, |shell, window, cx| match result {
                Ok(Ok(true)) => {
                    shell.on_authenticated(window, cx);
                }
                _ => {
                    shell.client.clear_cookies();
                    let _ = StoredSession::clear();
                    shell.screen = AppScreen::Login;
                    cx.notify();
                }
            });
        })
        .detach();
    }

    pub fn submit_login(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.auth_loading {
            return;
        }

        let raw_url = self.server_url_input.read(cx).value().to_string();
        let normalized_url = normalize_server_url(&raw_url);
        let email = self.email_input.read(cx).value().to_string();
        let password = self.password_input.read(cx).value().to_string();

        if email.trim().is_empty() || password.is_empty() {
            self.auth_error = Some("Email and password are required.".to_string());
            cx.notify();
            return;
        }

        if let Err(err) = self.client.set_base_url(&normalized_url) {
            self.auth_error = Some(err.to_string());
            cx.notify();
            return;
        }

        self.config.server_url = normalized_url;
        let _ = self.config.save();

        self.auth_loading = true;
        self.auth_error = None;
        cx.notify();

        let client = self.client.clone();
        let rx = run_on_tokio(async move { client.sign_in_email(&email, &password).await });

        cx.spawn_in(window, async move |this, cx| {
            let outcome = rx.await;
            let _ = this.update_in(cx, |shell, window, cx| {
                shell.auth_loading = false;
                match outcome {
                    Ok(Ok(SignInOutcome::Authenticated)) => {
                        shell.password_input.update(cx, |s, cx| s.set_value("", window, cx));
                        shell.persist_session();
                        shell.on_authenticated(window, cx);
                    }
                    Ok(Ok(SignInOutcome::TwoFactorRequired)) => {
                        shell.password_input.update(cx, |s, cx| s.set_value("", window, cx));
                        shell.screen = AppScreen::TwoFactor;
                        shell.auth_error = None;
                    }
                    Ok(Err(err)) => {
                        shell.auth_error = Some(err.to_string());
                    }
                    Err(_) => {
                        shell.auth_error = Some("Background request cancelled.".to_string());
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn submit_two_factor(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.auth_loading {
            return;
        }

        let code = self.totp_input.read(cx).value().trim().to_string();
        if code.is_empty() {
            self.auth_error = Some("Enter your verification code.".to_string());
            cx.notify();
            return;
        }

        self.auth_loading = true;
        self.auth_error = None;
        cx.notify();

        let client = self.client.clone();
        let is_backup = self.use_backup_code;
        let rx = run_on_tokio(async move {
            if is_backup {
                client.verify_backup_code(&code).await
            } else {
                client.verify_totp(&code, true).await
            }
        });

        cx.spawn_in(window, async move |this, cx| {
            let res = rx.await;
            let _ = this.update_in(cx, |shell, window, cx| {
                shell.auth_loading = false;
                match res {
                    Ok(Ok(())) => {
                        shell.totp_input.update(cx, |s, cx| s.set_value("", window, cx));
                        shell.persist_session();
                        shell.on_authenticated(window, cx);
                    }
                    Ok(Err(err)) => {
                        shell.auth_error = Some(err.to_string());
                    }
                    Err(_) => {
                        shell.auth_error = Some("Verification cancelled.".to_string());
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn on_authenticated(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.auth_error = None;
        self.start_realtime(window, cx);
        self.refresh_status_and_chats(window, cx);
    }

    pub fn refresh_status_and_chats(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.loading_chats = true;
        cx.notify();

        let client = self.client.clone();
        let rx = run_on_tokio(async move {
            let status = client.get_whatsapp_status().await?;
            let (chats, contacts) = if status.state.is_connected() {
                let (chats_res, contacts_res) =
                    tokio::join!(client.get_chats(), client.get_contacts());
                let chats = chats_res?;
                let contacts = match contacts_res {
                    Ok(c) => c,
                    Err(err) => {
                        tracing::warn!("Failed to fetch contacts: {err}");
                        Vec::new()
                    }
                };
                (chats, contacts)
            } else {
                (Vec::new(), Vec::new())
            };
            Ok::<_, ApiError>((status, chats, contacts))
        });

        cx.spawn_in(window, async move |this, cx| {
            let res = rx.await;
            let _ = this.update_in(cx, |shell, window, cx| {
                shell.loading_chats = false;
                match res {
                    Ok(Ok((status, mut chats, contacts))) => {
                        shell.wa_state = status.state;
                        shell.status_error = None;
                        if status.state.is_connected() {
                            chats.retain(|c| is_regular_chat_id(&c.id));
                            tracing::info!(
                                "Loaded {} chats and {} contacts",
                                chats.len(),
                                contacts.len()
                            );
                            shell.screen = AppScreen::Workspace;
                            shell.chats = chats;
                            shell.contacts = contacts;
                            shell.rebuild_mention_lookup();
                            shell.sort_chats();
                            shell.rebuild_chat_cache();
                            if !shell.messages.is_empty() {
                                shell.rebuild_message_cache();
                                shell.reset_message_scroller(false, cx);
                            }
                            let client_for_presence = shell.client.clone();
                            let _ = run_on_tokio(async move {
                                let _ = client_for_presence.set_presence(false).await;
                            });
                        } else {
                            shell.screen = AppScreen::WhatsAppUnavailable;
                        }
                    }
                    Ok(Err(ApiError::Unauthorized)) => {
                        shell.handle_unauthorized(window, cx);
                    }
                    Ok(Err(err)) => {
                        shell.screen = AppScreen::WhatsAppUnavailable;
                        shell.status_error = Some(err.to_string());
                    }
                    Err(_) => {}
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn fetch_chats(&mut self, cx: &mut Context<Self>) {
        self.loading_chats = true;
        let client = self.client.clone();
        let rx = run_on_tokio(async move {
            let (chats_res, contacts_res) = tokio::join!(client.get_chats(), client.get_contacts());
            (chats_res, contacts_res)
        });

        cx.spawn(async move |this, cx| {
            let res = rx.await;
            let _ = this.update(cx, |shell, cx| {
                shell.loading_chats = false;
                if let Ok((Ok(mut chats), contacts_res)) = res {
                    if let Ok(contacts) = contacts_res {
                        shell.contacts = contacts;
                    }
                    chats.retain(|c| is_regular_chat_id(&c.id));
                    tracing::info!(
                        "Loaded {} chats and {} contacts",
                        chats.len(),
                        shell.contacts.len()
                    );
                    shell.chats = chats;
                    shell.rebuild_mention_lookup();
                    shell.sort_chats();
                    shell.rebuild_chat_cache();
                    if !shell.messages.is_empty() {
                        shell.rebuild_message_cache();
                        shell.reset_message_scroller(false, cx);
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn select_chat(&mut self, chat_id: String, window: &mut Window, cx: &mut Context<Self>) {
        if !is_regular_chat_id(&chat_id) {
            return;
        }
        self.stop_outgoing_typing();
        self.selected_chat_id = Some(chat_id.clone());
        self.reply_target = None;
        self.messages.clear();
        self.rebuild_message_cache();
        self.reset_message_scroller(false, cx);
        self.loading_messages = true;
        self.has_more_messages = false;

        if let Some(chat) = self.chats.iter_mut().find(|c| c.id == chat_id)
            && chat.unread_count > 0
        {
            chat.unread_count = 0;
            self.rebuild_chat_cache();
        }
        // Always keep Read Receipts OFF (do not send MarkRead to WhatsApp),
        // but subscribe to presence so typing indicators sync in real time.
        if let Some(tx) = &self.realtime_tx {
            let _ = tx.send(RealtimeCommand::SubscribePresence(chat_id.clone()));
        }

        cx.notify();

        let client = self.client.clone();
        let requested_id = chat_id.clone();
        let rx = run_on_tokio(async move { client.get_messages(&requested_id, 50, None).await });

        cx.spawn_in(window, async move |this, cx| {
            let res = rx.await;
            let _ = this.update_in(cx, |shell, window, cx| {
                if shell.selected_chat_id.as_deref() != Some(chat_id.as_str()) {
                    return;
                }
                shell.loading_messages = false;
                match res {
                    Ok(Ok(mut msgs)) => {
                        msgs.sort_by_key(|m| m.timestamp);
                        shell.has_more_messages = msgs.len() >= 50;
                        shell.messages = msgs;
                        shell.rebuild_message_cache();
                        shell.reset_message_scroller(true, cx);
                        shell.prefetch_recent_images(window, cx);
                    }
                    Ok(Err(ApiError::Unauthorized)) => shell.handle_unauthorized(window, cx),
                    Ok(Err(err)) => {
                        window.push_notification(
                            format!("Failed to load messages: {err}"),
                            cx,
                        );
                    }
                    Err(_) => {}
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn prefetch_recent_images(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let targets: Vec<(String, Option<String>, Option<String>)> = self
            .messages
            .iter()
            .rev()
            .filter(|m| matches!(m.r#type, MessageType::Image | MessageType::Sticker))
            .take(MAX_AUTO_PREFETCH_IMAGES)
            .map(|m| {
                (
                    m.id.clone(),
                    m.media.as_ref().and_then(|r| r.mimetype.clone()),
                    m.media.as_ref().and_then(|r| r.file_name.clone()),
                )
            })
            .collect();

        for (id, mime, name) in targets {
            self.ensure_media_loaded(id, mime, name, false, window, cx);
        }
    }

    pub fn ensure_media_loaded(
        &mut self,
        message_id: String,
        mimetype: Option<String>,
        file_name: Option<String>,
        open_after_download: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match self.media_cache.get(&message_id) {
            Some(MediaEntry::Ready(path)) => {
                if open_after_download {
                    let _ = open_path_in_windows(path);
                }
                return;
            }
            Some(MediaEntry::Loading) => return,
            _ => {}
        }

        if let Some(existing_path) = find_existing_cached_media(&message_id) {
            if open_after_download {
                let _ = open_path_in_windows(&existing_path);
            }
            self.media_cache
                .insert(message_id, MediaEntry::Ready(existing_path));
            cx.notify();
            return;
        }

        self.media_cache
            .insert(message_id.clone(), MediaEntry::Loading);
        cx.notify();

        let client = self.client.clone();
        let msg_id_for_req = message_id.clone();
        let rx = run_on_tokio(async move { client.download_media(&msg_id_for_req).await });

        cx.spawn_in(window, async move |this, cx| {
            let res = rx.await;
            let _ = this.update_in(cx, |shell, window, cx| {
                match res {
                    Ok(Ok(media)) => {
                        let effective_mime = if media.content_type.is_empty() {
                            mimetype.unwrap_or_else(|| "application/octet-stream".to_string())
                        } else {
                            media.content_type
                        };
                        match save_media_to_cache(
                            &message_id,
                            &media.bytes,
                            &effective_mime,
                            file_name.as_deref(),
                        ) {
                            Ok(path) => {
                                if open_after_download && let Err(err) = open_path_in_windows(&path)
                                {
                                    window.push_notification(
                                        format!("Downloaded, failed to open: {err}"),
                                        cx,
                                    );
                                }
                                shell.media_cache.insert(message_id.clone(), MediaEntry::Ready(path));
                            }
                            Err(err) => {
                                shell
                                    .media_cache
                                    .insert(message_id.clone(), MediaEntry::Failed(err.to_string()));
                            }
                        }
                    }
                    Ok(Err(ApiError::Unauthorized)) => shell.handle_unauthorized(window, cx),
                    Ok(Err(err)) => {
                        if open_after_download {
                            window.push_notification(format!("Download failed: {err}"), cx);
                        }
                        shell
                            .media_cache
                            .insert(message_id.clone(), MediaEntry::Failed(err.to_string()));
                    }
                    Err(_) => {
                        shell
                            .media_cache
                            .insert(message_id.clone(), MediaEntry::Failed("Cancelled".to_string()));
                    }
                }
                if let Some(ix) = shell.messages.iter().position(|m| m.id == message_id) {
                    shell.message_scroller.update(cx, |s, cx| {
                        s.remeasure_items(ix..ix + 1, cx);
                    });
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn open_path(&self, path: &PathBuf, window: &mut Window, cx: &mut Context<Self>) {
        if let Err(err) = open_path_in_windows(path) {
            window.push_notification(format!("Unable to open file: {err}"), cx);
        }
    }

    pub fn load_older_messages(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.loading_messages {
            return;
        }
        let Some(chat_id) = self.selected_chat_id.clone() else {
            return;
        };
        let Some(earliest_ts) = self.messages.first().map(|m| m.timestamp) else {
            return;
        };

        self.loading_messages = true;
        cx.notify();

        let client = self.client.clone();
        let requested_id = chat_id.clone();
        let rx = run_on_tokio(async move {
            client
                .get_messages(&requested_id, 50, Some(earliest_ts))
                .await
        });

        cx.spawn_in(window, async move |this, cx| {
            let res = rx.await;
            let _ = this.update_in(cx, |shell, window, cx| {
                if shell.selected_chat_id.as_deref() != Some(chat_id.as_str()) {
                    return;
                }
                shell.loading_messages = false;
                match res {
                    Ok(Ok(older)) => {
                        shell.has_more_messages = older.len() >= 50;
                        let mut incoming: Vec<Message> = older
                            .into_iter()
                            .filter(|msg| !shell.messages.iter().any(|m| m.id == msg.id))
                            .collect();
                        if !incoming.is_empty() {
                            incoming.sort_by_key(|m| m.timestamp);
                            let added = incoming.len();
                            let all_strictly_older = incoming
                                .last()
                                .is_some_and(|last| last.timestamp <= earliest_ts);
                            if all_strictly_older {
                                incoming.extend(std::mem::take(&mut shell.messages));
                                shell.messages = incoming;
                                shell.rebuild_message_cache();
                                shell.message_scroller.update(cx, |s, cx| {
                                    s.prepend(added, cx);
                                });
                            } else {
                                shell.messages.extend(incoming);
                                shell.messages.sort_by_key(|m| m.timestamp);
                                shell.rebuild_message_cache();
                                shell.reset_message_scroller(false, cx);
                            }
                            shell.prefetch_recent_images(window, cx);
                        }
                    }
                    Ok(Err(ApiError::Unauthorized)) => shell.handle_unauthorized(window, cx),
                    Ok(Err(err)) => {
                        window.push_notification(
                            format!("Failed to load older messages: {err}"),
                            cx,
                        );
                    }
                    Err(_) => {}
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn set_reply_target(&mut self, message_id: &str, cx: &mut Context<Self>) {
        let Some(msg) = self.messages.iter().find(|m| m.id == message_id) else {
            return;
        };
        let sender_name = if msg.from_me {
            "You".to_string()
        } else {
            msg.sender_name
                .clone()
                .or_else(|| msg.push_name.clone())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| msg.sender_id.clone())
        };
        let raw_preview = msg
            .text
            .clone()
            .or_else(|| msg.media.as_ref().and_then(|m| m.caption.clone()))
            .or_else(|| msg.r#type.media_badge().map(str::to_string))
            .unwrap_or_else(|| "[Message]".to_string());
        let preview = replace_mentions_with_names(&raw_preview, |id| {
            resolve_from_msg_or_map(id, msg.mentions.as_ref(), &self.mention_names)
        });

        self.reply_target = Some(ReplyTarget {
            message_id: msg.id.clone(),
            sender_name: SharedString::from(sender_name),
            preview: SharedString::from(preview),
        });
        cx.notify();
    }

    pub fn clear_reply_target(&mut self, cx: &mut Context<Self>) {
        self.reply_target = None;
        cx.notify();
    }

    fn stage_file_path(&mut self, path: PathBuf, is_temp: bool) -> bool {
        let Ok(meta) = std::fs::metadata(&path) else {
            return false;
        };
        if !meta.is_file() || meta.len() == 0 {
            return false;
        }
        let id = UPLOAD_COUNTER.fetch_add(1, Ordering::Relaxed);
        let file_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("attachment")
            .to_string();
        let file_size = meta.len();
        let size_label = format_file_size(file_size);
        let is_image = is_image_file_path(&path);

        self.staged_attachments.push(StagedAttachment {
            id,
            path,
            file_name: SharedString::from(file_name),
            size_label: SharedString::from(size_label),
            is_image,
            is_temp,
        });
        true
    }

    pub fn stage_clipboard_item(
        &mut self,
        item: &ClipboardItem,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        if self.selected_chat_id.is_none() || self.active_upload.is_some() {
            return false;
        }
        let mut staged_any = false;
        for entry in item.entries() {
            match entry {
                ClipboardEntry::Image(img) => {
                    let temp_id = UPLOAD_COUNTER.fetch_add(1, Ordering::Relaxed);
                    match save_clipboard_image_temp(temp_id, img.format(), img.bytes()) {
                        Ok(path) => {
                            if self.stage_file_path(path, true) {
                                staged_any = true;
                            }
                        }
                        Err(err) => {
                            window.push_notification(
                                format!("Failed to read clipboard image: {err}"),
                                cx,
                            );
                        }
                    }
                }
                ClipboardEntry::ExternalPaths(external) => {
                    for path in external.paths() {
                        if self.stage_file_path(path.clone(), false) {
                            staged_any = true;
                        }
                    }
                }
                ClipboardEntry::String(_) => {}
            }
        }
        if staged_any {
            cx.notify();
        }
        staged_any
    }

    pub fn remove_staged_attachment(&mut self, id: u64, cx: &mut Context<Self>) {
        if let Some(pos) = self.staged_attachments.iter().position(|a| a.id == id) {
            let removed = self.staged_attachments.remove(pos);
            if removed.is_temp {
                let _ = std::fs::remove_file(&removed.path);
            }
            cx.notify();
        }
    }

    pub fn clear_staged_attachments(&mut self, cx: &mut Context<Self>) {
        for att in self.staged_attachments.drain(..) {
            if att.is_temp {
                let _ = std::fs::remove_file(&att.path);
            }
        }
        cx.notify();
    }

    pub fn pick_files_to_stage(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.active_upload.is_some() || self.selected_chat_id.is_none() {
            return;
        }

        let rx = run_on_tokio(async move {
            tokio::task::spawn_blocking(|| {
                rfd::FileDialog::new()
                    .set_title("Select files or photos to stage")
                    .add_filter("All Files", &["*"])
                    .add_filter("Images", &["png", "jpg", "jpeg", "webp", "gif"])
                    .add_filter("Videos", &["mp4", "mov", "webm", "mkv"])
                    .add_filter("Audio", &["ogg", "mp3", "wav", "m4a", "opus"])
                    .add_filter(
                        "Documents",
                        &["pdf", "doc", "docx", "xls", "xlsx", "txt", "zip"],
                    )
                    .pick_files()
            })
            .await
            .ok()
            .flatten()
        });

        cx.spawn_in(window, async move |this, cx| {
            let Ok(Some(paths)) = rx.await else {
                return;
            };

            let _ = this.update_in(cx, |shell, _, cx| {
                let mut staged = 0usize;
                for path in paths {
                    if shell.stage_file_path(path, false) {
                        staged += 1;
                    }
                }
                if staged > 0 {
                    cx.notify();
                }
            });
        })
        .detach();
    }

    pub fn send_current_message(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.sending_message || self.active_upload.is_some() {
            return;
        }
        let Some(chat_id) = self.selected_chat_id.clone() else {
            return;
        };

        let text = self.composer_input.read(cx).value().trim().to_string();

        if !self.staged_attachments.is_empty() {
            self.stop_outgoing_typing();
            let queue = std::mem::take(&mut self.staged_attachments);
            let caption = if text.is_empty() {
                None
            } else {
                self.composer_input
                    .update(cx, |state, cx| state.set_value("", window, cx));
                self.composer_preview_markdown = SharedString::default();
                Some(text)
            };
            let reply_to = self.reply_target.take().map(|r| r.message_id);
            self.start_staged_uploads(chat_id, queue, caption, reply_to, window, cx);
            return;
        }

        if text.is_empty() {
            return;
        }

        self.stop_outgoing_typing();
        let reply_to = self.reply_target.take().map(|r| r.message_id);
        self.composer_input
            .update(cx, |state, cx| state.set_value("", window, cx));
        self.composer_preview_markdown = SharedString::default();
        self.sending_message = true;
        cx.notify();

        let client = self.client.clone();
        let target_chat = chat_id.clone();
        let rx = run_on_tokio(async move {
            client.send_message(&target_chat, &text, reply_to).await
        });

        cx.spawn_in(window, async move |this, cx| {
            let res = rx.await;
            let _ = this.update_in(cx, |shell, window, cx| {
                shell.sending_message = false;
                match res {
                    Ok(Ok(sent_msg)) => {
                        if shell.selected_chat_id.as_deref() == Some(chat_id.as_str())
                            && !shell.messages.iter().any(|m| m.id == sent_msg.id)
                        {
                            let is_tail = shell
                                .messages
                                .last()
                                .is_none_or(|last| sent_msg.timestamp >= last.timestamp);
                            shell.messages.push(sent_msg.clone());
                            if is_tail {
                                shell.rebuild_message_cache();
                                shell.message_scroller.update(cx, |s, cx| {
                                    s.append(1, cx);
                                });
                            } else {
                                shell.messages.sort_by_key(|m| m.timestamp);
                                shell.rebuild_message_cache();
                                shell.reset_message_scroller(false, cx);
                            }
                        }
                        shell.bump_chat_from_message(&sent_msg);
                    }
                    Ok(Err(ApiError::Unauthorized)) => shell.handle_unauthorized(window, cx),
                    Ok(Err(err)) => {
                        window.push_notification(format!("Send failed: {err}"), cx);
                    }
                    Err(_) => {}
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn start_staged_uploads(
        &mut self,
        chat_id: String,
        mut remaining: Vec<StagedAttachment>,
        first_caption: Option<String>,
        first_reply_to: Option<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if remaining.is_empty() {
            self.active_upload = None;
            cx.notify();
            return;
        }

        let current = remaining.remove(0);
        let upload_id = format!("up-{}", UPLOAD_COUNTER.fetch_add(1, Ordering::Relaxed));

        self.active_upload = Some(ActiveUpload {
            id: upload_id.clone(),
            file_name: current.file_name.clone(),
            stage_label: "Uploading to server…".into(),
            progress: 10.0,
        });
        cx.notify();

        let client = self.client.clone();
        let target_chat = chat_id.clone();
        let uid = upload_id.clone();
        let path_to_send = current.path.clone();
        let is_temp = current.is_temp;
        let (prog_tx, mut prog_rx) = mpsc::unbounded_channel::<(f32, String)>();

        let uid_for_prog = upload_id.clone();
        cx.spawn_in(window, async move |this, cx| {
            while let Some((pct, label)) = prog_rx.recv().await {
                let Ok(_) = this.update_in(cx, |shell, _, cx| {
                    if let Some(u) = shell.active_upload.as_mut()
                        && u.id == uid_for_prog
                    {
                        u.progress = pct;
                        u.stage_label = SharedString::from(label);
                        cx.notify();
                    }
                }) else {
                    break;
                };
            }
        })
        .detach();

        let rx = run_on_tokio(async move {
            client
                .send_media_message(
                    &target_chat,
                    &path_to_send,
                    first_caption,
                    first_reply_to,
                    Some(uid),
                    Some(prog_tx),
                )
                .await
        });

        let path_cleanup = current.path;
        cx.spawn_in(window, async move |this, cx| {
            let res = rx.await;
            if is_temp {
                let _ = std::fs::remove_file(&path_cleanup);
            }
            let _ = this.update_in(cx, |shell, window, cx| {
                if shell
                    .active_upload
                    .as_ref()
                    .is_some_and(|u| u.id == upload_id)
                {
                    shell.active_upload = None;
                }
                match res {
                    Ok(Ok(sent_msg)) => {
                        if shell.selected_chat_id.as_deref() == Some(chat_id.as_str())
                            && !shell.messages.iter().any(|m| m.id == sent_msg.id)
                        {
                            let is_tail = shell
                                .messages
                                .last()
                                .is_none_or(|last| sent_msg.timestamp >= last.timestamp);
                            shell.messages.push(sent_msg.clone());
                            if is_tail {
                                shell.rebuild_message_cache();
                                shell.message_scroller.update(cx, |s, cx| {
                                    s.append(1, cx);
                                });
                            } else {
                                shell.messages.sort_by_key(|m| m.timestamp);
                                shell.rebuild_message_cache();
                                shell.reset_message_scroller(false, cx);
                            }
                            if matches!(sent_msg.r#type, MessageType::Image | MessageType::Sticker) {
                                let mime = sent_msg.media.as_ref().and_then(|m| m.mimetype.clone());
                                let name = sent_msg.media.as_ref().and_then(|m| m.file_name.clone());
                                shell.ensure_media_loaded(
                                    sent_msg.id.clone(),
                                    mime,
                                    name,
                                    false,
                                    window,
                                    cx,
                                );
                            }
                        }
                        shell.bump_chat_from_message(&sent_msg);
                        if !remaining.is_empty() {
                            shell.start_staged_uploads(chat_id, remaining, None, None, window, cx);
                        }
                    }
                    Ok(Err(ApiError::Unauthorized)) => {
                        for rem in remaining {
                            if rem.is_temp {
                                let _ = std::fs::remove_file(&rem.path);
                            }
                        }
                        shell.handle_unauthorized(window, cx);
                    }
                    Ok(Err(err)) => {
                        // Put remaining items back in staging so user can retry without losing them
                        for rem in remaining.into_iter().rev() {
                            shell.staged_attachments.insert(0, rem);
                        }
                        window.push_notification(format!("Media upload failed: {err}"), cx);
                    }
                    Err(_) => {}
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn toggle_pin_active_chat(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(chat) = self.active_chat().cloned() else {
            return;
        };
        let next = !chat.is_pinned.unwrap_or(false);
        self.set_chat_pinned(chat.id, next, window, cx);
    }

    pub fn set_chat_pinned(
        &mut self,
        chat_id: String,
        is_pinned: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let prev_pinned = self
            .chats
            .iter()
            .find(|c| c.id == chat_id)
            .and_then(|c| c.is_pinned);
        if let Some(c) = self.chats.iter_mut().find(|c| c.id == chat_id) {
            c.is_pinned = Some(is_pinned);
        }
        self.sort_chats();
        self.rebuild_chat_cache();
        cx.notify();

        let client = self.client.clone();
        let id_for_req = chat_id.clone();
        let rx = run_on_tokio(async move { client.pin_chat(&id_for_req, is_pinned).await });
        cx.spawn_in(window, async move |this, cx| {
            let res = rx.await;
            let _ = this.update_in(cx, |shell, window, cx| match res {
                Ok(Ok(())) => {
                    window.push_notification(
                        if is_pinned {
                            "Chat pinned"
                        } else {
                            "Chat unpinned"
                        },
                        cx,
                    );
                }
                Ok(Err(ApiError::Unauthorized)) => shell.handle_unauthorized(window, cx),
                Ok(Err(err)) => {
                    if let Some(c) = shell.chats.iter_mut().find(|c| c.id == chat_id) {
                        c.is_pinned = prev_pinned;
                    }
                    shell.sort_chats();
                    shell.rebuild_chat_cache();
                    cx.notify();
                    window.push_notification(format!("Pin update failed: {err}"), cx);
                }
                Err(_) => {}
            });
        })
        .detach();
    }

    pub fn set_chat_muted(
        &mut self,
        chat_id: String,
        is_muted: bool,
        duration_ms: Option<i64>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let prev_muted = self
            .chats
            .iter()
            .find(|c| c.id == chat_id)
            .and_then(|c| c.is_muted);
        if let Some(c) = self.chats.iter_mut().find(|c| c.id == chat_id) {
            c.is_muted = Some(is_muted);
        }
        self.rebuild_chat_cache();
        cx.notify();

        let client = self.client.clone();
        let id_for_req = chat_id.clone();
        let rx = run_on_tokio(async move {
            client.mute_chat(&id_for_req, is_muted, duration_ms).await
        });
        cx.spawn_in(window, async move |this, cx| {
            let res = rx.await;
            let _ = this.update_in(cx, |shell, window, cx| match res {
                Ok(Ok(())) => {
                    window.push_notification(
                        if is_muted {
                            "Chat muted"
                        } else {
                            "Chat unmuted"
                        },
                        cx,
                    );
                }
                Ok(Err(ApiError::Unauthorized)) => shell.handle_unauthorized(window, cx),
                Ok(Err(err)) => {
                    if let Some(c) = shell.chats.iter_mut().find(|c| c.id == chat_id) {
                        c.is_muted = prev_muted;
                    }
                    shell.rebuild_chat_cache();
                    cx.notify();
                    window.push_notification(format!("Mute update failed: {err}"), cx);
                }
                Err(_) => {}
            });
        })
        .detach();
    }

    pub fn toggle_archive_active_chat(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(chat) = self.active_chat().cloned() else {
            return;
        };
        self.toggle_archive_chat(chat.id, window, cx);
    }

    pub fn toggle_archive_chat(
        &mut self,
        chat_id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(chat) = self.chats.iter().find(|c| c.id == chat_id).cloned() else {
            return;
        };
        let prev_archived = chat.is_archived;
        let next = !chat.is_archived.unwrap_or(false);
        if let Some(c) = self.chats.iter_mut().find(|c| c.id == chat_id) {
            c.is_archived = Some(next);
        }
        self.rebuild_chat_cache();
        cx.notify();

        let client = self.client.clone();
        let id_for_req = chat_id.clone();
        let rx = run_on_tokio(async move { client.archive_chat(&id_for_req, next).await });
        cx.spawn_in(window, async move |this, cx| {
            let res = rx.await;
            let _ = this.update_in(cx, |shell, window, cx| match res {
                Ok(Ok(())) => {}
                Ok(Err(ApiError::Unauthorized)) => shell.handle_unauthorized(window, cx),
                Ok(Err(err)) => {
                    if let Some(c) = shell.chats.iter_mut().find(|c| c.id == chat_id) {
                        c.is_archived = prev_archived;
                    }
                    shell.rebuild_chat_cache();
                    cx.notify();
                    window.push_notification(format!("Archive update failed: {err}"), cx);
                }
                Err(_) => {}
            });
        })
        .detach();
    }

    pub fn mark_active_chat_unread(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(chat) = self.active_chat().cloned() else {
            return;
        };
        self.toggle_chat_read(chat.id, window, cx);
    }

    pub fn toggle_chat_read(
        &mut self,
        chat_id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(chat) = self.chats.iter().find(|c| c.id == chat_id).cloned() else {
            return;
        };
        let prev_unread = chat.unread_count;
        let mark_read = chat.unread_count > 0;
        if let Some(c) = self.chats.iter_mut().find(|c| c.id == chat_id) {
            c.unread_count = if mark_read { 0 } else { c.unread_count.max(1) };
        }
        self.rebuild_chat_cache();
        cx.notify();

        let client = self.client.clone();
        let id_for_req = chat_id.clone();
        let rx = run_on_tokio(async move { client.set_chat_read(&id_for_req, mark_read).await });
        cx.spawn_in(window, async move |this, cx| {
            let res = rx.await;
            let _ = this.update_in(cx, |shell, window, cx| match res {
                Ok(Ok(())) => {}
                Ok(Err(ApiError::Unauthorized)) => shell.handle_unauthorized(window, cx),
                Ok(Err(err)) => {
                    if let Some(c) = shell.chats.iter_mut().find(|c| c.id == chat_id) {
                        c.unread_count = prev_unread;
                    }
                    shell.rebuild_chat_cache();
                    cx.notify();
                    window.push_notification(format!("Read status update failed: {err}"), cx);
                }
                Err(_) => {}
            });
        })
        .detach();
    }

    pub fn delete_active_chat_confirmed(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(chat_id) = self.selected_chat_id.take() else {
            return;
        };
        self.chats.retain(|c| c.id != chat_id);
        self.messages.clear();
        self.reply_target = None;
        self.rebuild_chat_cache();
        self.rebuild_message_cache();
        self.reset_message_scroller(false, cx);
        cx.notify();

        let client = self.client.clone();
        let rx = run_on_tokio(async move { client.delete_chat(&chat_id).await });
        cx.spawn_in(window, async move |this, cx| {
            let res = rx.await;
            let _ = this.update_in(cx, |shell, window, cx| match res {
                Ok(Ok(())) => {
                    window.push_notification("Chat deleted", cx);
                }
                Ok(Err(ApiError::Unauthorized)) => shell.handle_unauthorized(window, cx),
                Ok(Err(err)) => {
                    window.push_notification(format!("Delete chat failed: {err}"), cx);
                }
                Err(_) => {}
            });
        })
        .detach();
    }

    pub fn toggle_star_message(
        &mut self,
        message_id: String,
        currently_starred: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(chat_id) = self.selected_chat_id.clone() else {
            return;
        };
        let next = !currently_starred;
        if let Some(m) = self.messages.iter_mut().find(|m| m.id == message_id) {
            m.is_starred = Some(next);
            self.rebuild_message_cache();
            cx.notify();
        }

        let client = self.client.clone();
        let rx = run_on_tokio(async move { client.star_message(&chat_id, &message_id, next).await });
        cx.spawn_in(window, async move |this, cx| {
            let res = rx.await;
            let _ = this.update_in(cx, |shell, window, cx| match res {
                Ok(Ok(())) => {}
                Ok(Err(ApiError::Unauthorized)) => shell.handle_unauthorized(window, cx),
                Ok(Err(err)) => {
                    window.push_notification(format!("Star update failed: {err}"), cx);
                }
                Err(_) => {}
            });
        })
        .detach();
    }

    pub fn delete_message_confirmed(
        &mut self,
        message_id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(chat_id) = self.selected_chat_id.clone() else {
            return;
        };
        self.messages.retain(|m| m.id != message_id);
        self.rebuild_message_cache();
        self.reset_message_scroller(false, cx);
        cx.notify();

        let client = self.client.clone();
        let rx = run_on_tokio(async move { client.delete_message(&chat_id, &message_id).await });
        cx.spawn_in(window, async move |this, cx| {
            let res = rx.await;
            let _ = this.update_in(cx, |shell, window, cx| match res {
                Ok(Ok(())) => {}
                Ok(Err(ApiError::Unauthorized)) => shell.handle_unauthorized(window, cx),
                Ok(Err(err)) => {
                    window.push_notification(format!("Delete message failed: {err}"), cx);
                }
                Err(_) => {}
            });
        })
        .detach();
    }

    pub fn toggle_message_search(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.message_search_open = !self.message_search_open;
        if !self.message_search_open {
            self.message_search_results.clear();
            self.message_search_input
                .update(cx, |state, cx| state.set_value("", window, cx));
        }
        cx.notify();
    }

    pub fn run_message_search(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let query = self.message_search_input.read(cx).value().trim().to_string();
        if query.is_empty() {
            self.message_search_results.clear();
            cx.notify();
            return;
        }
        self.searching_messages = true;
        cx.notify();

        let client = self.client.clone();
        let rx = run_on_tokio(async move { client.search_messages(&query, None, 40).await });
        cx.spawn_in(window, async move |this, cx| {
            let res = rx.await;
            let _ = this.update_in(cx, |shell, window, cx| {
                shell.searching_messages = false;
                match res {
                    Ok(Ok(results)) => {
                        shell.message_search_results = results;
                    }
                    Ok(Err(ApiError::Unauthorized)) => shell.handle_unauthorized(window, cx),
                    Ok(Err(err)) => {
                        window.push_notification(format!("Search failed: {err}"), cx);
                    }
                    Err(_) => {}
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn open_search_result(&mut self, chat_id: String, window: &mut Window, cx: &mut Context<Self>) {
        self.message_search_open = false;
        self.message_search_results.clear();
        self.select_chat(chat_id, window, cx);
    }

    pub fn sign_out(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.stop_realtime();
        let client = self.client.clone();
        let _ = run_on_tokio(async move {
            let _ = client.sign_out().await;
        });
        self.handle_unauthorized(window, cx);
    }

    fn handle_unauthorized(&mut self, _window: &mut Window, cx: &mut Context<Self>) {
        self.stop_outgoing_typing();
        self.stop_realtime();
        self.client.clear_cookies();
        let _ = StoredSession::clear();
        self.chats.clear();
        self.contacts.clear();
        self.mention_names.clear();
        self.chat_rows.clear();
        self.filtered_chat_indices.clear();
        self.chat_item_sizes = Rc::new(Vec::new());
        self.messages.clear();
        self.message_rows = Rc::new(Vec::new());
        self.reply_target = None;
        self.clear_staged_attachments(cx);
        self.composer_preview_markdown = SharedString::default();
        self.typing_by_chat.clear();
        self.active_upload = None;
        self.message_search_open = false;
        self.message_search_results.clear();
        self.reset_message_scroller(false, cx);
        self.selected_chat_id = None;
        self.status_error = None;
        self.screen = AppScreen::Login;
        self.auth_error = None;
        cx.notify();
    }
}

impl Render for AppShell {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let start = Instant::now();
        let element = div()
            .id("app-shell-root")
            .size_full()
            .flex()
            .flex_col()
            .bg(cx.theme().background)
            .text_color(cx.theme().foreground)
            .on_action(cx.listener(|this, _: &TogglePrivacyBlur, window, cx| {
                this.toggle_privacy_blur(window, cx);
            }))
            .child(match self.screen {
                AppScreen::CheckingSession => views::auth::render_checking_session(cx),
                AppScreen::Login => views::auth::render_login(self, window, cx),
                AppScreen::TwoFactor => views::auth::render_two_factor(self, window, cx),
                AppScreen::WhatsAppUnavailable => {
                    views::auth::render_whatsapp_unavailable(self, window, cx)
                }
                AppScreen::Workspace => views::workspace::render_workspace(self, window, cx),
            });

        let elapsed_ms = start.elapsed().as_secs_f64() * 1000.0;
        if elapsed_ms > 16.0 {
            tracing::warn!(
                "Slow AppShell::render: {:.2}ms (screen={:?}, chats={}, msgs={})",
                elapsed_ms,
                self.screen,
                self.filtered_chat_indices.len(),
                self.message_rows.len(),
            );
        } else {
            tracing::debug!(
                "AppShell::render: {:.2}ms (screen={:?}, chats={}, msgs={})",
                elapsed_ms,
                self.screen,
                self.filtered_chat_indices.len(),
                self.message_rows.len(),
            );
        }

        element
    }
}
