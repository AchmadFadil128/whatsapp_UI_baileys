use std::collections::HashMap;

use crate::models::{Chat, Contact};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum InlineNode {
    Text(String),
    Bold(Vec<InlineNode>),
    Italic(Vec<InlineNode>),
    Strike(Vec<InlineNode>),
    Code(String),
    Link { href: String, label: String },
    Mention { id: String, raw: String },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MessageBlock {
    CodeBlock(String),
    Blockquote(Vec<Vec<InlineNode>>),
    BulletList(Vec<Vec<InlineNode>>),
    NumberedList {
        start: usize,
        items: Vec<Vec<InlineNode>>,
    },
    Paragraph(Vec<Vec<InlineNode>>),
}

fn prev_char(text: &str, byte_idx: usize) -> Option<char> {
    text.get(..byte_idx)?.chars().next_back()
}

fn next_char(text: &str, byte_idx: usize) -> Option<char> {
    text.get(byte_idx..)?.chars().next()
}

fn is_word_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || ch == '_'
}

fn is_open_boundary(ch: char) -> bool {
    ch.is_whitespace()
        || matches!(
            ch,
            '(' | '[' | '{' | '\'' | '"' | '*' | '_' | '~' | '>' | '/' | '-'
        )
}

fn is_close_boundary(ch: char) -> bool {
    ch.is_whitespace()
        || matches!(
            ch,
            ')' | ']' | '}' | '\'' | '"' | '.' | ',' | '!' | '?' | ';' | ':' | '*' | '_' | '~' | '/' | '-'
        )
}

fn normalize_line_endings(text: &str) -> String {
    if !text.contains('\r') {
        return text.to_string();
    }
    text.replace("\r\n", "\n").replace('\r', "\n")
}

/// Strips trailing sentence punctuation from a matched URL while keeping
/// balanced parentheses/brackets (e.g. `https://en.wikipedia.org/wiki/Foo_(bar)`).
fn trim_url_trailing_punctuation(raw_url: &str) -> &str {
    let mut end = raw_url.len();
    while end > 0 {
        let slice = &raw_url[..end];
        let Some(last) = slice.chars().next_back() else {
            break;
        };
        if matches!(last, '.' | ',' | ';' | ':' | '!' | '?' | '\'' | '"') {
            end -= last.len_utf8();
            continue;
        }
        if matches!(last, ')' | ']' | '}') {
            let open_ch = match last {
                ')' => '(',
                ']' => '[',
                _ => '{',
            };
            let opens = slice.chars().filter(|&c| c == open_ch).count();
            let closes = slice.chars().filter(|&c| c == last).count();
            if closes > opens {
                end -= last.len_utf8();
                continue;
            }
        }
        break;
    }
    &raw_url[..end]
}

/// Ensures links only ever use safe `http:` or `https:` schemes.
pub fn to_safe_href(url: &str) -> Option<String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    let with_scheme = if lower.starts_with("https://") || lower.starts_with("http://") {
        trimmed.to_string()
    } else if lower.starts_with("www.") {
        format!("https://{trimmed}")
    } else {
        return None;
    };

    let parsed = url::Url::parse(&with_scheme).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return None;
    }
    Some(parsed.to_string())
}

fn find_matching_delimiter(text: &str, start_byte: usize, marker: char) -> Option<usize> {
    if start_byte > 0
        && let Some(prev) = prev_char(text, start_byte)
        && !is_open_boundary(prev)
    {
        return None;
    }

    let after_open = start_byte + marker.len_utf8();
    let first_inner = next_char(text, after_open)?;
    if first_inner.is_whitespace() || first_inner == marker {
        return None;
    }

    let search_from = after_open + first_inner.len_utf8();
    for (rel_idx, ch) in text.get(search_from..)?.char_indices() {
        if ch != marker {
            continue;
        }
        let abs_idx = search_from + rel_idx;
        if let Some(prev) = prev_char(text, abs_idx)
            && prev.is_whitespace()
        {
            continue;
        }
        let after_close = abs_idx + marker.len_utf8();
        if let Some(next) = next_char(text, after_close)
            && !is_close_boundary(next)
        {
            continue;
        }
        return Some(abs_idx);
    }

    None
}

enum InlineToken {
    Code {
        start: usize,
        end: usize,
        content: String,
    },
    Link {
        start: usize,
        end: usize,
        href: String,
        label: String,
    },
    Mention {
        start: usize,
        end: usize,
        id: String,
        raw: String,
    },
    Delim {
        start: usize,
        end: usize,
        marker: char,
    },
}

impl InlineToken {
    fn start(&self) -> usize {
        match self {
            Self::Code { start, .. }
            | Self::Link { start, .. }
            | Self::Mention { start, .. }
            | Self::Delim { start, .. } => *start,
        }
    }
}

