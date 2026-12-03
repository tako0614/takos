//! Execute an admitted run using Worker context and the engine.

use std::collections::HashSet;
use std::env;
use std::io;
use std::sync::Arc;
use std::time::Duration;

use serde_json::json;
use takos_agent_engine::model::{ConversationMessage, ConversationRole};
use takos_agent_engine::storage::{InMemoryLoopStateRepository, LoopStateRepository};
use takos_agent_engine::{
    recover_interrupted_loop_with_options, run_turn_with_options, EngineError, ExecutionProfile,
    ExecutionState, RunOptions,
};
use tokio::time::sleep;
use tokio_util::sync::CancellationToken;
use tracing::warn;

use crate::control_rpc::{
    is_run_authority_lost, ControlRpcClient, ControlRpcLoopStateRepository, StartPayload,
};
use crate::engine_support::{
    build_engine_config, build_engine_deps, build_session_request, derive_engine_session_id,
    durable_history_before_current, last_user_message,
};
use crate::model::{ControlRpcOpenAiRuntimeCredentialProvider, TakosModelRunner};
use crate::run_completion::{handle_failure, handle_success};
use crate::skills::{build_skill_catalog, render_available_skill_context};
use crate::tool_bridge::CompositeToolExecutor;
use crate::usage::UsageTracker;
use crate::AppResult;

const DEFAULT_HEARTBEAT_INTERVAL_SECS: u64 = 15;
const OPENAI_MAX_TOOL_DEFINITIONS: usize = 128;
const TOOLBOX_TOOL_NAME: &str = "toolbox";
const CORE_DIRECT_TOOL_NAMES: [&str; 10] = [
    TOOLBOX_TOOL_NAME,
    "web_fetch",
    "chat_attachment_read",
    "create_artifact",
    "remember",
    "recall",
    "set_reminder",
    "spawn_agent",
    "wait_agent",
    "store_search",
];

/// RAII guard that aborts a spawned task on drop, including on panic-unwind.
///
/// The heartbeat task renews the control-plane executor lease and is otherwise
/// only stopped via its `CancellationToken`. If the future it guards (the run)
/// unwinds, the explicit `cancel()`/`await` on the normal path is skipped, so
/// without this guard the heartbeat task is detached on `JoinHandle` drop and
/// keeps renewing the lease for a dead run. `Drop` aborts the task to reap it
/// deterministically; the normal path disarms the guard with `take()` and
/// awaits the handle instead.
struct AbortOnDrop(Option<tokio::task::JoinHandle<()>>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        if let Some(handle) = self.0.take() {
            handle.abort();
        }
    }
}

struct RunContextBundle {
    bootstrap: crate::control_rpc::RunBootstrap,
    run_config: crate::control_rpc::RunConfigResponse,
    tool_catalog: crate::control_rpc::ToolCatalogResponse,
    manual_count: usize,
    user_message: String,
    conversation_history: Vec<ConversationMessage>,
}

async fn load_run_context(
    client: &ControlRpcClient,
    payload: &StartPayload,
) -> AppResult<RunContextBundle> {
    let bootstrap = client.run_bootstrap().await?;
    let run_config = client.run_config(bootstrap.agent_type.as_deref()).await?;
    let tool_catalog = client.tool_catalog().await?;
    let all_tool_names = tool_catalog
        .tools
        .iter()
        .map(|tool| tool.name.clone())
        .collect::<Vec<_>>();
    let history = client
        .conversation_history(
            &bootstrap.thread_id,
            &bootstrap.space_id,
            payload.resolved_model(),
        )
        .await?
        .history;
    let skill_runtime_context = client
        .skill_runtime_context(
            &bootstrap.thread_id,
            &bootstrap.space_id,
            bootstrap
                .agent_type
                .as_deref()
                .filter(|value| !value.is_empty())
                .unwrap_or("default"),
            &history,
            &all_tool_names,
        )
        .await
        .unwrap_or_default();
    let manual_catalog = build_skill_catalog(&skill_runtime_context, &all_tool_names);
    let manual_count = manual_catalog
        .skills
        .iter()
        .filter(|skill| skill.availability != "unavailable")
        .count();
    let user_message = last_user_message(&history, None).ok_or_else(|| {
        io::Error::other("failed to resolve the current user message for this run")
    })?;
    let mut conversation_history = durable_history_before_current(&history, &user_message);
    if let Some(skill_context) = render_available_skill_context(&manual_catalog) {
        conversation_history.push(ConversationMessage {
            role: ConversationRole::System,
            content: skill_context,
            tool_call_id: None,
            tool_calls: Vec::new(),
        });
    }

    Ok(RunContextBundle {
        bootstrap,
        run_config,
        tool_catalog,
        manual_count,
        user_message,
        conversation_history,
    })
}

