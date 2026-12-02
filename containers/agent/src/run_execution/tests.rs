use super::{
    execute_run, heartbeat_loop, select_model_tools, worker_context_run_options,
    OPENAI_MAX_TOOL_DEFINITIONS,
};
use crate::control_rpc::{ControlRpcClient, StartPayload, ToolDefinition, UsagePayload};
use crate::run_completion::handle_success;
use axum::body::{to_bytes, Body};
use axum::extract::State;
use axum::http::{Request, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use std::collections::VecDeque;
use std::sync::Arc;
use std::time::Duration;
use takos_agent_engine::domain::LoopStatus;
use takos_agent_engine::ids::{LoopId, SessionId};
use takos_agent_engine::model::{ConversationMessage, ConversationRole, ToolCallRequest};
use takos_agent_engine::{ExecutionProfile, ExecutionState, SessionRequest, SessionResponse};
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

fn collect_openai_api_keys(
    control_key: Option<String>,
    container_key: Option<String>,
) -> Vec<String> {
    let mut keys: Vec<String> = Vec::new();
    for value in [control_key, container_key].into_iter().flatten() {
        let trimmed = value.trim();
        if trimmed.is_empty() || keys.iter().any(|existing| existing == trimmed) {
            continue;
        }
        keys.push(trimmed.to_string());
    }
    keys
}

fn tool(name: &str) -> ToolDefinition {
    ToolDefinition {
        name: name.to_string(),
        description: format!("{name} description"),
        parameters: serde_json::json!({ "type": "object" }),
        risk_level: Some("low".to_string()),
        side_effects: Some(false),
        durable_idempotency: false,
    }
}

#[test]
fn wrapper_opts_into_external_context_execution() {
    let history = vec![ConversationMessage {
        role: ConversationRole::Assistant,
        content: "worker durable history".to_string(),
        tool_call_id: None,
        tool_calls: Vec::new(),
    }];
    let options = worker_context_run_options(CancellationToken::new(), history.clone());

    assert_eq!(options.execution_profile, ExecutionProfile::ExternalContext);
    assert_eq!(options.conversation_history, history);
    assert!(options.cancellation_token.is_some());
}

#[tokio::test]
async fn heartbeat_continues_while_atomic_finalization_is_unconfirmed() {
    type CapturedPaths = Arc<Mutex<Vec<String>>>;

    async fn handler(State(paths): State<CapturedPaths>, request: Request<Body>) -> Response {
        let path = request.uri().path().to_string();
        paths.lock().await.push(path.clone());
        if path.ends_with("/complete-run") {
            tokio::time::sleep(Duration::from_millis(80)).await;
        }
        Json(serde_json::json!({})).into_response()
    }

    let paths = Arc::new(Mutex::new(Vec::new()));
    let app = Router::new()
        .fallback(post(handler))
        .with_state(paths.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("test listener should bind");
    let address = listener.local_addr().expect("test listener address");
    let server = tokio::spawn(async move {
        axum::serve(listener, app)
            .await
            .expect("test server should serve");
    });
    let client = ControlRpcClient::new(&StartPayload {
        run_id: "run-heartbeat-finalization".to_string(),
        worker_id: "worker-heartbeat-finalization".to_string(),
        service_id: Some("service-heartbeat-finalization".to_string()),
        model: Some("local-smoke".to_string()),
        lease_version: Some(1),
        executor_tier: Some(1),
        executor_container_id: Some("container-heartbeat-finalization".to_string()),
        checkpoint_protocol_version: Some(1),
        control_rpc_base_url: format!("http://{address}"),
        control_rpc_token: "test-token".to_string(),
    })
    .expect("control RPC client should build");
    let cancellation = CancellationToken::new();
    let heartbeat = tokio::spawn(heartbeat_loop(
        client.clone(),
        cancellation.clone(),
        Duration::from_millis(10),
    ));
    let response = SessionResponse {
        session_id: SessionId::new(),
        loop_id: LoopId::new(),
        status: LoopStatus::Finished,
        assistant_message: Some("done".to_string()),
        turn_messages: Vec::new(),
        activated_raw_count: 0,
        activated_abstract_count: 0,
        tool_results_count: 0,
        completed_steps: 1,
        tool_rounds_completed: 0,
    };

    let observe_pending_finalization = async {
        tokio::time::sleep(Duration::from_millis(40)).await;
        let paths = paths.lock().await;
        assert!(
            paths.iter().any(|path| path.ends_with("/complete-run")),
            "complete-run must be in flight during the observation window"
        );
        assert!(
            paths.iter().any(|path| path.ends_with("/heartbeat")),
            "heartbeat must renew the lease while complete-run is pending"
        );
    };
    let (finalization_result, ()) = tokio::join!(
        handle_success(&client, &response, UsagePayload::default(),),
        observe_pending_finalization,
    );
    finalization_result.expect("atomic finalization should succeed");
    cancellation.cancel();
    heartbeat.await.expect("heartbeat task should stop");
    server.abort();
}

#[derive(Clone)]
struct AgentE2eState {
    base_url: String,
    requests: Arc<Mutex<Vec<(String, serde_json::Value)>>>,
    checkpoint_loads: Arc<Mutex<VecDeque<(StatusCode, serde_json::Value)>>>,
}

async fn agent_e2e_handler(State(state): State<AgentE2eState>, request: Request<Body>) -> Response {
    let path = request.uri().path().to_string();
    let body = to_bytes(request.into_body(), 1024 * 1024)
        .await
        .expect("e2e request body");
    let payload = serde_json::from_slice::<serde_json::Value>(&body)
        .unwrap_or_else(|_| serde_json::json!({}));
    state.requests.lock().await.push((path.clone(), payload));

    let response = match path.as_str() {
        "/api/internal/v1/agent-control/run-bootstrap" => serde_json::json!({
            "status": "running",
            "spaceId": "workspace-e2e",
            "threadId": "thread-e2e",
            "userId": "user-e2e",
            "agentType": "assistant"
        }),
        "/api/internal/v1/agent-control/run-config" => serde_json::json!({
            "systemPrompt": "You are the e2e agent.",
            "maxGraphSteps": 32,
            "maxToolRounds": 2,
            "temperature": 0
        }),
        "/api/internal/v1/agent-control/tool-catalog" => {
            serde_json::json!({ "tools": [] })
        }
        "/api/internal/v1/agent-control/conversation-history" => serde_json::json!({
            "history": [
                { "role": "system", "content": "thread summary" },
                { "role": "user", "content": "earlier question" },
                { "role": "assistant", "content": "earlier answer" },
                { "role": "user", "content": "current question" }
            ]
        }),
        "/api/internal/v1/agent-control/skill-runtime-context" => serde_json::json!({
            "skills": [],
            "managedSkills": [],
            "customSkills": []
        }),
        "/api/internal/v1/agent-control/api-keys" => serde_json::json!({
            "openai": "sk-e2e",
            "openaiEndpoint": format!("{}/v1/chat/completions", state.base_url)
        }),
        "/api/internal/v1/agent-control/engine-checkpoint-load" => {
            if let Some((status, response)) = state.checkpoint_loads.lock().await.pop_front() {
                return (status, Json(response)).into_response();
            }
            serde_json::json!({
                "checkpoint": null,
                "usage": { "inputTokens": 0, "outputTokens": 0, "cachedInputTokens": 0 }
            })
        }
        "/v1/chat/completions" => serde_json::json!({
            "choices": [{
                "message": { "content": "e2e completed", "tool_calls": [] }
            }],
            "usage": {
                "prompt_tokens": 12,
                "completion_tokens": 3,
                "prompt_tokens_details": { "cached_tokens": 2 }
            }
        }),
        _ => serde_json::json!({}),
    };
    Json(response).into_response()
}

#[tokio::test]
async fn execute_run_crosses_control_history_model_and_terminal_status() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("e2e listener");
    let address = listener.local_addr().expect("e2e address");
    let requests = Arc::new(Mutex::new(Vec::new()));
    let state = AgentE2eState {
        base_url: format!("http://{address}"),
        requests: requests.clone(),
        checkpoint_loads: Arc::default(),
    };
    let app = Router::new()
        .fallback(post(agent_e2e_handler))
        .with_state(state.clone());
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.expect("e2e server");
    });
    let payload = StartPayload {
        run_id: "run-e2e".to_string(),
        worker_id: "service-e2e".to_string(),
        service_id: Some("service-e2e".to_string()),
        model: Some("gpt-e2e".to_string()),
        lease_version: Some(1),
        executor_tier: Some(1),
        executor_container_id: Some("container-e2e".to_string()),
        checkpoint_protocol_version: Some(1),
        control_rpc_base_url: state.base_url,
        control_rpc_token: "token-e2e".to_string(),
    };

    execute_run(payload, CancellationToken::new())
        .await
        .expect("full execute_run path");
    server.abort();
    let requests = requests.lock().await.clone();
    let model_request = requests
        .iter()
        .find(|(path, _)| path == "/v1/chat/completions")
        .map(|(_, body)| body)
        .expect("model request");
    let messages = model_request["messages"]
        .as_array()
        .expect("model messages");
    assert!(messages
        .iter()
        .any(|message| message["content"] == "earlier answer"));
    assert!(messages.iter().any(|message| {
        message["role"] == "user"
            && message["content"]
                .as_str()
                .is_some_and(|content| content.contains("current question"))
    }));
    let checkpoint_saves = requests
        .iter()
        .filter(|(path, _)| path.ends_with("/engine-checkpoint-save"))
        .map(|(_, body)| body)
        .collect::<Vec<_>>();
    assert!(checkpoint_saves.iter().any(|body| {
        body["usage"]
            == serde_json::json!({
                "inputTokens": 12,
                "outputTokens": 3,
                "cachedInputTokens": 2
            })
    }));

    let completion = requests
        .iter()
        .find(|(path, _)| path.ends_with("/complete-run"))
        .map(|(_, body)| body)
        .expect("atomic complete-run request");
    assert_eq!(completion["status"], "completed");
    assert_eq!(completion["output"], "e2e completed");
    assert_eq!(completion["usage"]["inputTokens"], 12);
    assert_eq!(completion["usage"]["cachedInputTokens"], 2);
    assert_eq!(completion["messages"][0]["content"], "e2e completed");
    assert!(!requests
        .iter()
        .any(|(path, _)| path.ends_with("/add-message")));
    assert!(!requests
        .iter()
        .any(|(path, _)| path.ends_with("/update-run-status")));
}

