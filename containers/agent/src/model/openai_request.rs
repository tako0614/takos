use serde::Serialize;
use serde_json::Value;
use takos_agent_engine::model::{
    ConversationMessage, ConversationRole, ModelInput, ToolCallRequest,
};

use crate::control_rpc::ToolDefinition;

/// Bound both provider cost and the amount of terminal text a single model
/// response can manufacture. This wrapper currently has no run-level output
/// token override, so the conservative cap is explicit on every request.
const MODEL_MAX_COMPLETION_TOKENS: u32 = 8_192;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum OpenAiCompletionLimitField {
    MaxTokens,
    MaxCompletionTokens,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct OpenAiModelCapabilities {
    completion_limit_field: OpenAiCompletionLimitField,
    supports_temperature: bool,
}

impl OpenAiModelCapabilities {
    fn for_model(model: &str) -> Self {
        let normalized = model
            .rsplit('/')
            .next()
            .unwrap_or(model)
            .to_ascii_lowercase();
        if normalized == "gpt-5"
            || normalized.starts_with("gpt-5-")
            || normalized.starts_with("gpt-5.")
        {
            Self {
                completion_limit_field: OpenAiCompletionLimitField::MaxCompletionTokens,
                supports_temperature: false,
            }
        } else {
            Self {
                completion_limit_field: OpenAiCompletionLimitField::MaxTokens,
                supports_temperature: true,
            }
        }
    }
}

pub(super) fn build_openai_request(
    model: &str,
    temperature: Option<f32>,
    available_tools: &[ToolDefinition],
    input: &ModelInput,
    recovery_instruction: Option<&str>,
) -> impl Serialize {
    let force_final_answer = recovery_instruction.is_some();
    let tools = if force_final_answer {
        Vec::new()
    } else {
        available_tools
            .iter()
            .map(|tool| OpenAiToolDefinition {
                r#type: "function".to_string(),
                function: OpenAiToolSpec {
                    name: tool.name.clone(),
                    description: tool.description.clone(),
                    parameters: tool.parameters.clone(),
                },
            })
            .collect::<Vec<_>>()
    };
    let tool_choice = if tools.is_empty() {
        None
    } else {
        Some("auto".to_string())
    };
    let system_prompt = recovery_instruction.map_or_else(
        || input.system_prompt.clone(),
        |instruction| format!("{}\n\n{instruction}", input.system_prompt),
    );

    let mut messages =
        Vec::with_capacity(input.conversation_history.len() + input.turn_messages.len() + 2);
    messages.push(OpenAiRequestMessage::text("system", system_prompt));
    messages.extend(
        input
            .conversation_history
            .iter()
            .map(OpenAiRequestMessage::from_conversation),
    );
    messages.push(OpenAiRequestMessage::text(
        "user",
        build_runner_prompt(input),
    ));
    messages.extend(
        input
            .turn_messages
            .iter()
            .map(OpenAiRequestMessage::from_conversation),
    );

    let capabilities = OpenAiModelCapabilities::for_model(model);
    let (max_tokens, max_completion_tokens) = match capabilities.completion_limit_field {
        OpenAiCompletionLimitField::MaxTokens => (Some(MODEL_MAX_COMPLETION_TOKENS), None),
        OpenAiCompletionLimitField::MaxCompletionTokens => {
            (None, Some(MODEL_MAX_COMPLETION_TOKENS))
        }
    };
    let temperature = if capabilities.supports_temperature {
        temperature
    } else {
        None
    };

    OpenAiChatCompletionRequest {
        model: model.to_owned(),
        temperature,
        max_tokens,
        max_completion_tokens,
        messages,
        tools,
        tool_choice,
    }
}

fn build_runner_prompt(input: &ModelInput) -> String {
    let mut sections = Vec::new();
    if !input.session_context.is_empty() {
        sections.push(format!(
            "Session Context:\n{}",
            input.session_context.join("\n")
        ));
    }
    if !input.memory_context.is_empty() {
        sections.push(format!(
            "Memory Context:\n{}",
            input.memory_context.join("\n")
        ));
    }
    // Current-turn tool exchanges are emitted as structured provider
    // messages. The legacy summary remains useful for memory-aware
    // embedders only when there is no native transcript to duplicate.
    if input.turn_messages.is_empty() && !input.tool_context.is_empty() {
        sections.push(format!("Tool Findings:\n{}", input.tool_context.join("\n")));
    }
    if let Some(plan) = &input.plan {
        sections.push(format!("Plan:\n{plan}"));
    }
    sections.push(format!("User Message:\n{}", input.user_message));
    sections.join("\n\n")
}

#[derive(Debug, Serialize)]
struct OpenAiChatCompletionRequest {
    model: String,
    messages: Vec<OpenAiRequestMessage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_tokens: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_completion_tokens: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    temperature: Option<f32>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    tools: Vec<OpenAiToolDefinition>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool_choice: Option<String>,
}

#[derive(Debug, Serialize)]
struct OpenAiRequestMessage {
    role: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    content: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    tool_calls: Vec<OpenAiRequestToolCall>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool_call_id: Option<String>,
}

impl OpenAiRequestMessage {
    fn text(role: &str, content: String) -> Self {
        Self {
            role: role.to_string(),
            content: Some(content),
            tool_calls: Vec::new(),
            tool_call_id: None,
        }
    }

    fn from_conversation(message: &ConversationMessage) -> Self {
        let role = match message.role {
            ConversationRole::System => "system",
            ConversationRole::User => "user",
            ConversationRole::Assistant => "assistant",
            ConversationRole::Tool if message.tool_call_id.is_none() => {
                return Self::text(
                    "user",
                    format!("Historical tool result: {}", message.content),
                );
            }
            ConversationRole::Tool => "tool",
        };
        Self {
            role: role.to_string(),
            content: (!message.content.is_empty()).then(|| message.content.clone()),
            tool_calls: message
                .tool_calls
                .iter()
                .map(OpenAiRequestToolCall::from_engine)
                .collect(),
            tool_call_id: message.tool_call_id.clone(),
        }
    }
}

#[derive(Debug, Serialize)]
struct OpenAiRequestToolCall {
    id: String,
    #[serde(rename = "type")]
    r#type: String,
    function: OpenAiRequestToolFunction,
}

impl OpenAiRequestToolCall {
    fn from_engine(call: &ToolCallRequest) -> Self {
        Self {
            id: call.id.clone().unwrap_or_else(|| {
                format!(
                    "call-{}",
                    crate::hash::fnv1a_hex(
                        &serde_json::json!({
                            "name": call.name,
                            "arguments": call.arguments,
                        })
                        .to_string(),
                    )
                )
            }),
            r#type: "function".to_string(),
            function: OpenAiRequestToolFunction {
                name: call.name.clone(),
                arguments: call.arguments.to_string(),
            },
        }
    }
}

#[derive(Debug, Serialize)]
struct OpenAiRequestToolFunction {
    name: String,
    arguments: String,
}

#[derive(Debug, Serialize)]
struct OpenAiToolDefinition {
    #[serde(rename = "type")]
    r#type: String,
    function: OpenAiToolSpec,
}

#[derive(Debug, Serialize)]
struct OpenAiToolSpec {
    name: String,
    description: String,
    parameters: Value,
}