fn match_url_at(text: &str, start: usize) -> Option<usize> {
    let rest = text.get(start..)?;
    let bytes = rest.as_bytes();
    if bytes.len() >= 8 && bytes[..8].eq_ignore_ascii_case(b"https://")
        || bytes.len() >= 7 && bytes[..7].eq_ignore_ascii_case(b"http://")
    {
        let scheme_len = if bytes[4] == b's' || bytes[4] == b'S' {
            8
        } else {
            7
        };
        let mut end = scheme_len;
        for (rel, ch) in rest[scheme_len..].char_indices() {
            if ch.is_whitespace() || ch == '<' || ch == '>' {
                break;
            }
            end = scheme_len + rel + ch.len_utf8();
        }
        if end > scheme_len {
            return Some(start + end);
        }
        return None;
    }

    if bytes.len() >= 4 && bytes[..4].eq_ignore_ascii_case(b"www.") {
        let mut pos = 4;
        let mut label_count = 0usize;
        loop {
            let label_start = pos;
            while pos < bytes.len() && (bytes[pos].is_ascii_alphanumeric() || bytes[pos] == b'-') {
                pos += 1;
            }
            if pos == label_start {
                return None;
            }
            label_count += 1;
            if pos < bytes.len() && bytes[pos] == b'.' {
                // Only advance into next label if it starts cleanly; trailing dot stays outside domain.
                if pos + 1 < bytes.len()
                    && (bytes[pos + 1].is_ascii_alphanumeric() || bytes[pos + 1] == b'-')
                {
                    pos += 1;
                    continue;
                }
            }
            break;
        }
        if label_count < 2 {
            return None;
        }
        if pos < bytes.len() && bytes[pos] == b'/' {
            let path_start = pos;
            let mut path_end = path_start;
            for (rel, ch) in rest[path_start..].char_indices() {
                if ch.is_whitespace() || ch == '<' || ch == '>' {
                    break;
                }
                path_end = path_start + rel + ch.len_utf8();
            }
            pos = path_end;
        }
        return Some(start + pos);
    }

    None
}

fn find_first_url(text: &str, from_byte: usize) -> Option<(usize, usize, String, String)> {
    let mut idx = from_byte;
    while idx < text.len() {
        let Some(ch) = text.get(idx..)?.chars().next() else {
            break;
        };
        if matches!(ch, 'h' | 'H' | 'w' | 'W')
            && let Some(raw_end) = match_url_at(text, idx)
        {
            let preceded_by_word_or_at =
                prev_char(text, idx).is_some_and(|p| is_word_char(p) || p == '@');
            if !preceded_by_word_or_at {
                let raw_slice = &text[idx..raw_end];
                let clean_label = trim_url_trailing_punctuation(raw_slice);
                if !clean_label.is_empty()
                    && let Some(href) = to_safe_href(clean_label)
                {
                    return Some((
                        idx,
                        idx + clean_label.len(),
                        href,
                        clean_label.to_string(),
                    ));
                }
            }
        }
        idx += ch.len_utf8();
    }
    None
}

fn match_mention_at(text: &str, at_idx: usize, allow_all: bool) -> Option<(usize, String)> {
    let rest = text.get(at_idx + 1..)?;
    let digit_len = rest
        .bytes()
        .take_while(|b| b.is_ascii_digit())
        .take(21)
        .count();

    if (7..=20).contains(&digit_len) {
        let digits = &rest[..digit_len];
        let mut after_end = at_idx + 1 + digit_len;
        let after = &text[after_end..];
        let after_bytes = after.as_bytes();
        if after_bytes.len() >= 15
            && after_bytes[..15].eq_ignore_ascii_case(b"@s.whatsapp.net")
        {
            after_end += 15;
        } else if after_bytes.len() >= 4 && after_bytes[..4].eq_ignore_ascii_case(b"@lid") {
            after_end += 4;
        }
        if next_char(text, after_end).is_some_and(is_word_char) {
            return None;
        }
        return Some((after_end, digits.to_string()));
    }

    if allow_all && rest.len() >= 3 && rest.as_bytes()[..3].eq_ignore_ascii_case(b"all") {
        let after_end = at_idx + 1 + 3;
        if next_char(text, after_end).is_some_and(is_word_char) {
            return None;
        }
        return Some((after_end, "all".to_string()));
    }

    None
}

fn find_first_mention(text: &str, from_byte: usize) -> Option<(usize, usize, String, String)> {
    let mut scan = from_byte;
    while let Some(rel) = text.get(scan..)?.find('@') {
        let at_idx = scan + rel;
        let blocked_prev = prev_char(text, at_idx)
            .is_some_and(|p| is_word_char(p) || matches!(p, '.' | '%' | '+' | '-'));
        if !blocked_prev
            && let Some((end, id)) = match_mention_at(text, at_idx, true)
        {
            return Some((at_idx, end, id, text[at_idx..end].to_string()));
        }
        scan = at_idx + 1;
    }
    None
}

fn pick_earlier(best: &mut Option<InlineToken>, candidate: InlineToken) {
    if best
        .as_ref()
        .is_none_or(|cur| candidate.start() < cur.start())
    {
        *best = Some(candidate);
    }
}

fn find_next_inline_token(text: &str, from_byte: usize) -> Option<InlineToken> {
    let mut best: Option<InlineToken> = None;

    // 1. Inline code (`...`)
    if let Some(rel_start) = text.get(from_byte..)?.find('`') {
        let code_start = from_byte + rel_start;
        if let Some(rel_end) = text[code_start + 1..].find('`') {
            let code_end = code_start + 1 + rel_end;
            if code_end > code_start + 1 {
                pick_earlier(
                    &mut best,
                    InlineToken::Code {
                        start: code_start,
                        end: code_end + 1,
                        content: text[code_start + 1..code_end].to_string(),
                    },
                );
            }
        }
    }

    // 2. URLs
    if let Some((start, end, href, label)) = find_first_url(text, from_byte) {
        pick_earlier(
            &mut best,
            InlineToken::Link {
                start,
                end,
                href,
                label,
            },
        );
    }

    // 3. Mentions (@<digits> or @all)
    if let Some((start, end, id, raw)) = find_first_mention(text, from_byte) {
        pick_earlier(
            &mut best,
            InlineToken::Mention {
                start,
                end,
                id,
                raw,
            },
        );
    }

    // 4. Delimiters (*, _, ~)
    let limit = best.as_ref().map_or(text.len(), InlineToken::start);
    if from_byte < limit {
        for (rel_idx, ch) in text[from_byte..limit].char_indices() {
            if matches!(ch, '*' | '_' | '~') {
                let start = from_byte + rel_idx;
                if let Some(close_idx) = find_matching_delimiter(text, start, ch) {
                    pick_earlier(
                        &mut best,
                        InlineToken::Delim {
                            start,
                            end: close_idx + ch.len_utf8(),
                            marker: ch,
                        },
                    );
                    break;
                }
            }
        }
    }

    best
}

