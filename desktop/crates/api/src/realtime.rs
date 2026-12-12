use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use tokio::sync::mpsc;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tracing::{info, warn};

use crate::client::ApiError;
use crate::models::{
    Chat, ChatDeletedEvent, ChatUpdateEvent, ConnectionUpdate, HistorySyncedEvent,
    MediaUploadProgressEvent, Message, MessageDeletedEvent, MessageEvent, MessageStatusEvent,
    TypingEvent,
};

#[derive(Clone, Debug)]
pub enum RealtimeEvent {
    SocketConnected,
    SocketDisconnected(String),
    WhatsAppConnection(ConnectionUpdate),
    MessageReceived(Message),
    MessageUpdated(MessageStatusEvent),
    MessageDeleted { message_id: String, chat_id: String },
    ChatUpdated(Chat),
    ChatDeleted { chat_id: String },
    TypingUpdated(TypingEvent),
    HistorySynced { count: u64 },
    MediaUploadProgress(MediaUploadProgressEvent),
}

#[derive(Clone, Debug)]
pub enum RealtimeCommand {
    TypingStart(String),
    TypingStop(String),
    MarkRead(String),
    SubscribePresence(String),
    Shutdown,
}

pub fn build_socketio_ws_url(base_url: &str) -> Result<String, ApiError> {
    let mut parsed =
        url::Url::parse(base_url.trim()).map_err(|err| ApiError::InvalidUrl(err.to_string()))?;
    let ws_scheme = match parsed.scheme() {
        "https" | "wss" => "wss",
        "http" | "ws" => "ws",
        other => {
            return Err(ApiError::InvalidUrl(format!(
                "Unsupported scheme: {other}"
            )));
        }
    };
    parsed
        .set_scheme(ws_scheme)
        .map_err(|_| ApiError::InvalidUrl("Failed to set WebSocket scheme".to_string()))?;

    let prefix = parsed.path().trim_end_matches('/').to_string();
    parsed.set_path(&format!("{prefix}/socket.io/"));
    parsed.set_query(Some("EIO=4&transport=websocket"));
    Ok(parsed.to_string())
}

pub fn parse_socketio_event_frame(text: &str) -> Option<RealtimeEvent> {
    let json_payload = text.strip_prefix("42")?;
    let arr: Vec<Value> = serde_json::from_str(json_payload).ok()?;
    let event_name = arr.first()?.as_str()?;
    let payload = arr.get(1)?.clone();

    match event_name {
        "whatsapp:connection" => serde_json::from_value::<ConnectionUpdate>(payload)
            .ok()
            .map(RealtimeEvent::WhatsAppConnection),
        "message:received" => serde_json::from_value::<MessageEvent>(payload)
            .ok()
            .map(|ev| RealtimeEvent::MessageReceived(ev.message)),
        "message:updated" => serde_json::from_value::<MessageStatusEvent>(payload)
            .ok()
            .map(RealtimeEvent::MessageUpdated),
        "message:deleted" => serde_json::from_value::<MessageDeletedEvent>(payload)
            .ok()
            .map(|ev| RealtimeEvent::MessageDeleted {
                message_id: ev.message_id,
                chat_id: ev.chat_id,
            }),
        "chat:updated" => serde_json::from_value::<ChatUpdateEvent>(payload)
            .ok()
            .map(|ev| RealtimeEvent::ChatUpdated(ev.chat)),
        "chat:deleted" => serde_json::from_value::<ChatDeletedEvent>(payload)
            .ok()
            .map(|ev| RealtimeEvent::ChatDeleted {
                chat_id: ev.chat_id,
            }),
        "typing:updated" => serde_json::from_value::<TypingEvent>(payload)
            .ok()
            .map(RealtimeEvent::TypingUpdated),
        "history:synced" => serde_json::from_value::<HistorySyncedEvent>(payload)
            .ok()
            .map(|ev| RealtimeEvent::HistorySynced { count: ev.count }),
        "media:upload-progress" => serde_json::from_value::<MediaUploadProgressEvent>(payload)
            .ok()
            .map(RealtimeEvent::MediaUploadProgress),
        _ => None,
    }
}