// Orchestrates one run end-to-end: every block here is either a single
// build/emit call or the run/cleanup hand-off, so further splitting would
// fragment the lifecycle without isolating concerns.
#[allow(clippy::too_many_lines)]
pub(super) async fn execute_run(
    payload: StartPayload,
    cancellation_token: CancellationToken,
) -> AppResult<()> {
    if cancellation_token.is_cancelled() {
        return Ok(());
    }
    // Defense-in-depth: a run MUST arrive with an explicit, real model. A
    // missing/empty model (or the literal `local-smoke` test affordance) would
    // otherwise enter the local-smoke engine, where a `tool:`-prefixed user
    // message is dispatched directly as a remote tool call with no LLM
    // mediation. The control plane always resolves a concrete model
    // (run creation + cron re-enqueue), so this only fires on a control-plane
    // bug — fail closed unless the smoke engine is explicitly opted into.
    let has_real_model = payload
        .model
        .as_deref()
        .map(str::trim)
        .is_some_and(|model| !model.is_empty() && model != "local-smoke");
    if !has_real_model && !local_smoke_opt_in() {
        return Err(io::Error::other(
            "run started without a concrete model; refusing to default to the \
             local-smoke engine (set TAKOS_AGENT_ALLOW_LOCAL_SMOKE=true to enable \
             the smoke engine in dev/test)",
        )
        .into());
    }

    let client = ControlRpcClient::new(&payload)?;
    // Validate and renew the token-bound lease before loading conversation,
    // memory, skills, provider credentials, or model context. The periodic
    // heartbeat starts later, so without this synchronous fence an already
    // cancelled/replaced task could perform several expensive reads first.
    client.heartbeat().await?;
    let context = load_run_context(&client, &payload).await?;
    if cancellation_token.is_cancelled() {
        return Ok(());
    }
    let RunContextBundle {
        bootstrap,
        run_config,
        tool_catalog,
        manual_count,
        user_message,
        conversation_history,
    } = context;

    let engine_config = build_engine_config(&run_config)?;
    let engine_session_id = derive_engine_session_id(&bootstrap.thread_id);
    let usage_tracker = Arc::new(UsageTracker::default());
    // The admission registry owns this token so a fresh lease for the same
    // run can cancel and replace an old in-container task. The heartbeat loop
    // also cancels it when the control-plane lease/status fence returns 409.
    let composite_tool_executor = CompositeToolExecutor::new(client.clone(), tool_catalog.tools)
        .with_cancellation_token(cancellation_token.clone());
    let fatal_state = composite_tool_executor.fatal_state().clone();
    let remote_tools = composite_tool_executor.remote_tools();
    let remote_tool_count = remote_tools.len();
    let exposed_tools = select_model_tools(remote_tools);
    let model_runner = TakosModelRunner::new_with_runtime_credential_provider(
        payload.resolved_model(),
        run_config.temperature,
        Arc::new(ControlRpcOpenAiRuntimeCredentialProvider::new(
            client.clone(),
            env::var("OPENAI_API_KEY").ok(),
        )),
        exposed_tools.clone(),
        usage_tracker.clone(),
    );
    let durable_checkpoint_repository = if payload.supports_durable_checkpoints() {
        Some(Arc::new(ControlRpcLoopStateRepository::new(
            client.clone(),
            usage_tracker,
            fatal_state.clone(),
        )))
    } else {
        None
    };
    let saved_checkpoint = match durable_checkpoint_repository.as_ref() {
        Some(repository) => repository.load_current().await?,
        None => None,
    };
    let checkpoint_repository: Arc<dyn LoopStateRepository> =
        match durable_checkpoint_repository.as_ref() {
            Some(repository) => repository.clone(),
            None => Arc::new(InMemoryLoopStateRepository::default()),
        };
    let deps = build_engine_deps(
        model_runner.clone(),
        composite_tool_executor,
        checkpoint_repository.clone(),
    )?;
    let request = build_session_request(engine_session_id, user_message, &exposed_tools);

    client
        .emit_run_event(
            "thinking",
            json!({
                "message": "Loaded context and configuration for this run.",
            }),
        )
        .await
        .ok();
    client
        .emit_run_event(
            "started",
            json!({
                "message": "Rust agent execution started",
                "agent_type": bootstrap.agent_type,
                "space_id": bootstrap.space_id,
                "installation_id": bootstrap.installation_id,
                "runtime_namespace": bootstrap.runtime_namespace,
                "thread_id": bootstrap.thread_id,
                "manual_count": manual_count,
                "remote_tool_count": remote_tool_count,
                "model_tool_count": exposed_tools.len(),
            }),
        )
        .await
        .ok();

    let heartbeat_handle = tokio::spawn(heartbeat_loop(
        client.clone(),
        cancellation_token.clone(),
        Duration::from_secs(parse_heartbeat_interval_secs(
            env::var("TAKOS_AGENT_HEARTBEAT_INTERVAL_SECS").ok(),
        )),
    ));
    // Cancel the heartbeat loop on EVERY exit path, including a panic-unwind in
    // `run_turn_with_options`. On the normal/Err paths the explicit
    // `cancellation_token.cancel()` below already fired and `cancel` is
    // idempotent, so this guard's drop is a harmless no-op; on unwind it is the
    // only thing that signals the loop to break instead of renewing the lease
    // for a dead run forever.
    let _cancel_on_unwind = cancellation_token.clone().drop_guard();
    // Reap the detached heartbeat task on unwind. The normal path below disarms
    // this guard (takes the handle out) and awaits the handle explicitly.
    let mut heartbeat_guard = AbortOnDrop(Some(heartbeat_handle));
    client
        .emit_run_event(
            "thinking",
            json!({
                "message": "Starting model execution.",
            }),
        )
        .await
        .ok();
    let run_options = worker_context_run_options(cancellation_token.clone(), conversation_history);
    let mut run_result = if let Some(error) = fatal_state.snapshot() {
        // A prior executor already crossed a commit-ambiguous side-effect
        // boundary. Do not recover the graph or invoke a model/tool again.
        Err(EngineError::Tool(error))
    } else if let Some(checkpoint) = saved_checkpoint {
        recover_interrupted_loop_with_options(&engine_config, &deps, checkpoint, run_options).await
    } else {
        run_turn_with_options(&engine_config, &deps, request, run_options).await
    };
    if let Some(error) = fatal_state.snapshot() {
        run_result = Err(EngineError::Tool(error));
    }

    let usage = model_runner.usage_payload();
    client
        .emit_run_event(
            "progress",
            json!({
                "message": "Cleaning up tool state.",
            }),
        )
        .await
        .ok();
    let cleanup_result = client.tool_cleanup().await;
    client
        .emit_run_event(
            "progress",
            json!({
                "message": if cleanup_result.is_ok() {
                    "Tool cleanup completed."
                } else {
                    "Tool cleanup encountered an error."
                },
            }),
        )
        .await
        .ok();
    let finalization_result = match run_result {
        Ok(response) => handle_success(&client, &response, usage).await,
        Err(err) => {
            // A model/engine failure is finalized once with its real usage.
            // `FinalizationError` keeps an unconfirmed terminal transport from
            // being rewritten as a second zero-usage failure at the task edge.
            let checkpoint_turn_messages = if durable_checkpoint_repository.is_some() {
                read_checkpoint_turn_messages(&client).await
            } else {
                None
            };
            handle_failure(&client, &err, usage, checkpoint_turn_messages.as_deref()).await
        }
    };

    // Keep renewing the run lease through cleanup and the full bounded atomic
    // finalization retry window. Stopping earlier can let a valid completion
    // lose authority while its commit response is still in flight.
    cancellation_token.cancel();
    if let Some(handle) = heartbeat_guard.0.take() {
        let _ = handle.await;
    }
    cleanup_result.ok();
    finalization_result
}

