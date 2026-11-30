use std::collections::HashSet;
use std::io;

use serde_json::{json, Value};
use takos_agent_engine::domain::LoopStatus;
use takos_agent_engine::model::{ConversationMessage, ConversationRole};
use takos_agent_engine::SessionResponse;
use tracing::warn;

use crate::control_rpc::{is_run_authority_lost, ControlRpcClient, UsagePayload};
use crate::{redaction, AppResult};

/// Marks a failure to confirm the already-selected terminal outcome.
///
/// This is deliberately distinct from an execution/model failure: retrying a
/// second `failed` completion after an ambiguous `completed` commit would
/// corrupt the run's outcome. The task boundary logs this error and leaves the
/// same atomic completion available for replay/recovery.
#[derive(Debug)]
struct FinalizationError {
    source: Box<dyn std::error::Error + Send + Sync>,
}

impl FinalizationError {
    fn new(source: Box<dyn std::error::Error + Send + Sync>) -> Self {
        Self { source }
    }
}

impl std::fmt::Display for FinalizationError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            formatter,
            "run finalization remained unconfirmed: {}",
            self.source
        )
    }
}

impl std::error::Error for FinalizationError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(self.source.as_ref())
    }
}

pub(super) fn is_finalization_error(error: &(dyn std::error::Error + 'static)) -> bool {
    let mut current = Some(error);
    while let Some(source) = current {
        if source.downcast_ref::<FinalizationError>().is_some() {
            return true;
        }
        current = source.source();
    }
    false
}

pub(super) async fn handle_success(
    client: &ControlRpcClient,
    response: &SessionResponse,
    usage: UsagePayload,
) -> AppResult<()> {
    let status = run_status_for_loop(&response.status);
    let output = response.assistant_message.clone().unwrap_or_default();
    let terminal_error = match response.status {
        LoopStatus::TimedOut => Some("agent execution timed out"),
        LoopStatus::Failed => Some("agent execution failed"),
        LoopStatus::Cancelled => {
            Some("agent execution cancelled without control-plane cancellation")
        }
        _ => None,
    };
    let messages = build_terminal_transcript(response, terminal_error)?;
    if let Err(status_err) = client
        .complete_run(
            status,
            usage.clone(),
            Some(&output),
            terminal_error,
            messages,
        )
        .await
    {
        if is_run_authority_lost(status_err.as_ref()) {
            warn!(target: "takos_agent", run_id = client.run_id(), error = %status_err, "executor lease lost during atomic run finalization; skipping stale outcome");
            return Ok(());
        }
        return Err(Box::new(FinalizationError::new(status_err)));
    }
    Ok(())
}

pub(super) async fn handle_failure(
    client: &ControlRpcClient,
    err: &(impl std::fmt::Display + ?Sized),
    usage: UsagePayload,
    turn_messages: Option<&[ConversationMessage]>,
) -> AppResult<()> {
    let raw_error_message = err.to_string();
    if raw_error_message.contains("operation cancelled") {
        // Cancellation is a control-plane transition. The user/cancel path has
        // already revoked this lease and owns the terminal event; the container
        // must not manufacture a competing cancelled outcome.
        return Ok(());
    }
    let status = "failed";
    let error_message = sanitize_failure_error_message(&raw_error_message);
    let messages = build_terminal_transcript_messages(
        turn_messages.unwrap_or_default(),
        Some(user_visible_failure_message(&error_message)),
        Some("Tool execution failed before a result was recorded."),
    )?;
    if let Err(update_err) = client
        .complete_run(status, usage.clone(), None, Some(&error_message), messages)
        .await
    {
        if is_run_authority_lost(update_err.as_ref()) {
            warn!(target: "takos_agent", run_id = client.run_id(), error = %update_err, "executor lease lost during atomic failure finalization; skipping stale outcome");
            return Ok(());
        }
        return Err(Box::new(FinalizationError::new(update_err)));
    }
    Ok(())
}

fn build_terminal_transcript(
    response: &SessionResponse,
    terminal_error: Option<&str>,
) -> AppResult<Vec<Value>> {
    let final_message = response
        .assistant_message
        .clone()
        .or_else(|| terminal_error.map(user_visible_failure_message));
    build_terminal_transcript_messages(&response.turn_messages, final_message, None)
}

fn build_terminal_transcript_messages(
    turn_messages: &[ConversationMessage],
    final_message: Option<String>,
    incomplete_tool_result: Option<&str>,
) -> AppResult<Vec<Value>> {
    let mut transcript = Vec::with_capacity(turn_messages.len() + 1);
    let mut pending_tool_call_ids = Vec::<String>::new();
    let mut seen_tool_call_ids = HashSet::<String>::new();
    for message in turn_messages {
        let role = match message.role {
            ConversationRole::Assistant => "assistant",
            ConversationRole::Tool => "tool",
            ConversationRole::System | ConversationRole::User => {
                return Err(io::Error::other(
                    "engine returned a non-terminal role in turn_messages",
                )
                .into());
            }
        };
        if role == "assistant" && !pending_tool_call_ids.is_empty() {
            return Err(io::Error::other(
                "engine started a new assistant turn before recording every tool result",
            )
            .into());
        }
        let tool_calls = message
            .tool_calls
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
                if !seen_tool_call_ids.insert(id.to_string()) {
                    return Err(io::Error::other("engine reused a tool call correlation id"));
                }
                pending_tool_call_ids.push(id.to_string());
                Ok(json!({
                    "id": id,
                    "name": call.name,
                    "arguments": call.arguments,
                }))
            })
            .collect::<Result<Vec<_>, io::Error>>()?;
        let mut persisted = json!({
            "role": role,
            "content": message.content,
        });
        if role == "tool" {
            if !tool_calls.is_empty() {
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
                .position(|pending| pending == tool_call_id)
            else {
                return Err(io::Error::other(
                    "engine returned a tool result for an unknown correlation id",
                )
                .into());
            };
            pending_tool_call_ids.remove(index);
            persisted["tool_call_id"] = json!(tool_call_id);
        } else {
            if message.tool_call_id.is_some() {
                return Err(io::Error::other(
                    "engine returned a tool-result id on an assistant message",
                )
                .into());
            }
            if !tool_calls.is_empty() {
                persisted["tool_calls"] = json!(tool_calls);
            }
        }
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
        let message = json!({
            "role": "assistant",
            "content": content,
        });
        transcript.push(message);
    }
    Ok(transcript)
}