#[tokio::test]
async fn recovered_uncertain_side_effect_terminalizes_without_model_or_tool_replay() {
    use crate::tool_bridge::UNCERTAIN_SIDE_EFFECT_FATAL_ERROR;
    use serde_json::{json, Value};

    let session_id = SessionId::new();
    let mut execution = ExecutionState::from_request(
        SessionRequest {
            session_id: Some(session_id),
            user_message: "current question".to_string(),
            plan: None,
        },
        session_id,
        LoopId::new(),
    );
    execution.execution_profile = ExecutionProfile::ExternalContext;
    let startup_checkpoint = execution
        .checkpoint("run_model".to_string(), LoopStatus::Running)
        .expect("startup checkpoint");
    let usage = json!({ "inputTokens": 120, "outputTokens": 30, "cachedInputTokens": 20 });
    let startup = json!({
        "checkpoint": startup_checkpoint,
        "usage": usage,
        "fatalError": UNCERTAIN_SIDE_EFFECT_FATAL_ERROR
    });

    let tool_call = ToolCallRequest {
        id: Some("pending-e2e".to_string()),
        name: "example_tool".to_string(),
        arguments: json!({}),
    };
    execution.turn_messages.push(ConversationMessage {
        role: ConversationRole::Assistant,
        content: "latest checkpoint".to_string(),
        tool_call_id: None,
        tool_calls: vec![tool_call],
    });
    let current_checkpoint = execution
        .checkpoint("execute_tools".to_string(), LoopStatus::Running)
        .expect("current checkpoint");
    // The late reply deliberately disagrees with the selected usage and error.
    let terminal = json!({
        "checkpoint": current_checkpoint,
        "usage": { "inputTokens": 2, "outputTokens": 1, "cachedInputTokens": 0 },
        "fatalError": "operation cancelled"
    });
    let mut no_checkpoint = terminal.clone();
    no_checkpoint["checkpoint"] = Value::Null;
    let mut malformed = terminal.clone();
    malformed["fatalError"] = json!(42);
    let cases = [
        ("current", StatusCode::OK, terminal, 1),
        ("null", StatusCode::OK, no_checkpoint, 1),
        ("malformed", StatusCode::OK, malformed, 3),
        (
            "unavailable",
            StatusCode::SERVICE_UNAVAILABLE,
            json!({ "error": "checkpoint read unavailable" }),
            3,
        ),
    ];

    for (case, status, response, terminal_attempts) in cases {
        let replies = std::iter::once((StatusCode::OK, startup.clone()))
            .chain(std::iter::repeat_n((status, response), terminal_attempts))
            .collect();
        let requests = execute_uncertain_recovery(replies).await;
        assert!(requests[0].0.ends_with("/heartbeat"), "{case}");
        assert!(
            requests.iter().all(|(path, _)| {
                path != "/v1/chat/completions"
                    && !path.ends_with("/tool-execute")
                    && !path.ends_with("/engine-checkpoint-save")
                    && !path.ends_with("/engine-checkpoint-clear")
            }),
            "{case}: execution must leave the checkpoint pointer and tools alone"
        );

        let mut lifecycle = Vec::new();
        let mut completion = None;
        for (path, body) in &requests {
            if path.ends_with("/engine-checkpoint-load") {
                lifecycle.push("load");
                assert_eq!(
                    body,
                    &json!({
                        "runId": "run-uncertain-recovery",
                        "leaseVersion": 2,
                        "checkpointProtocolVersion": 2
                    }),
                    "{case}"
                );
            } else if path.ends_with("/tool-cleanup") {
                lifecycle.push("cleanup");
            } else if body["data"]["message"] == "Tool cleanup completed." {
                lifecycle.push("cleanup-completed");
            } else if path.ends_with("/complete-run") {
                lifecycle.push("complete");
                completion = Some(body);
            }
        }
        let mut expected = vec!["load", "cleanup", "cleanup-completed"];
        expected.extend(std::iter::repeat_n("load", terminal_attempts));
        expected.push("complete");
        assert_eq!(lifecycle, expected, "{case}");

        let mut messages = Vec::new();
        if case == "current" {
            messages.extend([
                json!({
                    "role": "assistant",
                    "content": "latest checkpoint",
                    "tool_calls": [{ "id": "pending-e2e", "name": "example_tool", "arguments": {} }]
                }),
                json!({
                    "role": "tool",
                    "content": "Tool execution failed before a result was recorded.",
                    "tool_call_id": "pending-e2e"
                }),
            ]);
        }
        messages.push(json!({
            "role": "assistant",
            "content": "A remote side effect may already have completed, but Takos could not confirm its outcome. Verify the remote system before issuing any new operation; do not retry blindly."
        }));
        assert_eq!(
            completion,
            Some(&json!({
                "runId": "run-uncertain-recovery",
                "serviceId": "service-uncertain-recovery",
                "leaseVersion": 2,
                "status": "failed",
                "usage": usage,
                "output": null,
                "error": format!("tool error: {UNCERTAIN_SIDE_EFFECT_FATAL_ERROR}"),
                "messages": messages
            })),
            "{case}"
        );
    }
}