async fn read_checkpoint_turn_messages(
    client: &ControlRpcClient,
) -> Option<Vec<ConversationMessage>> {
    let checkpoint = client
        .load_engine_checkpoint_response()
        .await
        .ok()?
        .checkpoint?;
    let (state, _, _) = ExecutionState::from_checkpoint(checkpoint).ok()?;
    Some(state.turn_messages)
}

fn worker_context_run_options(
    cancellation_token: CancellationToken,
    conversation_history: Vec<ConversationMessage>,
) -> RunOptions {
    RunOptions {
        cancellation_token: Some(cancellation_token),
        conversation_history,
        execution_profile: ExecutionProfile::ExternalContext,
        ..RunOptions::default()
    }
}

async fn heartbeat_loop(
    client: ControlRpcClient,
    cancellation_token: CancellationToken,
    interval: Duration,
) {
    loop {
        tokio::select! {
            () = cancellation_token.cancelled() => break,
            () = sleep(interval) => {
                if let Err(err) = client.heartbeat().await {
                    if is_run_authority_lost(err.as_ref()) {
                        warn!(target: env!("CARGO_CRATE_NAME"), run_id = client.run_id(), error = %err, "executor lease lost; cancelling run");
                        cancellation_token.cancel();
                        break;
                    }
                    warn!(target: env!("CARGO_CRATE_NAME"), run_id = client.run_id(), error = %err, "heartbeat failed");
                }
            }
        }
    }
}

