//! OpenAI-compatible response decoding and output validation.

use std::io;

use serde::Deserialize;
use serde_json::Value;
use takos_agent_engine::model::{ModelOutput, ModelUsage, ToolCallRequest};

use crate::usage::UsageTracker;
use crate::AppResult;

// Keep the provider response contract at or below the Worker complete-run
// validator. Reject before the engine executes any returned tool call so a
// valid provider response can always be committed atomically afterward.
const MODEL_MAX_ASSISTANT_CONTENT_BYTES: usize = 512 * 1024;
pub(super) const MODEL_MAX_TOOL_CALLS: usize = 16;
const MODEL_MAX_TOOL_CALL_ID_BYTES: usize = 256;
const MODEL_MAX_TOOL_NAME_BYTES: usize = 256;
pub(super) const MODEL_MAX_TOOL_ARGUMENT_BYTES: usize = 256 * 1024;

pub(super) fn decode_openai_response(
    text: &str,
    usage_tracker: &UsageTracker,
) -> AppResult<ModelOutput> {
    let body: OpenAiChatCompletionResponse = serde_json::from_str(text).map_err(|err| {
        // The raw body may contain a reflected credential; redact before it
        // becomes an error string that is logged / persisted.
        io::Error::other(format!(
            "failed to decode OpenAI response: {err}; body={}",
            sanitize_provider_error_body(text)
        ))
    })?;
    let choice = body
        .choices
        .into_iter()
        .next()
        .ok_or_else(|| io::Error::other("OpenAI-compatible upstream returned no choices"))?;

    // prompt_tokens is the TOTAL prompt tokens (cached + uncached);
    // prompt_tokens_details.cached_tokens is the cached subset. Record it for
    // billing AND surface it on ModelOutput so the engine can reconcile its
    // token estimate against ground truth.
    let model_usage = body.usage.as_ref().map(|usage| {
        let cached = usage
            .prompt_tokens_details
            .as_ref()
            .map_or(0, |details| details.cached_tokens);
        usage_tracker.record(usage.prompt_tokens, usage.completion_tokens, cached);
        ModelUsage {
            input_tokens: usage.prompt_tokens as u32,
            output_tokens: usage.completion_tokens as u32,
            cached_input_tokens: cached as u32,
        }
    });

    let raw_tool_calls = choice.message.tool_calls.unwrap_or_default();
    if raw_tool_calls.len() > MODEL_MAX_TOOL_CALLS {
        return Err(io::Error::other(format!(
            "OpenAI-compatible upstream returned more than {MODEL_MAX_TOOL_CALLS} tool calls"
        ))
        .into());
    }
    let mut tool_calls = Vec::with_capacity(raw_tool_calls.len());
    for (index, call) in raw_tool_calls.into_iter().enumerate() {
        if call.id.is_empty() || call.id.len() > MODEL_MAX_TOOL_CALL_ID_BYTES {
            return Err(io::Error::other(format!(
                "OpenAI-compatible upstream returned an invalid tool call id at index {index}"
            ))
            .into());
        }
        if call.function.name.is_empty() || call.function.name.len() > MODEL_MAX_TOOL_NAME_BYTES {
            return Err(io::Error::other(format!(
                "OpenAI-compatible upstream returned an invalid tool name at index {index}"
            ))
            .into());
        }
        if call.function.arguments.len() > MODEL_MAX_TOOL_ARGUMENT_BYTES {
            return Err(io::Error::other(format!(
                "OpenAI-compatible upstream returned oversized tool arguments at index {index}"
            ))
            .into());
        }
        let arguments = serde_json::from_str::<Value>(&call.function.arguments).map_err(|_| {
            io::Error::other(format!(
                "OpenAI-compatible upstream returned invalid tool argument JSON at index {index}"
            ))
        })?;
        if !arguments.is_object() {
            return Err(io::Error::other(format!(
                "OpenAI-compatible upstream returned non-object tool arguments at index {index}"
            ))
            .into());
        }
        tool_calls.push(ToolCallRequest {
            id: Some(call.id),
            name: call.function.name,
            arguments,
        });
    }

    let assistant_message = flatten_message_content(choice.message.content);
    if assistant_message
        .as_ref()
        .is_some_and(|content| content.len() > MODEL_MAX_ASSISTANT_CONTENT_BYTES)
    {
        return Err(io::Error::other(format!(
            "OpenAI-compatible upstream returned assistant content larger than {MODEL_MAX_ASSISTANT_CONTENT_BYTES} UTF-8 bytes"
        ))
        .into());
    }

    Ok(ModelOutput {
        assistant_message,
        tool_calls,
        usage: model_usage,
    })
}

pub(super) fn sanitize_provider_error_body(body: &str) -> String {
    const MAX_ERROR_BODY_CHARS: usize = 512;
    // Use the shared strong redactor (provider keys, AWS ids, JWTs, Bearer
    // pairs, emails) — NOT a `sk-`-only scrub — so a non-OpenAI provider key or
    // a reflected Authorization header in the upstream error body is removed
    // before the message reaches logs / persisted run records.
    let redacted = crate::redaction::redact_secret_text(body);
    if redacted.chars().count() <= MAX_ERROR_BODY_CHARS {
        return redacted;
    }
    let mut truncated = redacted
        .chars()
        .take(MAX_ERROR_BODY_CHARS)
        .collect::<String>();
    truncated.push_str("...");
    truncated
}

