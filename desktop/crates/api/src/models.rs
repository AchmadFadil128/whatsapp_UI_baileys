use std::collections::HashMap;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WhatsAppConnectionState {
    #[default]
    Disconnected,
    Connecting,
    Qr,
    Pairing,
    Connected,
    Reconnecting,
    LoggedOut,
    Error,
}

impl WhatsAppConnectionState {
    pub fn label(self) -> &'static str {
        match self {
            Self::Disconnected => "Disconnected",
            Self::Connecting => "Connecting…",
            Self::Qr => "Scan QR",
            Self::Pairing => "Pairing Code",
            Self::Connected => "Connected",
            Self::Reconnecting => "Reconnecting…",
            Self::LoggedOut => "Logged Out",
            Self::Error => "Error",
        }
    }

    pub fn is_connected(self) -> bool {
        matches!(self, Self::Connected)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Chat {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub last_message: String,
    #[serde(default)]
    pub last_message_timestamp: i64,
    #[serde(default)]
    pub unread_count: u32,
    #[serde(default)]
    pub is_group: bool,
    #[serde(default)]
    pub is_archived: Option<bool>,
    #[serde(default)]
    pub is_muted: Option<bool>,
    #[serde(default)]
    pub is_pinned: Option<bool>,
    #[serde(default)]
    pub profile_pic_url: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuotedMessage {
    pub id: String,
    #[serde(default)]
    pub sender: String,
    #[serde(default)]
    pub sender_name: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MessageType {
    #[default]
    Text,
    Image,
    Video,
    Ptv,
    Audio,
    Document,
    Sticker,
    Location,
    Contact,
    Reaction,
    Poll,
    #[serde(other)]
    Unknown,
}

impl MessageType {
    pub fn media_badge(self) -> Option<&'static str> {
        match self {
            Self::Text => None,
            Self::Image => Some("[Image]"),
            Self::Video => Some("[Video]"),
            Self::Ptv => Some("[Video Note]"),
            Self::Audio => Some("[Audio]"),
            Self::Document => Some("[Document]"),
            Self::Sticker => Some("[Sticker]"),
            Self::Location => Some("[Location]"),
            Self::Contact => Some("[Contact]"),
            Self::Reaction => Some("[Reaction]"),
            Self::Poll => Some("[Poll]"),
            Self::Unknown => Some("[Message]"),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MessageStatus {
    Pending,
    Sent,
    Delivered,
    Read,
    Error,
}

impl MessageStatus {
    pub fn tick_label(self) -> &'static str {
        match self {
            Self::Pending => "…",
            Self::Sent => "✓",
            Self::Delivered => "✓✓",
            Self::Read => "✓✓",
            Self::Error => "!",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaReference {
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub mimetype: Option<String>,
    #[serde(default)]
    pub file_name: Option<String>,
    #[serde(default)]
    pub file_size: Option<u64>,
    #[serde(default)]
    pub caption: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: String,
    pub chat_id: String,
    #[serde(default)]
    pub sender_id: String,
    #[serde(default)]
    pub timestamp: i64,
    #[serde(default)]
    pub r#type: MessageType,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub media: Option<MediaReference>,
    #[serde(default)]
    pub quoted_message_id: Option<String>,
    #[serde(default)]
    pub quoted_message: Option<QuotedMessage>,
    #[serde(default)]
    pub from_me: bool,
    #[serde(default)]
    pub status: Option<MessageStatus>,
    #[serde(default)]
    pub push_name: Option<String>,
    #[serde(default)]
    pub sender_name: Option<String>,
    #[serde(default)]
    pub chat_name: Option<String>,
    #[serde(default)]
    pub is_starred: Option<bool>,
    #[serde(default)]
    pub mentions: Option<HashMap<String, String>>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionUpdate {
    pub state: WhatsAppConnectionState,
    #[serde(default)]
    pub qr_code: Option<String>,
    #[serde(default)]
    pub pairing_code: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageEvent {
    pub message: Message,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageStatusEvent {
    pub message_id: String,
    pub chat_id: String,
    pub status: MessageStatus,
    #[serde(default)]
    pub is_starred: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatUpdateEvent {
    pub chat: Chat,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TypingEvent {
    pub chat_id: String,
    #[serde(default)]
    pub sender_id: String,
    pub is_typing: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageDeletedEvent {
    pub message_id: String,
    pub chat_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatDeletedEvent {
    pub chat_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistorySyncedEvent {
    #[serde(default)]
    pub count: u64,
    #[serde(default)]
    pub sync_type: Option<String>,
}

fn default_none<T>() -> Option<T> {
    None
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiResponse<T> {
    pub success: bool,
    #[serde(default = "default_none")]
    pub data: Option<T>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendMessageRequest {
    pub chat_id: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_to_message_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WhatsAppStatusData {
    pub state: WhatsAppConnectionState,
    #[serde(default)]
    pub qr_code: Option<String>,
    #[serde(default)]
    pub pairing_code: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingCodeData {
    pub code: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MediaUploadStage {
    UploadingToServer,
    UploadingToWhatsapp,
    Completed,
    Failed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaUploadProgressEvent {
    pub upload_id: String,
    pub chat_id: String,
    pub stage: MediaUploadStage,
    #[serde(default)]
    pub progress: u8,
    #[serde(default)]
    pub detail: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncContactsResult {
    #[serde(default)]
    pub synced_chats: u64,
    #[serde(default)]
    pub merged_chats: u64,
    #[serde(default)]
    pub total_lid_mappings: u64,
    #[serde(default)]
    pub newly_mapped: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Contact {
    pub id: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub push_name: Option<String>,
    #[serde(default)]
    pub verified_name: Option<String>,
    #[serde(default)]
    pub phone: Option<String>,
    #[serde(default)]
    pub lid: Option<String>,
    #[serde(default)]
    pub profile_pic_url: Option<String>,
}

#[derive(Clone, Debug)]
pub struct DownloadedMedia {
    pub bytes: Vec<u8>,
    pub content_type: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deserializes_chat_and_message_camel_case() {
        let chat_json = r#"{
            "id": "628123456789@s.whatsapp.net",
            "name": "Budi",
            "lastMessage": "Halo",
            "lastMessageTimestamp": 1733400000,
            "unreadCount": 2,
            "isGroup": false,
            "isPinned": true
        }"#;
        let chat: Chat = serde_json::from_str(chat_json).unwrap();
        assert_eq!(chat.name, "Budi");
        assert_eq!(chat.unread_count, 2);
        assert_eq!(chat.is_pinned, Some(true));

        let msg_json = r#"{
            "id": "MSG1",
            "chatId": "628123456789@s.whatsapp.net",
            "senderId": "628123456789@s.whatsapp.net",
            "timestamp": 1733400001,
            "type": "image",
            "text": "Lihat ini",
            "fromMe": true,
            "status": "read",
            "media": {
                "url": "/api/media/MSG1",
                "mimetype": "image/jpeg",
                "caption": "Lihat ini"
            },
            "quotedMessage": {
                "id": "MSG0",
                "sender": "628123@s.whatsapp.net",
                "senderName": "Budi",
                "text": "Apa?"
            }
        }"#;
        let msg: Message = serde_json::from_str(msg_json).unwrap();
        assert_eq!(msg.r#type, MessageType::Image);
        assert_eq!(msg.status, Some(MessageStatus::Read));
        assert!(msg.from_me);
        assert_eq!(msg.quoted_message.as_ref().unwrap().id, "MSG0");
    }

    #[test]
    fn unknown_message_type_falls_back_gracefully() {
        let msg_json = r#"{
            "id": "MSG2",
            "chatId": "123@g.us",
            "type": "some_future_type",
            "fromMe": false
        }"#;
        let msg: Message = serde_json::from_str(msg_json).unwrap();
        assert_eq!(msg.r#type, MessageType::Unknown);
    }

    #[test]
    fn deserializes_sync_contacts_result() {
        let json = r#"{
            "syncedChats": 12,
            "mergedChats": 2,
            "totalLidMappings": 45,
            "newlyMapped": 3
        }"#;
        let res: SyncContactsResult = serde_json::from_str(json).unwrap();
        assert_eq!(res.synced_chats, 12);
        assert_eq!(res.newly_mapped, 3);
    }
}