fn sanitize_failure_error_message(message: &str) -> String {
    redaction::redact_secret_text(message)
}

const fn run_status_for_loop(status: &LoopStatus) -> &'static str {
    match status {
        LoopStatus::Finished => "completed",
        LoopStatus::Cancelled => "failed",
        LoopStatus::Paused | LoopStatus::Running => "running",
        LoopStatus::TimedOut | LoopStatus::Failed => "failed",
    }
}

fn user_visible_failure_message(error: &str) -> String {
    let normalized = error.to_ascii_lowercase();
    if normalized.contains("side-effect outcome is uncertain")
        || normalized.contains("automatic replay is blocked")
    {
        return "A remote side effect may already have completed, but Takos could not confirm its outcome. Verify the remote system before issuing any new operation; do not retry blindly."
            .to_string();
    }
    if normalized.contains("takosumi accounts workspace authorization must be renewed")
        || normalized.contains("takosumi accounts authorization must be renewed")
        || normalized.contains("takosumi ai gateway authorization is unavailable")
    {
        return "The agent needs renewed Takosumi authorization before it can call the language model. Sign in to this Takos app again, then retry.".to_string();
    }
    if normalized.contains("incorrect api key")
        || normalized.contains("invalid_api_key")
        || (normalized.contains("401 unauthorized") && normalized.contains("openai"))
    {
        return "The agent could not call the language model because the configured OpenAI-compatible API key is invalid. Update OPENAI_API_KEY for this environment and retry.".to_string();
    }
    if normalized.contains("api key is not configured")
        || normalized.contains("api key not configured")
    {
        return "The agent could not call the language model because no OpenAI-compatible API key is configured for this environment. Set OPENAI_API_KEY and retry.".to_string();
    }
    if normalized.contains("rate limit") || normalized.contains("429") {
        return "The agent could not call the language model because the provider rate limit was reached. Wait a bit and retry.".to_string();
    }
    if normalized.contains("model error") || normalized.contains("openai chat completions failed") {
        return "The agent failed while calling the language model. Check the run details, fix the model configuration, and retry.".to_string();
    }
    "The agent run failed before it could produce a response. Check the run details and retry."
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::{
        build_terminal_transcript_messages, sanitize_failure_error_message,
        user_visible_failure_message,
    };
    use serde_json::json;
    use takos_agent_engine::model::{ConversationMessage, ConversationRole, ToolCallRequest};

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
    fn failure_message_for_invalid_openai_key_is_user_visible_and_sanitized() {
        let message = user_visible_failure_message(
            "model error: OpenAI chat completions failed: 401 Unauthorized {\"error\":{\"message\":\"Incorrect API key provided: sk-secret\"}}",
        );
        assert!(message.contains("OpenAI-compatible API key is invalid"));
        assert!(!message.contains("sk-secret"));
        assert!(!message.contains("401"));
    }

    #[test]
    fn failure_message_for_missing_openai_key_is_actionable() {
        let message = user_visible_failure_message("OpenAI-compatible API key is not configured");
        assert!(message.contains("no OpenAI-compatible API key is configured"));
        assert!(message.contains("OPENAI_API_KEY"));
    }

    #[test]
    fn failure_message_for_expired_takosumi_authorization_does_not_blame_model_config() {
        let message = user_visible_failure_message(
            "model error: AuthenticationError: Takosumi Accounts Workspace authorization must be renewed",
        );
        assert!(message.contains("renewed Takosumi authorization"));
        assert!(message.contains("Sign in to this Takos app again"));
        assert!(!message.contains("model configuration"));
    }

    #[test]
    fn failure_message_for_uncertain_side_effect_never_recommends_retry() {
        let message = user_visible_failure_message(
            "side-effect outcome is uncertain; verify remote state before issuing a new operation: timed out",
        );
        assert!(message.contains("may already have completed"));
        assert!(message.contains("Verify the remote system"));
        assert!(message.contains("do not retry blindly"));
    }

    #[test]
    fn persisted_failure_message_redacts_secret_like_tokens() {
        let message = sanitize_failure_error_message(
            "OpenAI chat completions failed: 401 {\"message\":\"sk-secret\"}",
        );
        assert!(!message.contains("sk-secret"));
        assert!(message.contains("<redacted>"));
    }

    #[test]
    fn sanitizer_redacts_bearer_provider_aws_jwt_and_email_tokens() {
        let fake_aws_key_id = concat!("AKIA", "ABCDEFGHIJKLMNOP");
        let message = sanitize_failure_error_message(&format!(
            "request denied Authorization: Bearer eyJabc.def Bearer plain-token openai \
             sk_live_AAA1 stripe sk_test_BBB github ghp_CCCCCCCC aws \
             {fake_aws_key_id} jwt eyJhbGciOi.JIUzI1.NiJ9 user user@example.com",
        ));

        // Bearer-prefixed tokens are scrubbed.
        assert!(!message.contains("eyJabc.def"));
        assert!(!message.contains("plain-token"));
        // Provider key prefixes.
        assert!(!message.contains("sk_live_AAA1"));
        assert!(!message.contains("sk_test_BBB"));
        assert!(!message.contains("ghp_CCCCCCCC"));
        // AWS access key id.
        assert!(!message.contains(fake_aws_key_id));
        // JWT-shaped token outside Bearer header.
        assert!(!message.contains("eyJhbGciOi.JIUzI1.NiJ9"));
        // Email pattern.
        assert!(!message.contains("user@example.com"));
        // Bearer scheme word is preserved (only the token is scrubbed).
        assert!(message.contains("Bearer <redacted>"));
    }

    #[test]
    fn sanitizer_keeps_innocuous_text_intact() {
        let message =
            sanitize_failure_error_message("request failed because of network timeout, http 503");
        assert_eq!(
            message,
            "request failed because of network timeout, http 503",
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