pub fn parse_inline_nodes(text: &str) -> Vec<InlineNode> {
    parse_inline_nodes_inner(text, 0)
}

fn parse_inline_nodes_inner(text: &str, depth: usize) -> Vec<InlineNode> {
    if text.is_empty() {
        return Vec::new();
    }
    if depth > 6 {
        return vec![InlineNode::Text(text.to_string())];
    }

    let mut nodes = Vec::new();
    let mut cursor = 0usize;

    while cursor < text.len() {
        let Some(token) = find_next_inline_token(text, cursor) else {
            nodes.push(InlineNode::Text(text[cursor..].to_string()));
            break;
        };

        let tok_start = token.start();
        if tok_start > cursor {
            nodes.push(InlineNode::Text(text[cursor..tok_start].to_string()));
        }

        match token {
            InlineToken::Code { end, content, .. } => {
                nodes.push(InlineNode::Code(content));
                cursor = end;
            }
            InlineToken::Link {
                end, href, label, ..
            } => {
                nodes.push(InlineNode::Link { href, label });
                cursor = end;
            }
            InlineToken::Mention { end, id, raw, .. } => {
                nodes.push(InlineNode::Mention { id, raw });
                cursor = end;
            }
            InlineToken::Delim {
                start,
                end,
                marker,
            } => {
                let inner = &text[start + marker.len_utf8()..end - marker.len_utf8()];
                let children = parse_inline_nodes_inner(inner, depth + 1);
                let node = match marker {
                    '*' => InlineNode::Bold(children),
                    '_' => InlineNode::Italic(children),
                    _ => InlineNode::Strike(children),
                };
                nodes.push(node);
                cursor = end;
            }
        }
    }

    nodes
}

fn match_blockquote_line(line: &str) -> Option<&str> {
    let rest = line.strip_prefix('>')?;
    if rest.is_empty() {
        return Some("");
    }
    let first = rest.chars().next()?;
    if !first.is_whitespace() {
        return None;
    }
    Some(rest.trim_start_matches(char::is_whitespace))
}

fn match_bullet_line(line: &str) -> Option<&str> {
    let rest = line.strip_prefix('-').or_else(|| line.strip_prefix('*'))?;
    let first = rest.chars().next()?;
    if !first.is_whitespace() {
        return None;
    }
    let content = rest.trim_start_matches(char::is_whitespace);
    (!content.is_empty()).then_some(content)
}

fn match_numbered_line(line: &str) -> Option<(usize, &str)> {
    let digit_count = line.bytes().take_while(|b| b.is_ascii_digit()).count();
    if digit_count == 0 {
        return None;
    }
    let after_digits = &line[digit_count..];
    let rest = after_digits.strip_prefix('.')?;
    let first = rest.chars().next()?;
    if !first.is_whitespace() {
        return None;
    }
    let content = rest.trim_start_matches(char::is_whitespace);
    if content.is_empty() {
        return None;
    }
    let num = line[..digit_count].parse::<usize>().ok().unwrap_or(1);
    Some((num, content))
}

fn push_non_code_segment(segment: &str, blocks: &mut Vec<MessageBlock>) {
    if segment.is_empty() {
        return;
    }
    let raw_lines: Vec<&str> = segment.split('\n').collect();
    let mut i = 0usize;

    while i < raw_lines.len() {
        let line = raw_lines[i];

        if match_blockquote_line(line).is_some() {
            let mut quote_lines = Vec::new();
            while i < raw_lines.len() {
                let Some(inner) = match_blockquote_line(raw_lines[i]) else {
                    break;
                };
                quote_lines.push(parse_inline_nodes(inner));
                i += 1;
            }
            blocks.push(MessageBlock::Blockquote(quote_lines));
            continue;
        }

        if match_bullet_line(line).is_some() {
            let mut items = Vec::new();
            while i < raw_lines.len() {
                let Some(item) = match_bullet_line(raw_lines[i]) else {
                    break;
                };
                items.push(parse_inline_nodes(item));
                i += 1;
            }
            blocks.push(MessageBlock::BulletList(items));
            continue;
        }

        if let Some((start_num, _)) = match_numbered_line(line) {
            let start = if start_num == 0 { 1 } else { start_num };
            let mut items = Vec::new();
            while i < raw_lines.len() {
                let Some((_, item)) = match_numbered_line(raw_lines[i]) else {
                    break;
                };
                items.push(parse_inline_nodes(item));
                i += 1;
            }
            blocks.push(MessageBlock::NumberedList { start, items });
            continue;
        }

        let mut para_lines = Vec::new();
        while i < raw_lines.len() {
            let cur = raw_lines[i];
            if match_blockquote_line(cur).is_some()
                || match_bullet_line(cur).is_some()
                || match_numbered_line(cur).is_some()
            {
                break;
            }
            para_lines.push(parse_inline_nodes(cur));
            i += 1;
        }
        if !para_lines.is_empty() {
            blocks.push(MessageBlock::Paragraph(para_lines));
        }
    }
}

