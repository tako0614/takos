use std::collections::HashSet;
use std::io;

use serde_json::{json, Value};
use takos_agent_engine::model::{ConversationMessage, ConversationRole, ToolCallRequest};

use crate::AppResult;

pub(super) fn build_terminal_transcript_messages(
    turn_messages: &[ConversationMessage],
    final_message: Option<String>,
    incomplete_tool_result: Option<&str>,
) -> AppResult<Vec<Value>> {
    let mut transcript = Vec::with_capacity(turn_messages.len() + 1);
    let mut pending_tool_call_ids = Vec::new();
    let mut seen_tool_call_ids = HashSet::new();
    for message in turn_messages {
        let persisted = match message.role {
            ConversationRole::Assistant => {
                if !pending_tool_call_ids.is_empty() {
                    return Err(io::Error::other(
                        "engine started a new assistant turn before recording every tool result",
                    )
                    .into());
                }
                let calls = validate_tool_calls(&message.tool_calls, &seen_tool_call_ids)?;
                if message.tool_call_id.is_some() {
                    return Err(io::Error::other(
                        "engine returned a tool-result id on an assistant message",
                    )
                    .into());
                }

                let mut assistant = json!({
                    "role": "assistant",
                    "content": message.content,
                });
                if !calls.is_empty() {
                    let tool_calls: Vec<_> = calls
                        .into_iter()
                        .map(|(id, call)| {
                            seen_tool_call_ids.insert(id);
                            pending_tool_call_ids.push(id);
                            json!({
                                "id": id,
                                "name": call.name,
                                "arguments": call.arguments,
                            })
                        })
                        .collect();
                    assistant["tool_calls"] = json!(tool_calls);
                }
                assistant
            }
            ConversationRole::Tool => {
                if !message.tool_calls.is_empty() {
                    // Malformed call fields take precedence over rejecting the call list.
                    validate_tool_calls(&message.tool_calls, &seen_tool_call_ids)?;
                    return Err(io::Error::other(
                        "engine returned tool calls on a tool-result message",
                    )
                    .into());
                }
                let tool_call_id = message.tool_call_id.as_deref().ok_or_else(|| {
                    io::Error::other("engine returned a tool result without a correlation id")
                })?;
                let Some(index) = pending_tool_call_ids
                    .iter()
                    .position(|&pending| pending == tool_call_id)
                else {
                    return Err(io::Error::other(
                        "engine returned a tool result for an unknown correlation id",
                    )
                    .into());
                };
                pending_tool_call_ids.remove(index);
                json!({
                    "role": "tool",
                    "content": message.content,
                    "tool_call_id": tool_call_id,
                })
            }
            ConversationRole::System | ConversationRole::User => {
                return Err(io::Error::other(
                    "engine returned a non-terminal role in turn_messages",
                )
                .into());
            }
        };
        transcript.push(persisted);
    }

    if !pending_tool_call_ids.is_empty() {
        let Some(content) = incomplete_tool_result else {
            return Err(io::Error::other(
                "engine completed with tool calls that have no recorded result",
            )
            .into());
        };
        transcript.extend(pending_tool_call_ids.into_iter().map(|tool_call_id| {
            json!({
                "role": "tool",
                "content": content,
                "tool_call_id": tool_call_id,
            })
        }));
    }

    if let Some(content) = final_message {
        transcript.push(json!({
            "role": "assistant",
            "content": content,
        }));
    }
    Ok(transcript)
}