async fn execute_uncertain_recovery(
    checkpoint_loads: VecDeque<(StatusCode, serde_json::Value)>,
) -> Vec<(String, serde_json::Value)> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("e2e listener");
    let address = listener.local_addr().expect("e2e address");
    let requests = Arc::new(Mutex::new(Vec::new()));
    let state = AgentE2eState {
        base_url: format!("http://{address}"),
        requests: requests.clone(),
        checkpoint_loads: Arc::new(Mutex::new(checkpoint_loads)),
    };
    let app = Router::new()
        .fallback(post(agent_e2e_handler))
        .with_state(state.clone());
    let server = tokio::spawn(async move {
        axum::serve(listener, app).await.expect("e2e server");
    });
    let payload = StartPayload {
        run_id: "run-uncertain-recovery".to_string(),
        worker_id: "service-uncertain-recovery".to_string(),
        service_id: Some("service-uncertain-recovery".to_string()),
        model: Some("gpt-e2e".to_string()),
        lease_version: Some(2),
        executor_tier: Some(1),
        executor_container_id: Some("container-uncertain-recovery".to_string()),
        checkpoint_protocol_version: Some(2),
        control_rpc_base_url: state.base_url,
        control_rpc_token: "token-e2e".to_string(),
    };

    execute_run(payload, CancellationToken::new())
        .await
        .expect("uncertain recovery should terminalize safely");
    server.abort();
    let observed = requests.lock().await.clone();
    observed
}