pub fn parse_message_blocks(text: &str) -> Vec<MessageBlock> {
    if text.is_empty() {
        return Vec::new();
    }
    let normalized = normalize_line_endings(text);
    let mut blocks = Vec::new();
    let mut last_index = 0usize;

    while let Some(rel_open) = normalized[last_index..].find("```") {
        let open_idx = last_index + rel_open;
        let content_start = open_idx + 3;
        let Some(rel_close) = normalized[content_start..].find("```") else {
            break;
        };
        let close_idx = content_start + rel_close;

        let mut before = &normalized[last_index..open_idx];
        if let Some(stripped) = before.strip_suffix('\n') {
            before = stripped;
        }
        if !before.is_empty() {
            push_non_code_segment(before, &mut blocks);
        }

        let mut code_content = &normalized[content_start..close_idx];
        if let Some(stripped) = code_content.strip_prefix('\n') {
            code_content = stripped;
        }
        if let Some(stripped) = code_content.strip_suffix('\n') {
            code_content = stripped;
        }
        blocks.push(MessageBlock::CodeBlock(code_content.to_string()));

        last_index = close_idx + 3;
        if normalized.as_bytes().get(last_index) == Some(&b'\n') {
            last_index += 1;
        }
    }

    if last_index < normalized.len() {
        push_non_code_segment(&normalized[last_index..], &mut blocks);
    }

    blocks
}

fn push_identifier_keys(raw: &str, out: &mut Vec<String>) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return;
    }
    out.push(trimmed.to_string());
    let before_at = trimmed.split('@').next().unwrap_or(trimmed);
    let user_part = before_at.split(':').next().unwrap_or(before_at).trim();
    if !user_part.is_empty() && user_part != trimmed {
        out.push(user_part.to_string());
    }
    let digits: String = user_part.chars().filter(|c| c.is_ascii_digit()).collect();
    if (7..=20).contains(&digits.len()) && digits != user_part && digits != trimmed {
        out.push(digits);
    }
}

/// Builds a lookup table mapping contact identifiers (JID, phone, LID, digits)
/// to display names for client-side fallback mention resolution.
pub fn build_mention_lookup(contacts: &[Contact], chats: &[Chat]) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let mut keys = Vec::with_capacity(6);

    for contact in contacts {
        let best_name = [
            contact.name.as_deref(),
            contact.push_name.as_deref(),
            contact.verified_name.as_deref(),
        ]
        .into_iter()
        .flatten()
        .map(str::trim)
        .find(|s| !s.is_empty());

        let Some(name) = best_name else {
            continue;
        };

        keys.clear();
        push_identifier_keys(&contact.id, &mut keys);
        if let Some(phone) = &contact.phone {
            push_identifier_keys(phone, &mut keys);
        }
        if let Some(lid) = &contact.lid {
            push_identifier_keys(lid, &mut keys);
        }
        for key in &keys {
            if key != name {
                map.entry(key.clone()).or_insert_with(|| name.to_string());
            }
        }
    }

    for chat in chats {
        if chat.is_group {
            continue;
        }
        let name = chat.name.trim();
        if name.is_empty() {
            continue;
        }
        keys.clear();
        push_identifier_keys(&chat.id, &mut keys);
        for key in &keys {
            if key != name {
                map.entry(key.clone()).or_insert_with(|| name.to_string());
            }
        }
    }

    map
}

/// Replaces `@<digits>` / `@<jid>` mention tokens in plain text strings
/// (e.g. quoted previews, chat sidebar previews, notifications).
pub fn replace_mentions_with_names<'a, F>(text: &str, resolve_name: F) -> String
where
    F: Fn(&str) -> Option<&'a str>,
{
    if text.is_empty() || !text.contains('@') {
        return text.to_string();
    }

    let mut out = String::with_capacity(text.len());
    let mut cursor = 0usize;
    let mut scan = 0usize;

    while let Some(rel) = text[scan..].find('@') {
        let at_idx = scan + rel;
        let blocked_prev = prev_char(text, at_idx)
            .is_some_and(|p| is_word_char(p) || matches!(p, '.' | '%' | '+' | '-'));
        if !blocked_prev
            && let Some((end, digits)) = match_mention_at(text, at_idx, false)
            && let Some(resolved) = resolve_name(&digits).map(str::trim).filter(|s| !s.is_empty())
        {
            out.push_str(&text[cursor..at_idx]);
            out.push('@');
            out.push_str(resolved);
            cursor = end;
            scan = end;
            continue;
        }
        scan = at_idx + 1;
    }

    if cursor == 0 {
        return text.to_string();
    }
    out.push_str(&text[cursor..]);
    out
}

pub fn resolve_mention_display<'a, F>(
    id: &str,
    raw: &str,
    mentions: Option<&HashMap<String, String>>,
    resolve_name: &F,
) -> String
where
    F: Fn(&str) -> Option<&'a str>,
{
    if id == "all" {
        return "@all".to_string();
    }
    if let Some(name) = mentions
        .and_then(|m| m.get(id))
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return format!("@{name}");
    }
    if let Some(name) = resolve_name(id)
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != id)
    {
        return format!("@{name}");
    }
    raw.to_string()
}