fn flatten_message_content(content: Option<Value>) -> Option<String> {
    let content = content?;
    match content {
        Value::String(text) => Some(text),
        Value::Array(parts) => {
            let mut lines = Vec::new();
            for part in parts {
                match part {
                    Value::Object(map) => {
                        if let Some(Value::String(text)) = map.get("text") {
                            lines.push(text.clone());
                        } else if let Some(Value::String(text)) = map.get("content") {
                            lines.push(text.clone());
                        }
                    }
                    Value::String(text) => lines.push(text),
                    _ => {}
                }
            }
            if lines.is_empty() {
                None
            } else {
                Some(lines.join("\n"))
            }
        }
        other => Some(other.to_string()),
    }
}

#[derive(Debug, Deserialize)]
struct OpenAiChatCompletionResponse {
    choices: Vec<OpenAiChoice>,
    usage: Option<OpenAiUsage>,
}

#[derive(Debug, Deserialize)]
struct OpenAiChoice {
    message: OpenAiResponseMessage,
}

#[derive(Debug, Deserialize)]
struct OpenAiResponseMessage {
    content: Option<Value>,
    tool_calls: Option<Vec<OpenAiToolCall>>,
}

#[derive(Debug, Deserialize)]
struct OpenAiToolCall {
    id: String,
    function: OpenAiToolFunction,
}

#[derive(Debug, Deserialize)]
struct OpenAiToolFunction {
    name: String,
    arguments: String,
}

#[derive(Debug, Deserialize)]
struct OpenAiUsage {
    prompt_tokens: usize,
    completion_tokens: usize,
    // Some OpenAI-compatible upstreams report the cached subset of prompt_tokens.
    #[serde(default)]
    prompt_tokens_details: Option<OpenAiPromptTokensDetails>,
}

#[derive(Debug, Deserialize, Default)]
struct OpenAiPromptTokensDetails {
    #[serde(default)]
    cached_tokens: usize,
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::*;
    use crate::usage::UsageTracker;

    #[test]
    fn tool_arguments_fail_closed_instead_of_becoming_raw_model_control_data() {
        let usage = UsageTracker::default();
        let response = |arguments: &str| {
            json!({
                "choices": [{
                    "message": {
                        "content": null,
                        "tool_calls": [{
                            "id": "call-1",
                            "function": { "name": "toolbox", "arguments": arguments }
                        }]
                    }
                }]
            })
            .to_string()
        };

        let invalid = decode_openai_response(&response("{not-json"), &usage)
            .expect_err("invalid JSON must fail closed");
        assert!(invalid.to_string().contains("invalid tool argument JSON"));
        assert!(!invalid.to_string().contains("{not-json"));

        let non_object = decode_openai_response(&response("[1,2,3]"), &usage)
            .expect_err("non-object arguments must fail closed");
        assert!(non_object.to_string().contains("non-object tool arguments"));
    }

    #[test]
    fn tool_call_response_fields_and_fanout_are_bounded() {
        let usage = UsageTracker::default();
        let response = |calls: Value| {
            json!({
                "choices": [{
                    "message": { "content": null, "tool_calls": calls }
                }]
            })
            .to_string()
        };
        let call = |id: String, name: String, arguments: String| {
            json!({
                "id": id,
                "function": { "name": name, "arguments": arguments }
            })
        };

        let too_many = (0..=MODEL_MAX_TOOL_CALLS)
            .map(|index| {
                call(
                    format!("call-{index}"),
                    "toolbox".to_string(),
                    "{}".to_string(),
                )
            })
            .collect::<Vec<_>>();
        assert!(decode_openai_response(&response(json!(too_many)), &usage)
            .expect_err("tool fanout must be bounded")
            .to_string()
            .contains("more than"));

        let long_id = "i".repeat(MODEL_MAX_TOOL_CALL_ID_BYTES + 1);
        assert!(decode_openai_response(
            &response(json!([call(
                long_id,
                "toolbox".to_string(),
                "{}".to_string()
            )])),
            &usage
        )
        .expect_err("tool id must be bounded")
        .to_string()
        .contains("invalid tool call id"));

        let long_name = "n".repeat(MODEL_MAX_TOOL_NAME_BYTES + 1);
        assert!(decode_openai_response(
            &response(json!([call(
                "call-1".to_string(),
                long_name,
                "{}".to_string()
            )])),
            &usage
        )
        .expect_err("tool name must be bounded")
        .to_string()
        .contains("invalid tool name"));

        let oversized_arguments = format!(
            "{{\"value\":\"{}\"}}",
            "x".repeat(MODEL_MAX_TOOL_ARGUMENT_BYTES)
        );
        assert!(decode_openai_response(
            &response(json!([call(
                "call-1".to_string(),
                "toolbox".to_string(),
                oversized_arguments
            )])),
            &usage
        )
        .expect_err("tool arguments must be bounded")
        .to_string()
        .contains("oversized tool arguments"));
    }

    #[test]
    fn assistant_content_matches_the_worker_terminal_contract() {
        let usage = UsageTracker::default();
        let oversized = "x".repeat(MODEL_MAX_ASSISTANT_CONTENT_BYTES + 1);
        let response = json!({
            "choices": [{
                "message": { "content": oversized, "tool_calls": [] }
            }]
        })
        .to_string();

        let error = decode_openai_response(&response, &usage)
            .expect_err("assistant content beyond complete-run must fail before tool execution");
        assert!(error.to_string().contains("assistant content larger than"));
    }

    #[test]
    fn provider_error_body_redacts_secret_like_tokens_and_truncates() {
        let body = format!("bad key sk-secret {}", "x".repeat(700));
        let sanitized = sanitize_provider_error_body(&body);

        assert!(!sanitized.contains("sk-secret"));
        assert!(sanitized.contains("<redacted>"));
        assert!(sanitized.ends_with("..."));
    }
}
