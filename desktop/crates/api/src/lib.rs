pub mod client;
pub mod config;
pub mod models;
pub mod realtime;

pub use client::{ApiClient, ApiError, SignInOutcome};
pub use config::{
    AppConfig, DEFAULT_SERVER_URL, StoredSession, media_cache_dir, normalize_server_url,
};
pub use models::*;
pub use realtime::{
    RealtimeCommand, RealtimeEvent, build_socketio_ws_url, parse_socketio_event_frame,
    spawn_realtime_client,
};
