pub mod client;
pub mod config;
pub mod formatter;
pub mod models;
pub mod realtime;

pub use client::{ApiClient, ApiError, SignInOutcome};
pub use config::{
    AppConfig, DEFAULT_SERVER_URL, StoredSession, media_cache_dir, normalize_server_url,
};
pub use formatter::{
    ComposerFormat, InlineNode, MessageBlock, apply_composer_format, build_mention_lookup,
    format_message_plain_for_copy, format_message_to_markdown, has_whatsapp_formatting,
    parse_inline_nodes, parse_message_blocks, replace_mentions_with_names, to_safe_href,
};
pub use models::*;
pub use realtime::{
    RealtimeCommand, RealtimeEvent, build_socketio_ws_url, parse_socketio_event_frame,
    spawn_realtime_client,
};