#[test]
fn collect_openai_api_keys_keeps_control_then_container_fallback() {
    let keys = collect_openai_api_keys(
        Some(" sk-control ".to_string()),
        Some("sk-container".to_string()),
    );

    assert_eq!(keys, vec!["sk-control", "sk-container"]);
}

#[test]
fn collect_openai_api_keys_filters_empty_and_duplicate_values() {
    let keys = collect_openai_api_keys(Some("sk-same".to_string()), Some(" sk-same ".to_string()));

    assert_eq!(keys, vec!["sk-same"]);
    assert!(collect_openai_api_keys(Some("   ".to_string()), None).is_empty());
}

#[test]
fn select_model_tools_caps_openai_tool_count_and_deduplicates_names() {
    let mut tools = (0..150)
        .map(|index| tool(&format!("tool_{index}")))
        .collect::<Vec<_>>();
    tools.push(tool("tool_1"));

    let selected = select_model_tools(&tools);
    let unique_names = selected
        .iter()
        .map(|tool| tool.name.as_str())
        .collect::<std::collections::HashSet<_>>();

    assert_eq!(selected.len(), OPENAI_MAX_TOOL_DEFINITIONS);
    assert_eq!(unique_names.len(), OPENAI_MAX_TOOL_DEFINITIONS);
}

