//! Worker-owned durable transcript normalization for a single agent run.
//!
//! Keep the current user message out of history because SessionRequest carries
//! it separately. Retain complete tool call/result groups in their original
//! order so the model never receives orphaned tool responses.

use takos_agent_engine::model::{ConversationMessage, ConversationRole, ToolCallRequest};

use crate::control_rpc::HistoryMessage;

pub fn last_user_message(history: &[HistoryMessage], fallback: Option<&str>) -> Option<String> {
    history
        .iter()
        .rev()
        .find(|message| message.role == "user" && !message.content.trim().is_empty())
        .map(|message| message.content.clone())
        .or_else(|| fallback.map(str::to_string))
}

/// Normalize the control-plane's canonical history into the engine's
/// provider-neutral transcript and exclude the current user message. The
/// current message is carried separately by `SessionRequest`, so keeping it in
/// both places would duplicate the prompt and break tool-message ordering.
#[must_use]
pub fn durable_history_before_current(
    history: &[HistoryMessage],
    current_user_message: &str,
) -> Vec<ConversationMessage> {
    let last_user_index = history
        .iter()
        .rposition(|message| message.role == "user" && !message.content.trim().is_empty());
    let current_user_index = last_user_index
        .filter(|&index| history[index].content.trim() == current_user_message.trim());
    let prior = current_user_index.map_or(history, |index| &history[..index]);
    let normalized = prior.iter().filter_map(normalize_history_message).collect();
    coherent_conversation_history(normalized)
}

fn coherent_conversation_history(messages: Vec<ConversationMessage>) -> Vec<ConversationMessage> {
    let mut coherent = Vec::with_capacity(messages.len());
    let mut index = 0;
    while index < messages.len() {
        let message = &messages[index];
        if message.role == ConversationRole::Tool {
            index += 1;
            continue;
        }
        if message.role != ConversationRole::Assistant || message.tool_calls.is_empty() {
            coherent.push(message.clone());
            index += 1;
            continue;
        }

        let call_ids = message
            .tool_calls
            .iter()
            .filter_map(|call| call.id.as_deref())
            .filter(|id| !id.is_empty())
            .collect::<Vec<_>>();
        let expected_ids = call_ids
            .iter()
            .copied()
            .collect::<std::collections::HashSet<_>>();
        let mut seen_ids = std::collections::HashSet::new();
        let mut matched_results = Vec::new();
        let mut next_index = index + 1;
        while next_index < messages.len() && messages[next_index].role == ConversationRole::Tool {
            let result = &messages[next_index];
            if let Some(id) = result.tool_call_id.as_deref() {
                if expected_ids.contains(id) && seen_ids.insert(id) {
                    matched_results.push(result.clone());
                }
            }
            next_index += 1;
        }

        let complete = call_ids.len() == message.tool_calls.len()
            && expected_ids.len() == call_ids.len()
            && seen_ids.len() == expected_ids.len();
        if complete {
            coherent.push(message.clone());
            coherent.extend(matched_results);
        } else if !message.content.trim().is_empty() {
            let mut plain = message.clone();
            plain.tool_calls.clear();
            coherent.push(plain);
        }
        index = next_index;
    }
    coherent
}

fn normalize_history_message(message: &HistoryMessage) -> Option<ConversationMessage> {
    let role = match message.role.as_str() {
        "system" => ConversationRole::System,
        "user" => ConversationRole::User,
        "assistant" => ConversationRole::Assistant,
        "tool" => ConversationRole::Tool,
        _ => return None,
    };
    let tool_calls = message
        .tool_calls
        .iter()
        .filter_map(normalize_history_tool_call)
        .collect();
    Some(ConversationMessage {
        role,
        content: message.content.clone(),
        tool_call_id: message.tool_call_id.clone(),
        tool_calls,
    })
}

fn normalize_history_tool_call(value: &serde_json::Value) -> Option<ToolCallRequest> {
    let object = value.as_object()?;
    // The Takos canonical wire shape is flat `{ id, name, arguments }`.
    // Accept the older OpenAI-shaped nested form while persisted pre-migration
    // history ages out, but never emit it as the product contract.
    let legacy_function = object
        .get("function")
        .and_then(serde_json::Value::as_object);
    let name = object
        .get("name")
        .and_then(serde_json::Value::as_str)
        .or_else(|| {
            legacy_function?
                .get("name")
                .and_then(serde_json::Value::as_str)
        })?
        .trim();
    if name.is_empty() {
        return None;
    }
    let arguments_value = object
        .get("arguments")
        .or_else(|| legacy_function.and_then(|function| function.get("arguments")));
    let arguments = match arguments_value {
        Some(serde_json::Value::String(raw)) => {
            serde_json::from_str(raw).unwrap_or_else(|_| serde_json::json!({ "_raw": raw }))
        }
        Some(value) => value.clone(),
        None => serde_json::json!({}),
    };
    let arguments = if arguments.is_object() {
        arguments
    } else {
        serde_json::json!({ "_raw": arguments })
    };
    Some(ToolCallRequest {
        id: object
            .get("id")
            .and_then(serde_json::Value::as_str)
            .map(str::to_string),
        name: name.to_string(),
        arguments,
    })
}