fn validate_tool_calls<'a>(
    calls: &'a [ToolCallRequest],
    seen_tool_call_ids: &HashSet<&str>,
) -> io::Result<Vec<(&'a str, &'a ToolCallRequest)>> {
    let mut batch_ids = HashSet::new();
    calls
        .iter()
        .map(|call| {
            let id = call.id.as_deref().ok_or_else(|| {
                io::Error::other("engine returned a tool call without a correlation id")
            })?;
            if !call.arguments.is_object() {
                return Err(io::Error::other(
                    "engine returned non-object tool call arguments",
                ));
            }
            if seen_tool_call_ids.contains(id) || !batch_ids.insert(id) {
                return Err(io::Error::other("engine reused a tool call correlation id"));
            }
            Ok((id, call))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::{
        build_terminal_transcript_messages, ConversationMessage, ConversationRole, ToolCallRequest,
    };
    use serde_json::json;

    #[test]
    fn failed_transcript_closes_a_trailing_incomplete_tool_batch() {
        let turn_messages = vec![ConversationMessage {
            role: ConversationRole::Assistant,
            content: String::new(),
            tool_call_id: None,
            tool_calls: vec![ToolCallRequest {
                id: Some("call-1".to_string()),
                name: "example_tool".to_string(),
                arguments: serde_json::json!({}),
            }],
        }];

        let transcript = build_terminal_transcript_messages(
            &turn_messages,
            Some("The agent run failed.".to_string()),
            Some("Tool execution failed before a result was recorded."),
        )
        .expect("failed run should produce a structurally complete transcript");

        assert_eq!(transcript.len(), 3);
        assert_eq!(transcript[0]["role"], "assistant");
        assert_eq!(transcript[1]["role"], "tool");
        assert_eq!(transcript[1]["tool_call_id"], "call-1");
        assert_eq!(transcript[2]["role"], "assistant");
        assert_eq!(transcript[2]["content"], "The agent run failed.");
    }

    #[test]
    fn successful_transcript_rejects_an_incomplete_tool_batch() {
        let turn_messages = vec![ConversationMessage {
            role: ConversationRole::Assistant,
            content: String::new(),
            tool_call_id: None,
            tool_calls: vec![ToolCallRequest {
                id: Some("call-1".to_string()),
                name: "example_tool".to_string(),
                arguments: serde_json::json!({}),
            }],
        }];

        assert!(
            build_terminal_transcript_messages(&turn_messages, Some("done".to_string()), None,)
                .is_err()
        );
    }

    #[test]
    fn non_terminal_role_takes_precedence_over_malformed_tool_fields() {
        for role in [ConversationRole::System, ConversationRole::User] {
            let message = ConversationMessage {
                role,
                content: String::new(),
                tool_call_id: Some("unknown".to_string()),
                tool_calls: vec![ToolCallRequest {
                    id: None,
                    name: "example_tool".to_string(),
                    arguments: json!(null),
                }],
            };

            let error = build_terminal_transcript_messages(&[message], None, None).unwrap_err();

            assert_eq!(
                error.to_string(),
                "engine returned a non-terminal role in turn_messages"
            );
        }
    }

    #[test]
    fn malformed_tool_calls_take_precedence_over_rejecting_a_tool_results_call_list() {
        let call = |id: Option<&str>, arguments| ToolCallRequest {
            id: id.map(str::to_owned),
            name: "example_tool".to_string(),
            arguments,
        };
        let assistant = ConversationMessage {
            role: ConversationRole::Assistant,
            content: String::new(),
            tool_call_id: None,
            tool_calls: vec![call(Some("seen"), json!({}))],
        };

        for (tool_calls, expected) in [
            (
                vec![call(None, json!(null))],
                "engine returned a tool call without a correlation id",
            ),
            (
                vec![call(Some("seen"), json!(null))],
                "engine returned non-object tool call arguments",
            ),
            (
                vec![call(Some("seen"), json!({}))],
                "engine reused a tool call correlation id",
            ),
            (
                vec![call(Some("new"), json!({})), call(Some("new"), json!({}))],
                "engine reused a tool call correlation id",
            ),
            (
                vec![call(Some("new"), json!({}))],
                "engine returned tool calls on a tool-result message",
            ),
        ] {
            let result = ConversationMessage {
                role: ConversationRole::Tool,
                content: String::new(),
                tool_call_id: None,
                tool_calls,
            };
            let error =
                build_terminal_transcript_messages(&[assistant.clone(), result], None, None)
                    .unwrap_err();

            assert_eq!(error.to_string(), expected);
        }
    }

    #[test]
    fn failed_transcript_preserves_the_order_of_pending_tool_results() {
        let messages = [
            ConversationMessage {
                role: ConversationRole::Assistant,
                content: String::new(),
                tool_call_id: None,
                tool_calls: ["call-z", "call-a", "call-m"]
                    .into_iter()
                    .map(|id| ToolCallRequest {
                        id: Some(id.to_string()),
                        name: "example_tool".to_string(),
                        arguments: json!({}),
                    })
                    .collect(),
            },
            ConversationMessage {
                role: ConversationRole::Tool,
                content: "recorded result".to_string(),
                tool_call_id: Some("call-a".to_string()),
                tool_calls: Vec::new(),
            },
        ];

        let transcript = build_terminal_transcript_messages(
            &messages,
            Some("The agent run failed.".to_string()),
            Some("unrecorded result"),
        )
        .unwrap();

        assert_eq!(
            json!(transcript),
            json!([
                {"role": "assistant", "content": "", "tool_calls": [
                    {"id": "call-z", "name": "example_tool", "arguments": {}},
                    {"id": "call-a", "name": "example_tool", "arguments": {}},
                    {"id": "call-m", "name": "example_tool", "arguments": {}}
                ]},
                {"role": "tool", "content": "recorded result", "tool_call_id": "call-a"},
                {"role": "tool", "content": "unrecorded result", "tool_call_id": "call-z"},
                {"role": "tool", "content": "unrecorded result", "tool_call_id": "call-m"},
                {"role": "assistant", "content": "The agent run failed."}
            ]),
        );
    }
}