/// Whether the local-smoke engine (a dev/test affordance that turns a
/// `tool:`-prefixed user message into a direct tool call) is explicitly enabled.
/// It is OFF by default so a missing/empty model can never silently activate it
/// in production.
fn local_smoke_opt_in() -> bool {
    env::var("TAKOS_AGENT_ALLOW_LOCAL_SMOKE")
        .map(|value| value == "true" || value == "1")
        .unwrap_or(false)
}

fn select_model_tools(
    remote_tools: &[crate::control_rpc::ToolDefinition],
) -> Vec<crate::control_rpc::ToolDefinition> {
    let mut selected = Vec::new();
    let mut seen = HashSet::new();

    // Selective exposure depends on toolbox being callable. During a partial
    // rollout or a control-plane regression where toolbox is absent, expose
    // the bounded full catalog so installed MCP tools do not become
    // unreachable merely because the router is missing.
    if !remote_tools
        .iter()
        .any(|tool| tool.name == TOOLBOX_TOOL_NAME)
    {
        for tool in remote_tools {
            push_tool(tool, &mut selected, &mut seen);
            if selected.len() >= max_tool_definitions() {
                break;
            }
        }
        return selected;
    }

    for name in CORE_DIRECT_TOOL_NAMES {
        push_tool_by_name(remote_tools, name, &mut selected, &mut seen);
    }

    selected
}

fn push_tool_by_name(
    tools: &[crate::control_rpc::ToolDefinition],
    name: &str,
    selected: &mut Vec<crate::control_rpc::ToolDefinition>,
    seen: &mut HashSet<String>,
) {
    if selected.len() >= max_tool_definitions() {
        return;
    }
    if let Some(tool) = tools.iter().find(|tool| tool.name == name) {
        push_tool(tool, selected, seen);
    }
}

fn push_tool(
    tool: &crate::control_rpc::ToolDefinition,
    selected: &mut Vec<crate::control_rpc::ToolDefinition>,
    seen: &mut HashSet<String>,
) -> bool {
    if selected.len() >= max_tool_definitions() || !seen.insert(tool.name.clone()) {
        return false;
    }
    selected.push(tool.clone());
    true
}

fn parse_heartbeat_interval_secs(raw: Option<String>) -> u64 {
    let Some(raw) = raw else {
        return DEFAULT_HEARTBEAT_INTERVAL_SECS;
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return DEFAULT_HEARTBEAT_INTERVAL_SECS;
    }
    trimmed
        .parse::<u64>()
        .ok()
        .filter(|v| *v >= 1)
        .unwrap_or(DEFAULT_HEARTBEAT_INTERVAL_SECS)
}

fn max_tool_definitions() -> usize {
    env::var("TAKOS_AGENT_MAX_TOOL_DEFINITIONS")
        .ok()
        .and_then(|v| v.trim().parse::<usize>().ok())
        .filter(|v| *v >= 1)
        .unwrap_or(OPENAI_MAX_TOOL_DEFINITIONS)
}

#[cfg(test)]
mod tests;