#[test]
fn select_model_tools_keeps_toolbox_plus_core_direct_tools() {
    let mut tools = (0..20)
        .map(|index| tool(&format!("tool_{index}")))
        .collect::<Vec<_>>();
    tools.extend([
        tool("toolbox"),
        tool("web_fetch"),
        tool("create_artifact"),
        tool("skill_list"),
    ]);

    let selected = select_model_tools(&tools);
    let names = selected
        .iter()
        .map(|tool| tool.name.as_str())
        .collect::<Vec<_>>();

    assert_eq!(names, vec!["toolbox", "web_fetch", "create_artifact"]);
}

#[test]
fn select_model_tools_uses_full_catalog_when_toolbox_is_missing() {
    let tools = vec![
        tool("web_fetch"),
        tool("create_artifact"),
        tool("info_unit_search"),
        tool("skill_list"),
    ];

    let selected = select_model_tools(&tools);
    let names = selected
        .iter()
        .map(|tool| tool.name.as_str())
        .collect::<Vec<_>>();

    assert_eq!(
        names,
        vec![
            "web_fetch",
            "create_artifact",
            "info_unit_search",
            "skill_list"
        ]
    );
}

#[test]
fn select_model_tools_uses_full_catalog_only_when_no_core_path_exists() {
    let tools = (0..150)
        .map(|index| tool(&format!("tool_{index}")))
        .collect::<Vec<_>>();

    let selected = select_model_tools(&tools);
    let selected_names = selected
        .iter()
        .map(|tool| tool.name.as_str())
        .collect::<Vec<_>>();

    assert_eq!(selected_names[0], "tool_0");
    assert_eq!(selected.len(), OPENAI_MAX_TOOL_DEFINITIONS);
}