/// Resolves mentions inside raw message text for clean plain-text copying.
pub fn format_message_plain_for_copy<'a, F>(
    text: &str,
    mentions: Option<&HashMap<String, String>>,
    resolve_name: F,
) -> String
where
    F: Fn(&str) -> Option<&'a str>,
{
    replace_mentions_with_names(text, |id| {
        mentions
            .and_then(|m| m.get(id))
            .map(String::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| resolve_name(id))
    })
}

fn escape_md_text(input: &str, at_line_start: bool, out: &mut String) {
    let mut chars = input.chars().peekable();
    let mut is_start = at_line_start;
    let mut leading_digits = true;

    while let Some(ch) = chars.next() {
        if is_start {
            is_start = false;
            if matches!(ch, '-' | '+' | '=') {
                out.push('\\');
                out.push(ch);
                leading_digits = false;
                continue;
            }
        }
        if leading_digits {
            if ch.is_ascii_digit() {
                out.push(ch);
                continue;
            }
            leading_digits = false;
            if ch == '.' && at_line_start {
                out.push('\\');
                out.push('.');
                continue;
            }
        }
        if matches!(
            ch,
            '\\' | '*' | '_' | '~' | '`' | '[' | ']' | '<' | '>' | '#' | '!' | '|' | '$' | '&'
        ) {
            out.push('\\');
        }
        out.push(ch);
    }
}

fn emit_inline_code(content: &str, out: &mut String) {
    let mut max_run = 0usize;
    let mut cur_run = 0usize;
    for ch in content.chars() {
        if ch == '`' {
            cur_run += 1;
            max_run = max_run.max(cur_run);
        } else {
            cur_run = 0;
        }
    }
    let fence_len = max_run + 1;
    let needs_padding = (content.starts_with('`') || content.ends_with('`'))
        || (content.starts_with(' ')
            && content.ends_with(' ')
            && content.chars().any(|c| c != ' '));
    for _ in 0..fence_len {
        out.push('`');
    }
    if needs_padding {
        out.push(' ');
    }
    out.push_str(content);
    if needs_padding {
        out.push(' ');
    }
    for _ in 0..fence_len {
        out.push('`');
    }
}

fn emit_angle_url(url: &str, out: &mut String) {
    out.push('<');
    for ch in url.chars() {
        if matches!(ch, '<' | '>' | '\\') {
            out.push('\\');
        }
        out.push(ch);
    }
    out.push('>');
}

fn emit_inline_nodes<'a, F>(
    nodes: &[InlineNode],
    at_line_start: bool,
    mentions: Option<&HashMap<String, String>>,
    resolve_name: &F,
    out: &mut String,
) where
    F: Fn(&str) -> Option<&'a str>,
{
    for (idx, node) in nodes.iter().enumerate() {
        let line_start = at_line_start && idx == 0;
        match node {
            InlineNode::Text(content) => escape_md_text(content, line_start, out),
            InlineNode::Bold(children) => {
                out.push_str("**");
                emit_inline_nodes(children, false, mentions, resolve_name, out);
                out.push_str("**");
            }
            InlineNode::Italic(children) => {
                out.push('_');
                emit_inline_nodes(children, false, mentions, resolve_name, out);
                out.push('_');
            }
            InlineNode::Strike(children) => {
                out.push_str("~~");
                emit_inline_nodes(children, false, mentions, resolve_name, out);
                out.push_str("~~");
            }
            InlineNode::Code(content) => emit_inline_code(content, out),
            InlineNode::Link { href, label } => {
                out.push('[');
                escape_md_text(label, false, out);
                out.push_str("](");
                emit_angle_url(href, out);
                out.push(')');
            }
            InlineNode::Mention { id, raw } => {
                let display = resolve_mention_display(id, raw, mentions, resolve_name);
                let safe_id: String = id.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
                out.push_str("**[");
                escape_md_text(&display, false, out);
                out.push_str("](<wa-mention:");
                out.push_str(&safe_id);
                out.push_str(">)**");
            }
        }
    }
}

fn emit_fenced_code_block(content: &str, out: &mut String) {
    let mut max_run = 0usize;
    let mut cur_run = 0usize;
    for ch in content.chars() {
        if ch == '`' {
            cur_run += 1;
            max_run = max_run.max(cur_run);
        } else {
            cur_run = 0;
        }
    }
    let fence_len = (max_run + 1).max(3);
    for _ in 0..fence_len {
        out.push('`');
    }
    out.push('\n');
    out.push_str(content);
    if !content.is_empty() && !content.ends_with('\n') {
        out.push('\n');
    }
    for _ in 0..fence_len {
        out.push('`');
    }
}