fn encode_command_frame(cmd: &RealtimeCommand) -> Option<String> {
    match cmd {
        RealtimeCommand::TypingStart(chat_id) => serde_json::to_string(&("typing:start", chat_id))
            .ok()
            .map(|s| format!("42{s}")),
        RealtimeCommand::TypingStop(chat_id) => serde_json::to_string(&("typing:stop", chat_id))
            .ok()
            .map(|s| format!("42{s}")),
        RealtimeCommand::MarkRead(chat_id) => serde_json::to_string(&("message:read", chat_id))
            .ok()
            .map(|s| format!("42{s}")),
        RealtimeCommand::SubscribePresence(chat_id) => serde_json::to_string(&(
            "presence:subscribe",
            serde_json::json!({ "chatId": chat_id }),
        ))
        .ok()
        .map(|s| format!("42{s}")),
        RealtimeCommand::Shutdown => None,
    }
}

pub fn spawn_realtime_client(
    handle: &tokio::runtime::Handle,
    base_url: String,
    cookie_header: String,
) -> (
    mpsc::UnboundedSender<RealtimeCommand>,
    mpsc::UnboundedReceiver<RealtimeEvent>,
) {
    let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<RealtimeCommand>();
    let (ev_tx, ev_rx) = mpsc::unbounded_channel::<RealtimeEvent>();

    handle.spawn(async move {
        let mut backoff_secs = 1_u64;

        loop {
            let ws_url = match build_socketio_ws_url(&base_url) {
                Ok(url) => url,
                Err(err) => {
                    let _ = ev_tx.send(RealtimeEvent::SocketDisconnected(err.to_string()));
                    return;
                }
            };

            let mut request = match ws_url.into_client_request() {
                Ok(req) => req,
                Err(err) => {
                    let _ = ev_tx.send(RealtimeEvent::SocketDisconnected(err.to_string()));
                    return;
                }
            };

            if !cookie_header.trim().is_empty()
                && let Ok(val) = HeaderValue::from_str(&cookie_header)
            {
                request.headers_mut().insert("Cookie", val);
            }
            if let Ok(origin_val) = HeaderValue::from_str(&base_url) {
                request.headers_mut().insert("Origin", origin_val);
            }

            info!("Connecting realtime WebSocket");
            match connect_async(request).await {
                Ok((ws_stream, _)) => {
                    backoff_secs = 1;
                    let (mut write, mut read) = ws_stream.split();
                    let mut should_shutdown = false;

                    loop {
                        tokio::select! {
                            incoming = read.next() => {
                                match incoming {
                                    Some(Ok(WsMessage::Text(text))) => {
                                        let s = text.as_str();
                                        if s.starts_with('0') {
                                            // Engine.IO open packet -> connect Socket.IO default namespace
                                            if write.send(WsMessage::Text("40".into())).await.is_err() {
                                                break;
                                            }
                                        } else if s == "2" {
                                            // Engine.IO ping -> pong
                                            if write.send(WsMessage::Text("3".into())).await.is_err() {
                                                break;
                                            }
                                        } else if s.starts_with("40") {
                                            let _ = ev_tx.send(RealtimeEvent::SocketConnected);
                                        } else if s.starts_with("41") {
                                            let _ = ev_tx.send(RealtimeEvent::SocketDisconnected(
                                                "Socket namespace closed".to_string(),
                                            ));
                                            break;
                                        } else if s.starts_with("42")
                                            && let Some(event) = parse_socketio_event_frame(s)
                                            && ev_tx.send(event).is_err()
                                        {
                                            should_shutdown = true;
                                            break;
                                        }
                                    }
                                    Some(Ok(WsMessage::Ping(payload))) => {
                                        if write.send(WsMessage::Pong(payload)).await.is_err() {
                                            break;
                                        }
                                    }
                                    Some(Ok(WsMessage::Close(_))) | None => {
                                        let _ = ev_tx.send(RealtimeEvent::SocketDisconnected(
                                            "Connection closed".to_string(),
                                        ));
                                        break;
                                    }
                                    Some(Err(err)) => {
                                        let _ = ev_tx.send(RealtimeEvent::SocketDisconnected(
                                            err.to_string(),
                                        ));
                                        break;
                                    }
                                    _ => {}
                                }
                            }
                            cmd = cmd_rx.recv() => {
                                match cmd {
                                    Some(RealtimeCommand::Shutdown) | None => {
                                        let _ = write.send(WsMessage::Close(None)).await;
                                        should_shutdown = true;
                                        break;
                                    }
                                    Some(other) => {
                                        if let Some(frame) = encode_command_frame(&other)
                                            && write.send(WsMessage::Text(frame.into())).await.is_err()
                                        {
                                            break;
                                        }
                                    }
                                }
                            }
                        }
                    }

                    if should_shutdown || ev_tx.is_closed() {
                        return;
                    }
                }
                Err(err) => {
                    warn!("Realtime connection error: {err}");
                    let _ = ev_tx.send(RealtimeEvent::SocketDisconnected(err.to_string()));
                }
            }

            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(backoff_secs)) => {}
                cmd = cmd_rx.recv() => {
                    if matches!(cmd, Some(RealtimeCommand::Shutdown) | None) {
                        return;
                    }
                }
            }
            backoff_secs = (backoff_secs * 2).min(10);
        }
    });

    (cmd_tx, ev_rx)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{MessageStatus, WhatsAppConnectionState};

    #[test]
    fn builds_socketio_ws_url_for_https_and_http() {
        assert_eq!(
            build_socketio_ws_url("https://pesan-pesan-yang-dijanjikan.achmad128.my.id").unwrap(),
            "wss://pesan-pesan-yang-dijanjikan.achmad128.my.id/socket.io/?EIO=4&transport=websocket"
        );
        assert_eq!(
            build_socketio_ws_url("http://localhost:3000/").unwrap(),
            "ws://localhost:3000/socket.io/?EIO=4&transport=websocket"
        );
    }

    #[test]
    fn parses_socketio_event_frames() {
        let msg_frame = r#"42["message:received",{"message":{"id":"m1","chatId":"c1@s.whatsapp.net","senderId":"c1@s.whatsapp.net","timestamp":1733400000,"type":"text","text":"hello","fromMe":false}}]"#;
        match parse_socketio_event_frame(msg_frame) {
            Some(RealtimeEvent::MessageReceived(msg)) => {
                assert_eq!(msg.id, "m1");
                assert_eq!(msg.text.as_deref(), Some("hello"));
            }
            other => panic!("unexpected event: {other:?}"),
        }

        let conn_frame = r#"42["whatsapp:connection",{"state":"connected"}]"#;
        match parse_socketio_event_frame(conn_frame) {
            Some(RealtimeEvent::WhatsAppConnection(update)) => {
                assert_eq!(update.state, WhatsAppConnectionState::Connected);
            }
            other => panic!("unexpected event: {other:?}"),
        }

        let status_frame = r#"42["message:updated",{"messageId":"m1","chatId":"c1@s.whatsapp.net","status":"read"}]"#;
        match parse_socketio_event_frame(status_frame) {
            Some(RealtimeEvent::MessageUpdated(ev)) => {
                assert_eq!(ev.status, MessageStatus::Read);
            }
            other => panic!("unexpected event: {other:?}"),
        }

        let typing_frame = r#"42["typing:updated",{"chatId":"c1@s.whatsapp.net","senderId":"c1@s.whatsapp.net","isTyping":true}]"#;
        match parse_socketio_event_frame(typing_frame) {
            Some(RealtimeEvent::TypingUpdated(ev)) => {
                assert!(ev.is_typing);
                assert_eq!(ev.chat_id, "c1@s.whatsapp.net");
            }
            other => panic!("unexpected event: {other:?}"),
        }

        let upload_frame = r#"42["media:upload-progress",{"uploadId":"u1","chatId":"c1@s.whatsapp.net","stage":"uploading_to_whatsapp","progress":65,"detail":"Sending..."}]"#;
        match parse_socketio_event_frame(upload_frame) {
            Some(RealtimeEvent::MediaUploadProgress(ev)) => {
                assert_eq!(ev.upload_id, "u1");
                assert_eq!(ev.progress, 65);
            }
            other => panic!("unexpected event: {other:?}"),
        }
    }
}