#[cfg(test)]
mod tests {
    use super::{durable_history_before_current, normalize_history_tool_call};
    use crate::control_rpc::HistoryMessage;
    use serde_json::json;
    use takos_agent_engine::model::ConversationRole;

    #[test]
    fn durable_history_is_structured_and_excludes_current_user() {
        let history = vec![
            HistoryMessage {
                role: "system".to_string(),
                content: "summary".to_string(),
                ..Default::default()
            },
            HistoryMessage {
                role: "assistant".to_string(),
                content: String::new(),
                tool_calls: vec![json!({
                    "id": "call-1",
                    "name": "web_fetch",
                    "arguments": { "url": "https://example.com" }
                })],
                tool_call_id: None,
            },
            HistoryMessage {
                role: "tool".to_string(),
                content: "ok".to_string(),
                tool_calls: Vec::new(),
                tool_call_id: Some("call-1".to_string()),
            },
            HistoryMessage {
                role: "user".to_string(),
                content: "current request".to_string(),
                ..Default::default()
            },
        ];

        let normalized = durable_history_before_current(&history, "current request");
        assert_eq!(normalized.len(), 3);
        assert_eq!(normalized[0].role, ConversationRole::System);
        assert_eq!(normalized[1].tool_calls[0].id.as_deref(), Some("call-1"));
        assert_eq!(normalized[2].tool_call_id.as_deref(), Some("call-1"));
        assert!(normalized
            .iter()
            .all(|message| message.content != "current request"));
    }

    #[test]
    fn history_tool_call_normalizer_accepts_flat_and_legacy_nested_shapes() {
        let flat = normalize_history_tool_call(&json!({
            "id": "flat-1",
            "name": "web_fetch",
            "arguments": { "url": "https://example.com" }
        }))
        .expect("flat canonical call must parse");
        assert_eq!(flat.id.as_deref(), Some("flat-1"));
        assert_eq!(flat.name, "web_fetch");
        assert_eq!(flat.arguments["url"], "https://example.com");

        let legacy = normalize_history_tool_call(&json!({
            "id": "legacy-1",
            "type": "function",
            "function": {
                "name": "web_fetch",
                "arguments": "{\"url\":\"https://example.org\"}"
            }
        }))
        .expect("legacy nested call must remain readable during migration");
        assert_eq!(legacy.id.as_deref(), Some("legacy-1"));
        assert_eq!(legacy.arguments["url"], "https://example.org");
    }

    #[test]
    fn durable_history_drops_orphan_and_incomplete_tool_messages() {
        let history = vec![
            HistoryMessage {
                role: "tool".to_string(),
                content: "orphan".to_string(),
                tool_call_id: Some("old".to_string()),
                ..Default::default()
            },
            HistoryMessage {
                role: "assistant".to_string(),
                content: String::new(),
                tool_calls: vec![
                    json!({ "id": "call-a", "name": "read_a", "arguments": {} }),
                    json!({ "id": "call-b", "name": "read_b", "arguments": {} }),
                ],
                tool_call_id: None,
            },
            HistoryMessage {
                role: "tool".to_string(),
                content: "only a".to_string(),
                tool_call_id: Some("call-a".to_string()),
                ..Default::default()
            },
            HistoryMessage {
                role: "user".to_string(),
                content: "previous request".to_string(),
                ..Default::default()
            },
        ];

        let normalized = durable_history_before_current(&history, "current request");

        assert_eq!(normalized.len(), 1);
        assert_eq!(normalized[0].role, ConversationRole::User);
        assert_eq!(normalized[0].content, "previous request");
    }

    #[test]
    fn durable_history_keeps_last_user_when_current_message_is_not_in_history() {
        let history = vec![HistoryMessage {
            role: "user".to_string(),
            content: "previous request".to_string(),
            ..Default::default()
        }];

        let normalized = durable_history_before_current(&history, "current request");

        assert_eq!(normalized.len(), 1);
        assert_eq!(normalized[0].content, "previous request");
    }
}