/// Converts WhatsApp formatted message text (with resolved mentions and safe URLs)
/// into sanitized CommonMark/GFM Markdown for `gpui_kit::component::text::TextView`.
pub fn format_message_to_markdown<'a, F>(
    text: &str,
    mentions: Option<&HashMap<String, String>>,
    resolve_name: F,
) -> String
where
    F: Fn(&str) -> Option<&'a str>,
{
    let blocks = parse_message_blocks(text);
    if blocks.is_empty() {
        return String::new();
    }

    let mut rendered_blocks = Vec::new();

    for block in blocks {
        match block {
            MessageBlock::CodeBlock(content) => {
                let mut s = String::new();
                emit_fenced_code_block(&content, &mut s);
                rendered_blocks.push(s);
            }
            MessageBlock::Blockquote(lines) => {
                let mut s = String::new();
                for (idx, line) in lines.iter().enumerate() {
                    if idx > 0 {
                        s.push_str("  \n");
                    }
                    s.push_str("> ");
                    emit_inline_nodes(line, true, mentions, &resolve_name, &mut s);
                }
                rendered_blocks.push(s);
            }
            MessageBlock::BulletList(items) => {
                let mut s = String::new();
                for (idx, item) in items.iter().enumerate() {
                    if idx > 0 {
                        s.push('\n');
                    }
                    s.push_str("- ");
                    emit_inline_nodes(item, true, mentions, &resolve_name, &mut s);
                }
                rendered_blocks.push(s);
            }
            MessageBlock::NumberedList { start, items } => {
                let mut s = String::new();
                for (idx, item) in items.iter().enumerate() {
                    if idx > 0 {
                        s.push('\n');
                    }
                    let num = start + idx;
                    s.push_str(&format!("{num}. "));
                    emit_inline_nodes(item, true, mentions, &resolve_name, &mut s);
                }
                rendered_blocks.push(s);
            }
            MessageBlock::Paragraph(lines) => {
                let mut current = String::new();
                let mut has_lines = false;
                for line in lines {
                    if line.is_empty() {
                        if has_lines {
                            rendered_blocks.push(std::mem::take(&mut current));
                            has_lines = false;
                        }
                        continue;
                    }
                    if has_lines {
                        current.push_str("  \n");
                    }
                    emit_inline_nodes(&line, true, mentions, &resolve_name, &mut current);
                    has_lines = true;
                }
                if has_lines {
                    rendered_blocks.push(current);
                }
            }
        }
    }

    rendered_blocks.join("\n\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_whatsapp_inline_formatting_and_nesting() {
        let nodes = parse_inline_nodes("Halo *tebal*, _miring_, ~coret~, dan `kode()`");
        assert_eq!(
            nodes,
            vec![
                InlineNode::Text("Halo ".into()),
                InlineNode::Bold(vec![InlineNode::Text("tebal".into())]),
                InlineNode::Text(", ".into()),
                InlineNode::Italic(vec![InlineNode::Text("miring".into())]),
                InlineNode::Text(", ".into()),
                InlineNode::Strike(vec![InlineNode::Text("coret".into())]),
                InlineNode::Text(", dan ".into()),
                InlineNode::Code("kode()".into()),
            ]
        );

        let nested = parse_inline_nodes("*_tebal miring_*");
        assert_eq!(
            nested,
            vec![InlineNode::Bold(vec![InlineNode::Italic(vec![
                InlineNode::Text("tebal miring".into())
            ])])]
        );
    }

    #[test]
    fn preserves_snake_case_math_and_markdown_punctuation() {
        assert_eq!(
            parse_inline_nodes("nama_variabel_ini bukan miring dan 2 * 3 * 4"),
            vec![InlineNode::Text(
                "nama_variabel_ini bukan miring dan 2 * 3 * 4".into()
            )]
        );

        let md = format_message_to_markdown(
            "nama_variabel #tag $10 dan $20\n---",
            None,
            |_| None,
        );
        assert_eq!(md, "nama\\_variabel \\#tag \\$10 dan \\$20  \n\\---");
    }

    #[test]
    fn parses_blocks_without_formatting_inside_code_blocks() {
        let input = "> kutipan *tebal*\n> baris dua\n- satu\n* dua\n3. tiga\n4. empat\n```\n*bukan tebal*\n```";
        let blocks = parse_message_blocks(input);
        assert_eq!(
            blocks,
            vec![
                MessageBlock::Blockquote(vec![
                    vec![
                        InlineNode::Text("kutipan ".into()),
                        InlineNode::Bold(vec![InlineNode::Text("tebal".into())]),
                    ],
                    vec![InlineNode::Text("baris dua".into())],
                ]),
                MessageBlock::BulletList(vec![
                    vec![InlineNode::Text("satu".into())],
                    vec![InlineNode::Text("dua".into())],
                ]),
                MessageBlock::NumberedList {
                    start: 3,
                    items: vec![
                        vec![InlineNode::Text("tiga".into())],
                        vec![InlineNode::Text("empat".into())],
                    ],
                },
                MessageBlock::CodeBlock("*bukan tebal*".into()),
            ]
        );
    }

    #[test]
    fn detects_safe_urls_and_rejects_unsafe_schemes() {
        assert_eq!(
            to_safe_href("www.example.com/path"),
            Some("https://www.example.com/path".to_string())
        );
        assert_eq!(to_safe_href("javascript:alert(1)"), None);
        assert_eq!(to_safe_href("data:text/html,hi"), None);

        let nodes = parse_inline_nodes(
            "Lihat (https://en.wikipedia.org/wiki/Foo_(bar)), www.google.com!",
        );
        assert_eq!(
            nodes,
            vec![
                InlineNode::Text("Lihat (".into()),
                InlineNode::Link {
                    href: "https://en.wikipedia.org/wiki/Foo_(bar)".into(),
                    label: "https://en.wikipedia.org/wiki/Foo_(bar)".into(),
                },
                InlineNode::Text("), ".into()),
                InlineNode::Link {
                    href: "https://www.google.com/".into(),
                    label: "www.google.com".into(),
                },
                InlineNode::Text("!".into()),
            ]
        );
    }

    #[test]
    fn parses_mentions_ignores_emails_and_replaces_names() {
        let nodes = parse_inline_nodes(
            "Halo @628123456789 dan @249164207379066@lid serta @ALL, email user@12345678",
        );
        assert_eq!(
            nodes,
            vec![
                InlineNode::Text("Halo ".into()),
                InlineNode::Mention {
                    id: "628123456789".into(),
                    raw: "@628123456789".into(),
                },
                InlineNode::Text(" dan ".into()),
                InlineNode::Mention {
                    id: "249164207379066".into(),
                    raw: "@249164207379066@lid".into(),
                },
                InlineNode::Text(" serta ".into()),
                InlineNode::Mention {
                    id: "all".into(),
                    raw: "@ALL".into(),
                },
                InlineNode::Text(", email user@12345678".into()),
            ]
        );

        let contacts = vec![Contact {
            id: "628123456789@s.whatsapp.net".into(),
            name: Some("Budi".into()),
            push_name: None,
            verified_name: None,
            phone: Some("628123456789@s.whatsapp.net".into()),
            lid: Some("249164207379066@lid".into()),
            profile_pic_url: None,
        }];
        let lookup = build_mention_lookup(&contacts, &[]);
        assert_eq!(lookup.get("628123456789").map(String::as_str), Some("Budi"));
        assert_eq!(
            lookup.get("249164207379066").map(String::as_str),
            Some("Budi")
        );

        let replaced = replace_mentions_with_names(
            "Halo @249164207379066@lid, email a@628123456789",
            |id| lookup.get(id).map(String::as_str),
        );
        assert_eq!(replaced, "Halo @Budi, email a@628123456789");

        let mut msg_mentions = HashMap::new();
        msg_mentions.insert("628999999999".to_string(), "Siti".to_string());
        let md = format_message_to_markdown(
            "Ping @628999999999 & @249164207379066@lid *penting* ~batal~",
            Some(&msg_mentions),
            |id| lookup.get(id).map(String::as_str),
        );
        assert_eq!(
            md,
            "Ping **[@Siti](<wa-mention:628999999999>)** \\& **[@Budi](<wa-mention:249164207379066>)** **penting** ~~batal~~"
        );
    }

    #[test]
    fn handles_utf8_emoji_and_multibyte_boundaries_safely() {
        let nodes = parse_inline_nodes("Assalamu'alaikum 🙏 *semangat* cek https://example.com dan @628123456789");
        assert!(matches!(nodes[1], InlineNode::Bold(_)));
        assert!(matches!(nodes[3], InlineNode::Link { .. }));
        assert!(matches!(nodes[5], InlineNode::Mention { .. }));
    }

    #[test]
    fn composer_formatting_wraps_unwraps_and_handles_lists() {
        // Wrap selection
        let (out, sel) = apply_composer_format("halo dunia", 5..10, ComposerFormat::Bold);
        assert_eq!(out, "halo *dunia*");
        assert_eq!(sel, 6..11);

        // Toggle unwrap
        let (out2, sel2) = apply_composer_format(&out, sel, ComposerFormat::Bold);
        assert_eq!(out2, "halo dunia");
        assert_eq!(sel2, 5..10);

        // Empty selection places cursor inside markers
        let (out3, sel3) = apply_composer_format("tes ", 4..4, ComposerFormat::Italic);
        assert_eq!(out3, "tes __");
        assert_eq!(sel3, 5..5);

        // Multi-line bullet and numbered
        let (out4, _) = apply_composer_format("satu\ndua", 0..8, ComposerFormat::NumberedList);
        assert_eq!(out4, "1. satu\n2. dua");
        let (out5, _) = apply_composer_format(&out4, 0..out4.len(), ComposerFormat::NumberedList);
        assert_eq!(out5, "satu\ndua");

        // Detection
        assert!(has_whatsapp_formatting("*tebal*"));
        assert!(has_whatsapp_formatting("- item"));
        assert!(!has_whatsapp_formatting("halo biasa saja"));
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ComposerFormat {
    Bold,
    Italic,
    Strike,
    InlineCode,
    CodeBlock,
    Quote,
    BulletList,
    NumberedList,
}

fn clamp_char_boundary(s: &str, mut idx: usize) -> usize {
    idx = idx.min(s.len());
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

fn apply_inline_format(
    text: &str,
    start: usize,
    end: usize,
    marker: char,
) -> (String, std::ops::Range<usize>) {
    let m_len = marker.len_utf8();
    let selected = &text[start..end];

    if selected.len() >= m_len * 2
        && selected.starts_with(marker)
        && selected.ends_with(marker)
    {
        let inner = &selected[m_len..selected.len() - m_len];
        let mut out = String::with_capacity(text.len() - m_len * 2);
        out.push_str(&text[..start]);
        out.push_str(inner);
        out.push_str(&text[end..]);
        return (out, start..start + inner.len());
    }

    if start >= m_len
        && text[start - m_len..start].starts_with(marker)
        && text[end..].starts_with(marker)
    {
        let mut out = String::with_capacity(text.len() - m_len * 2);
        out.push_str(&text[..start - m_len]);
        out.push_str(selected);
        out.push_str(&text[end + m_len..]);
        return (out, (start - m_len)..(end - m_len));
    }

    let mut out = String::with_capacity(text.len() + m_len * 2);
    out.push_str(&text[..start]);
    out.push(marker);
    out.push_str(selected);
    out.push(marker);
    out.push_str(&text[end..]);

    if start == end {
        let pos = start + m_len;
        (out, pos..pos)
    } else {
        (out, (start + m_len)..(end + m_len))
    }
}

fn apply_code_block_format(
    text: &str,
    start: usize,
    end: usize,
) -> (String, std::ops::Range<usize>) {
    let selected = &text[start..end];
    if let Some(inner) = selected
        .strip_prefix("```\n")
        .and_then(|s| s.strip_suffix("\n```"))
    {
        let mut out = String::with_capacity(text.len());
        out.push_str(&text[..start]);
        out.push_str(inner);
        out.push_str(&text[end..]);
        return (out, start..start + inner.len());
    }

    let open = "```\n";
    let close = "\n```";
    let mut out = String::with_capacity(text.len() + open.len() + close.len());
    out.push_str(&text[..start]);
    out.push_str(open);
    out.push_str(selected);
    out.push_str(close);
    out.push_str(&text[end..]);

    if start == end {
        let pos = start + open.len();
        (out, pos..pos)
    } else {
        (out, (start + open.len())..(end + open.len()))
    }
}

fn strip_numbered_prefix(line: &str) -> Option<&str> {
    let digits = line.bytes().take_while(|b| b.is_ascii_digit()).count();
    if digits == 0 {
        return None;
    }
    line[digits..].strip_prefix(". ")
}

fn apply_line_prefix_format(
    text: &str,
    start: usize,
    end: usize,
    format: ComposerFormat,
) -> (String, std::ops::Range<usize>) {
    let line_start = text[..start].rfind('\n').map_or(0, |idx| idx + 1);
    let search_from = if end > start && text[..end].ends_with('\n') {
        end - 1
    } else {
        end
    };
    let line_end = text[search_from..]
        .find('\n')
        .map_or(text.len(), |rel| search_from + rel);

    let block = &text[line_start..line_end];
    let lines: Vec<&str> = block.split('\n').collect();
    let all_prefixed = lines.iter().all(|line| match format {
        ComposerFormat::Quote => line.starts_with("> "),
        ComposerFormat::BulletList => line.starts_with("- ") || line.starts_with("* "),
        ComposerFormat::NumberedList => strip_numbered_prefix(line).is_some(),
        _ => false,
    });

    let transformed: Vec<String> = lines
        .iter()
        .enumerate()
        .map(|(i, line)| {
            if all_prefixed {
                match format {
                    ComposerFormat::Quote => line.strip_prefix("> ").unwrap_or(line).to_string(),
                    ComposerFormat::BulletList => line
                        .strip_prefix("- ")
                        .or_else(|| line.strip_prefix("* "))
                        .unwrap_or(line)
                        .to_string(),
                    ComposerFormat::NumberedList => {
                        strip_numbered_prefix(line).unwrap_or(line).to_string()
                    }
                    _ => (*line).to_string(),
                }
            } else {
                match format {
                    ComposerFormat::Quote => format!("> {line}"),
                    ComposerFormat::BulletList => format!("- {line}"),
                    ComposerFormat::NumberedList => format!("{}. {line}", i + 1),
                    _ => (*line).to_string(),
                }
            }
        })
        .collect();

    let replacement = transformed.join("\n");
    let mut out = String::with_capacity(text.len() + replacement.len());
    out.push_str(&text[..line_start]);
    out.push_str(&replacement);
    out.push_str(&text[line_end..]);

    if start == end {
        let new_len = replacement.len() as isize;
        let old_len = block.len() as isize;
        let pos = ((start as isize + (new_len - old_len)).max(line_start as isize)) as usize;
        let pos = clamp_char_boundary(&out, pos);
        (out, pos..pos)
    } else {
        (out, line_start..line_start + replacement.len())
    }
}

/// Applies WhatsApp Markdown formatting at a UTF-8 byte range, returning updated text and selection range.
pub fn apply_composer_format(
    text: &str,
    range: std::ops::Range<usize>,
    format: ComposerFormat,
) -> (String, std::ops::Range<usize>) {
    let s = clamp_char_boundary(text, range.start.min(range.end));
    let e = clamp_char_boundary(text, range.start.max(range.end));

    match format {
        ComposerFormat::Bold => apply_inline_format(text, s, e, '*'),
        ComposerFormat::Italic => apply_inline_format(text, s, e, '_'),
        ComposerFormat::Strike => apply_inline_format(text, s, e, '~'),
        ComposerFormat::InlineCode => apply_inline_format(text, s, e, '`'),
        ComposerFormat::CodeBlock => apply_code_block_format(text, s, e),
        ComposerFormat::Quote | ComposerFormat::BulletList | ComposerFormat::NumberedList => {
            apply_line_prefix_format(text, s, e, format)
        }
    }
}

/// Returns true if the message draft contains WhatsApp formatting syntax worth previewing.
pub fn has_whatsapp_formatting(text: &str) -> bool {
    if text.trim().is_empty() {
        return false;
    }
    let blocks = parse_message_blocks(text);
    blocks.iter().any(|block| match block {
        MessageBlock::CodeBlock(_)
        | MessageBlock::Blockquote(_)
        | MessageBlock::BulletList(_)
        | MessageBlock::NumberedList { .. } => true,
        MessageBlock::Paragraph(lines) => lines.iter().any(|line_nodes| {
            line_nodes.iter().any(|node| {
                matches!(
                    node,
                    InlineNode::Bold(_)
                        | InlineNode::Italic(_)
                        | InlineNode::Strike(_)
                        | InlineNode::Code(_)
                )
            })
        }),
    })
}
