mod control_rpc;
mod engine_support;
mod hash;
mod model;
mod redaction;
mod run_completion;
mod run_execution;
mod run_fatal_state;
mod skills;
mod tool_bridge;
mod usage;

use std::collections::HashMap;
use std::env;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde_json::{json, Value};
use tokio::time::sleep;
use tokio_util::sync::CancellationToken;
use tower::limit::ConcurrencyLimitLayer;
use tower_http::limit::RequestBodyLimitLayer;
use tower_http::timeout::TimeoutLayer;
use tracing::{error, info, warn};

use crate::control_rpc::{is_run_authority_lost, ControlRpcClient, StartPayload, UsagePayload};
use crate::run_completion::{handle_failure, is_finalization_error};
use crate::run_execution::execute_run;

pub type AppResult<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

const DEFAULT_MAX_CONCURRENT_RUNS: usize = 5;
/// Maximum request body size accepted on /start. The control plane sends a
/// small JSON envelope (run/worker/service ids, token, base URL). 64 KiB
/// covers every realistic payload while preventing slow-body resource
/// exhaustion. Applied via `tower_http::limit::RequestBodyLimitLayer`.
const START_REQUEST_BODY_LIMIT_BYTES: usize = 64 * 1024;
/// Per-request timeout applied to every axum handler. Keeps a stuck control
/// plane from holding a connection slot for the full process lifetime.
const REQUEST_HANDLER_TIMEOUT_SECS: u64 = 30;
const RUNTIME_PROTOCOL_VERSION: u32 = 2;
#[derive(Clone)]
struct ServiceState {
    active_runs: Arc<Mutex<HashMap<String, ActiveRun>>>,
    shutting_down: Arc<AtomicBool>,
    max_concurrent_runs: usize,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct RunLeaseIdentity {
    service_id: String,
    lease_version: Option<u32>,
}

impl RunLeaseIdentity {
    fn from_payload(payload: &StartPayload) -> Self {
        Self {
            service_id: payload.resolved_service_id().to_string(),
            lease_version: payload.lease_version,
        }
    }
}

#[derive(Clone)]
struct ActiveRun {
    identity: RunLeaseIdentity,
    cancellation_token: CancellationToken,
}

impl ServiceState {
    fn new(max_concurrent_runs: usize) -> Self {
        Self {
            active_runs: Arc::new(Mutex::new(HashMap::new())),
            shutting_down: Arc::new(AtomicBool::new(false)),
            max_concurrent_runs,
        }
    }

    fn active_run_count(&self) -> usize {
        let guard = lock_active_runs(&self.active_runs);
        guard.len()
    }

    fn available_run_slots(&self) -> usize {
        self.max_concurrent_runs
            .saturating_sub(self.active_run_count())
    }

    fn try_register_run(&self, payload: &StartPayload) -> RunAdmission {
        if self.is_shutting_down() {
            return RunAdmission::ShuttingDown;
        }
        let run_id = &payload.run_id;
        let identity = RunLeaseIdentity::from_payload(payload);
        let mut guard = lock_active_runs(&self.active_runs);
        // Close the race where SIGTERM lands after the fast-path check but
        // before this request acquires the admission registry.
        if self.is_shutting_down() {
            return RunAdmission::ShuttingDown;
        }
        if let Some(existing) = guard.get(run_id) {
            if existing.identity == identity {
                return RunAdmission::Duplicate;
            }

            // Stale recovery can dispatch the same run to the same pooled
            // container under a fresh serviceId/leaseVersion. Cancel the old
            // task and replace its registry entry instead of incorrectly
            // returning a duplicate 202 that never starts the fresh lease.
            existing.cancellation_token.cancel();
            let cancellation_token = CancellationToken::new();
            guard.insert(
                run_id.clone(),
                ActiveRun {
                    identity: identity.clone(),
                    cancellation_token: cancellation_token.clone(),
                },
            );
            return RunAdmission::Registered {
                identity,
                cancellation_token,
                replaced: true,
            };
        }
        if guard.len() >= self.max_concurrent_runs {
            return RunAdmission::AtCapacity {
                active: guard.len(),
                max: self.max_concurrent_runs,
            };
        }
        let cancellation_token = CancellationToken::new();
        guard.insert(
            run_id.clone(),
            ActiveRun {
                identity: identity.clone(),
                cancellation_token: cancellation_token.clone(),
            },
        );
        RunAdmission::Registered {
            identity,
            cancellation_token,
            replaced: false,
        }
    }

    fn finish_run(&self, run_id: &str, identity: &RunLeaseIdentity) {
        let mut guard = lock_active_runs(&self.active_runs);
        if guard
            .get(run_id)
            .is_some_and(|active| &active.identity == identity)
        {
            guard.remove(run_id);
        }
    }

    fn begin_shutdown(&self) {
        self.shutting_down.store(true, Ordering::SeqCst);
    }

    fn is_shutting_down(&self) -> bool {
        self.shutting_down.load(Ordering::SeqCst)
    }

    async fn wait_for_runs_to_drain(&self, timeout: Duration) {
        let drained = tokio::time::timeout(timeout, async {
            while self.active_run_count() > 0 {
                sleep(Duration::from_millis(100)).await;
            }
        })
        .await;
        if drained.is_err() {
            warn!(
                active_runs = self.active_run_count(),
                "timed out waiting for agent runs to drain during shutdown"
            );
        }
    }
}

/// RAII guard that releases a registered run slot on every exit path of the
/// spawned run task — success, error, and panic-unwind. `finish_run` uses
/// The registry removes only the matching task identity from its `HashMap`, so
/// a stale guard cannot release a replacement task for the same run.
struct RunSlotGuard {
    state: Arc<ServiceState>,
    run_id: String,
    identity: RunLeaseIdentity,
}

impl Drop for RunSlotGuard {
    fn drop(&mut self) {
        self.state.finish_run(&self.run_id, &self.identity);
    }
}

fn lock_active_runs(
    active_runs: &Mutex<HashMap<String, ActiveRun>>,
) -> MutexGuard<'_, HashMap<String, ActiveRun>> {
    active_runs.lock().unwrap_or_else(|poisoned| {
        warn!("run registry lock poisoned; recovering current registry");
        poisoned.into_inner()
    })
}

#[derive(Debug)]
enum RunAdmission {
    Registered {
        identity: RunLeaseIdentity,
        cancellation_token: CancellationToken,
        replaced: bool,
    },
    Duplicate,
    AtCapacity {
        active: usize,
        max: usize,
    },
    ShuttingDown,
}

fn agent_router(state: &Arc<ServiceState>) -> Router {
    // tower / tower-http middleware stack:
    //   * `ConcurrencyLimitLayer` caps the total number of in-flight HTTP
    //     handlers (separate from the run-admission counter) so a flood of
    //     /health / malformed /start requests cannot exhaust tokio tasks.
    //   * `RequestBodyLimitLayer` rejects bodies larger than 64 KiB on /start
    //     to keep the process out of slow-body memory pressure.
    //   * `TimeoutLayer` aborts handlers that exceed
    //     `REQUEST_HANDLER_TIMEOUT_SECS` so a stalled connection cannot keep
    //     a slot pinned forever.
    Router::new()
        .route("/health", get(health))
        .route("/start", post(start))
        .with_state(state.clone())
        .layer(RequestBodyLimitLayer::new(START_REQUEST_BODY_LIMIT_BYTES))
        .layer(TimeoutLayer::with_status_code(
            StatusCode::REQUEST_TIMEOUT,
            Duration::from_secs(REQUEST_HANDLER_TIMEOUT_SECS),
        ))
        .layer(ConcurrencyLimitLayer::new(
            state.max_concurrent_runs.max(1) * 8,
        ))
}

#[tokio::main]
async fn main() -> AppResult<()> {
    init_tracing();

    let max_concurrent_runs = parse_max_concurrent_runs(env::var("MAX_CONCURRENT_RUNS").ok());
    let state = Arc::new(ServiceState::new(max_concurrent_runs));
    let app = agent_router(&state);

    let port = env::var("PORT")
        .ok()
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or(8080);
    // Native execution stays loopback-only by default. Container images and
    // managed container hosts set this explicitly to 0.0.0.0 so the private
    // container network can reach the process on its declared port.
    let bind_host = resolve_bind_host(env::var("TAKOS_AGENT_BIND_HOST").ok());
    let listener = tokio::net::TcpListener::bind((bind_host.as_str(), port)).await?;
    info!(port, host = bind_host, "takos-agent listening");
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal(state.clone()))
        .await?;
    // Cloudflare sends SIGTERM before rollout/idle termination. Existing runs
    // keep executing and may finalize if a real result is already available;
    // if the platform later kills the process, their DB lease stays running and
    // stale recovery reclaims it. Platform interruption is not user cancel.
    state
        .wait_for_runs_to_drain(Duration::from_secs(14 * 60))
        .await;
    Ok(())
}

async fn shutdown_signal(state: Arc<ServiceState>) {
    let ctrl_c = async {
        if let Err(error) = tokio::signal::ctrl_c().await {
            warn!(%error, "failed to install ctrl-c shutdown handler");
        }
    };

    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut signal) => {
                signal.recv().await;
            }
            Err(error) => warn!(%error, "failed to install SIGTERM shutdown handler"),
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        () = ctrl_c => {},
        () = terminate => {},
    }
    info!(
        active_runs = state.active_run_count(),
        "agent shutdown requested"
    );
    state.begin_shutdown();
}

async fn health(State(state): State<Arc<ServiceState>>) -> Json<Value> {
    // Concurrent-run counts are operator-only diagnostics. Hide them unless
    // `TAKOS_AGENT_HEALTH_INCLUDE_COUNTS=true` is explicitly set so an
    // unauthenticated probe cannot fingerprint capacity / load. The minimal
    // payload is sufficient for liveness checks.
    let include_counts = matches!(
        env::var("TAKOS_AGENT_HEALTH_INCLUDE_COUNTS")
            .ok()
            .map(|value| value.trim().to_ascii_lowercase())
            .as_deref(),
        Some("true") | Some("1") | Some("yes"),
    );
    let mut payload = json!({
        "status": "ok",
        "service": "takos-agent",
    });
    if include_counts {
        payload["runs"] = json!({
            "active": state.active_run_count(),
            "max": state.max_concurrent_runs,
            "available": state.available_run_slots(),
        });
    }
    Json(payload)
}

fn accepted_start_payload(
    run_id: &str,
    service_id: Option<&str>,
    duplicate: Option<bool>,
    replaced: Option<bool>,
) -> Value {
    let mut payload = json!({
        "accepted": true,
        "runId": run_id,
        "runtimeProtocolVersion": RUNTIME_PROTOCOL_VERSION,
    });
    if let Some(service_id) = service_id {
        payload["serviceId"] = json!(service_id);
    }
    if let Some(duplicate) = duplicate {
        payload["duplicate"] = json!(duplicate);
    }
    if let Some(replaced) = replaced {
        payload["replaced"] = json!(replaced);
    }
    payload
}

async fn start(
    State(state): State<Arc<ServiceState>>,
    headers: HeaderMap,
    body: Bytes,
) -> (StatusCode, Json<Value>) {
    if let Err(error) = authorize_start_request(&headers) {
        return error.into_response();
    }
    let Ok(payload) = serde_json::from_slice::<StartPayload>(&body) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "invalid start payload" })),
        );
    };

    let run_id = payload.run_id.clone();
    let service_id = payload.resolved_service_id().to_string();
    let (run_identity, run_cancellation_token, replaced) = match state.try_register_run(&payload) {
        RunAdmission::Registered {
            identity,
            cancellation_token,
            replaced,
        } => (identity, cancellation_token, replaced),
        RunAdmission::Duplicate => {
            return (
                StatusCode::ACCEPTED,
                Json(accepted_start_payload(&run_id, None, Some(true), None)),
            );
        }
        RunAdmission::AtCapacity { active, max } => {
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({
                    "error": "At capacity",
                    "active": active,
                    "max": max,
                })),
            );
        }
        RunAdmission::ShuttingDown => {
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": "Agent is shutting down" })),
            );
        }
    };

    let payload_for_task = payload;
    let run_id_for_task = run_id.clone();
    let state_for_task = state;
    tokio::spawn(async move {
        // The guard releases the run slot on success, error, AND panic-unwind,
        // so a panic in execute_run (or anything it awaits) can no longer leak
        // a permanent run slot.
        let _slot = RunSlotGuard {
            state: state_for_task.clone(),
            run_id: run_id_for_task,
            identity: run_identity,
        };
        if let Err(err) = execute_run(payload_for_task.clone(), run_cancellation_token).await {
            handle_run_task_error(&payload_for_task, err.as_ref()).await;
        }
        // `_slot` drops here, releasing the run slot.
    });

    (
        StatusCode::ACCEPTED,
        Json(accepted_start_payload(
            &run_id,
            Some(&service_id),
            None,
            Some(replaced),
        )),
    )
}

async fn handle_run_task_error(
    payload: &StartPayload,
    err: &(dyn std::error::Error + Send + Sync + 'static),
) {
    if is_run_authority_lost(err) {
        warn!(
            run_id = payload.run_id,
            error = %err,
            "run authority was revoked; stopping without stale finalization"
        );
        return;
    }
    if is_finalization_error(err) {
        // The selected completion may already be committed. Never translate a
        // transport/response failure here into a different `failed` model
        // outcome; bounded same-payload replay happens inside `complete_run`.
        error!(
            run_id = payload.run_id,
            error = %redaction::redact_secret_text(&err.to_string()),
            "atomic run finalization could not be confirmed"
        );
        return;
    }
    // Sanitize before logging: an upstream provider error body or decode error
    // embedded in `err` can carry a reflected credential.
    error!(
        run_id = payload.run_id,
        error = %redaction::redact_secret_text(&err.to_string()),
        "run execution failed"
    );
    if let Ok(client) = ControlRpcClient::new(payload) {
        let _ = client.tool_cleanup().await;
        let _ = handle_failure(&client, err, UsagePayload::default(), None).await;
    }
}

#[derive(Debug, PartialEq, Eq)]
enum StartAuthError {
    NotConfigured,
    Unauthorized,
}

impl StartAuthError {
    fn into_response(self) -> (StatusCode, Json<Value>) {
        match self {
            Self::NotConfigured => (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": "start auth token is not configured" })),
            ),
            Self::Unauthorized => (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "missing or invalid start authorization" })),
            ),
        }
    }
}

fn authorize_start_request(headers: &HeaderMap) -> Result<(), StartAuthError> {
    authorize_start_with_token(
        headers,
        env::var("TAKOS_AGENT_START_TOKEN")
            .ok()
            .filter(|value| !value.trim().is_empty()),
    )
}

fn authorize_start_with_token(
    headers: &HeaderMap,
    expected_token: Option<String>,
) -> Result<(), StartAuthError> {
    let expected_token = expected_token.ok_or(StartAuthError::NotConfigured)?;
    let Some(actual_token) = read_bearer_token(headers) else {
        return Err(StartAuthError::Unauthorized);
    };
    if constant_time_equal(actual_token, expected_token.trim()) {
        Ok(())
    } else {
        Err(StartAuthError::Unauthorized)
    }
}

fn read_bearer_token(headers: &HeaderMap) -> Option<&str> {
    let value = headers
        .get(axum::http::header::AUTHORIZATION)?
        .to_str()
        .ok()?;
    let (scheme, token) = value.split_once(' ')?;
    if scheme.eq_ignore_ascii_case("bearer") {
        let token = token.trim();
        if !token.is_empty() {
            return Some(token);
        }
    }
    None
}

fn constant_time_equal(actual: &str, expected: &str) -> bool {
    let actual = actual.as_bytes();
    let expected = expected.as_bytes();
    let len = actual.len().max(expected.len());
    let mut diff = actual.len() ^ expected.len();
    for index in 0..len {
        diff |= usize::from(*actual.get(index).unwrap_or(&0) ^ *expected.get(index).unwrap_or(&0));
    }
    diff == 0
}

fn init_tracing() {
    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info"));
    tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_target(false)
        .compact()
        .init();
}

fn parse_max_concurrent_runs(raw: Option<String>) -> usize {
    let Some(raw) = raw else {
        return DEFAULT_MAX_CONCURRENT_RUNS;
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return DEFAULT_MAX_CONCURRENT_RUNS;
    }
    trimmed
        .parse::<usize>()
        .ok()
        .filter(|value| *value >= 1)
        .unwrap_or(DEFAULT_MAX_CONCURRENT_RUNS)
}

fn resolve_bind_host(raw: Option<String>) -> String {
    raw.map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "127.0.0.1".to_string())
}

#[cfg(test)]
mod tests {
    use super::{
        accepted_start_payload, agent_router, authorize_start_with_token, handle_failure,
        handle_run_task_error, parse_max_concurrent_runs, resolve_bind_host, RunAdmission,
        ServiceState, StartAuthError, RUNTIME_PROTOCOL_VERSION,
    };
    use crate::control_rpc::{ControlRpcClient, StartPayload, UsagePayload};
    use crate::run_completion::handle_success;
    use axum::body::{to_bytes, Body};
    use axum::extract::State;
    use axum::http::Request;
    use axum::http::{header::AUTHORIZATION, HeaderMap, HeaderValue, StatusCode};
    use axum::response::{IntoResponse, Response};
    use axum::routing::post;
    use axum::{Json, Router};
    use std::sync::Arc;
    use takos_agent_engine::domain::LoopStatus;
    use takos_agent_engine::ids::{LoopId, SessionId};
    use takos_agent_engine::SessionResponse;
    use tokio::sync::Mutex;
    use tower::ServiceExt;

    #[tokio::test]
    async fn router_serves_health_and_rejects_unsupported_start_requests() {
        let state = Arc::new(ServiceState::new(2));
        let app = agent_router(&state);

        let health = app
            .clone()
            .oneshot(Request::get("/health").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(health.status(), StatusCode::OK);
        let body = to_bytes(health.into_body(), 1024).await.unwrap();
        let payload: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(payload["status"], "ok");
        assert_eq!(payload["service"], "takos-agent");

        let unsupported = app
            .clone()
            .oneshot(Request::get("/start").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(unsupported.status(), StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(unsupported.headers()[axum::http::header::ALLOW], "POST");

        let oversized_body = vec![b' '; 64 * 1024 + 1];
        let oversized = app
            .oneshot(
                Request::post("/start")
                    .header(axum::http::header::CONTENT_LENGTH, oversized_body.len())
                    .body(Body::from(oversized_body))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(oversized.status(), StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(state.active_run_count(), 0);
    }

    fn start_payload(run_id: &str, service_id: &str, lease_version: u32) -> StartPayload {
        StartPayload {
            run_id: run_id.to_string(),
            worker_id: service_id.to_string(),
            service_id: Some(service_id.to_string()),
            model: Some("local-smoke".to_string()),
            lease_version: Some(lease_version),
            executor_tier: Some(1),
            executor_container_id: Some("container-test".to_string()),
            checkpoint_protocol_version: Some(1),
            control_rpc_base_url: "http://127.0.0.1:1".to_string(),
            control_rpc_token: "test-token".to_string(),
        }
    }

    #[test]
    fn parse_max_concurrent_runs_defaults_to_five() {
        assert_eq!(parse_max_concurrent_runs(None), 5);
        assert_eq!(parse_max_concurrent_runs(Some(String::new())), 5);
        assert_eq!(parse_max_concurrent_runs(Some("0".to_string())), 5);
        assert_eq!(parse_max_concurrent_runs(Some("invalid".to_string())), 5);
    }

    #[test]
    fn accepted_start_responses_negotiate_runtime_protocol_v2() {
        let started = accepted_start_payload("run-1", Some("service-1"), None, Some(false));
        let duplicate = accepted_start_payload("run-1", None, Some(true), None);

        assert_eq!(RUNTIME_PROTOCOL_VERSION, 2);
        assert_eq!(started["runtimeProtocolVersion"], 2);
        assert_eq!(duplicate["runtimeProtocolVersion"], 2);
        assert_eq!(started["serviceId"], "service-1");
        assert_eq!(duplicate["duplicate"], true);
    }

    #[test]
    fn bind_host_defaults_to_loopback_and_honors_container_contract() {
        assert_eq!(resolve_bind_host(None), "127.0.0.1");
        assert_eq!(resolve_bind_host(Some(String::new())), "127.0.0.1");
        assert_eq!(resolve_bind_host(Some(" 0.0.0.0 ".to_string())), "0.0.0.0");
    }

    #[tokio::test]
    async fn failure_message_and_terminal_status_use_one_complete_run_rpc() {
        type CapturedRequests = Arc<Mutex<Vec<(String, serde_json::Value)>>>;

        async fn record_request(
            State(requests): State<CapturedRequests>,
            request: Request<Body>,
        ) -> Json<serde_json::Value> {
            let path = request.uri().path().to_string();
            let body = to_bytes(request.into_body(), 1024 * 1024)
                .await
                .expect("complete-run body");
            let payload = serde_json::from_slice(&body).expect("complete-run JSON");
            requests.lock().await.push((path, payload));
            Json(serde_json::json!({}))
        }

        let requests = Arc::new(Mutex::new(Vec::new()));
        let app = Router::new()
            .fallback(post(record_request))
            .with_state(requests.clone());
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
            run_id: "run-failure-order".to_string(),
            worker_id: "worker-failure-order".to_string(),
            service_id: Some("service-failure-order".to_string()),
            model: Some("local-smoke".to_string()),
            lease_version: Some(1),
            executor_tier: Some(1),
            executor_container_id: Some("container-failure-order".to_string()),
            checkpoint_protocol_version: Some(1),
            control_rpc_base_url: format!("http://{address}"),
            control_rpc_token: "test-token".to_string(),
        })
        .expect("control RPC client should build");

        handle_failure(
            &client,
            &std::io::Error::other("model request failed"),
            UsagePayload::default(),
            None,
        )
        .await
        .expect("failure should be finalized");

        server.abort();
        let requests = requests.lock().await.clone();
        let completion = requests
            .iter()
            .find(|(path, _)| path.ends_with("/complete-run"))
            .map(|(_, payload)| payload)
            .expect("failure should use complete-run");
        assert_eq!(completion["status"], "failed");
        assert_eq!(completion["messages"][0]["role"], "assistant");
        assert!(completion["messages"][0]["content"]
            .as_str()
            .is_some_and(|content| content.contains("agent run failed")));
        assert!(!requests
            .iter()
            .any(|(path, _)| path.ends_with("/add-message")));
        assert!(!requests
            .iter()
            .any(|(path, _)| path.ends_with("/update-run-status")));
    }

    #[tokio::test]
    async fn task_failure_handler_does_not_rewrite_an_unconfirmed_finalization_as_failed() {
        type CapturedRequests = Arc<Mutex<Vec<(String, serde_json::Value)>>>;

        async fn record_request(
            State(requests): State<CapturedRequests>,
            request: Request<Body>,
        ) -> Response {
            let path = request.uri().path().to_string();
            let body = to_bytes(request.into_body(), 1024 * 1024)
                .await
                .expect("request body");
            let payload = serde_json::from_slice(&body).expect("request JSON");
            requests.lock().await.push((path, payload));
            (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(serde_json::json!({ "error": "temporary" })),
            )
                .into_response()
        }

        let requests = Arc::new(Mutex::new(Vec::new()));
        let app = Router::new()
            .fallback(post(record_request))
            .with_state(requests.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("test listener should bind");
        let address = listener.local_addr().expect("test listener address");
        let server = tokio::spawn(async move {
            axum::serve(listener, app)
                .await
                .expect("test server should serve");
        });
        let payload = StartPayload {
            run_id: "run-unconfirmed-finalization".to_string(),
            worker_id: "worker-unconfirmed-finalization".to_string(),
            service_id: Some("service-unconfirmed-finalization".to_string()),
            model: Some("local-smoke".to_string()),
            lease_version: Some(1),
            executor_tier: Some(1),
            executor_container_id: Some("container-unconfirmed-finalization".to_string()),
            checkpoint_protocol_version: Some(1),
            control_rpc_base_url: format!("http://{address}"),
            control_rpc_token: "test-token".to_string(),
        };
        let response = SessionResponse {
            session_id: SessionId::new(),
            loop_id: LoopId::new(),
            status: LoopStatus::Finished,
            assistant_message: Some("completed answer".to_string()),
            turn_messages: Vec::new(),
            activated_raw_count: 0,
            activated_abstract_count: 0,
            tool_results_count: 0,
            completed_steps: 1,
            tool_rounds_completed: 0,
        };
        let error = handle_success(
            &ControlRpcClient::new(&payload).expect("control RPC client should build"),
            &response,
            UsagePayload::default(),
        )
        .await
        .expect_err("bounded finalization retries should remain unconfirmed");

        handle_run_task_error(&payload, error.as_ref()).await;

        server.abort();
        let requests = requests.lock().await;
        assert_eq!(
            requests.len(),
            3,
            "complete-run should retry at most three times"
        );
        assert!(requests.iter().all(|(path, body)| {
            path.ends_with("/complete-run") && body["status"] == "completed"
        }));
        assert!(requests
            .iter()
            .all(|(_, body)| body["output"] == "completed answer"));
    }

    #[test]
    fn start_auth_requires_configured_bearer_token() {
        let mut headers = HeaderMap::new();
        headers.insert(
            AUTHORIZATION,
            HeaderValue::from_static("Bearer start-secret"),
        );

        assert_eq!(
            authorize_start_with_token(&headers, Some("start-secret".to_string())),
            Ok(())
        );
        assert_eq!(
            authorize_start_with_token(&headers, Some("other-secret".to_string())),
            Err(StartAuthError::Unauthorized)
        );
        assert_eq!(
            authorize_start_with_token(&HeaderMap::new(), Some("start-secret".to_string())),
            Err(StartAuthError::Unauthorized)
        );
        assert_eq!(
            authorize_start_with_token(&headers, None),
            Err(StartAuthError::NotConfigured)
        );
    }

    #[test]
    fn run_admission_accepts_duplicates_before_capacity_check() {
        let state = ServiceState::new(1);
        let run_1 = start_payload("run-1", "service-1", 1);
        let run_2 = start_payload("run-2", "service-2", 1);

        assert!(matches!(
            state.try_register_run(&run_1),
            RunAdmission::Registered {
                replaced: false,
                ..
            }
        ));
        assert!(matches!(
            state.try_register_run(&run_1),
            RunAdmission::Duplicate
        ));
        assert!(matches!(
            state.try_register_run(&run_2),
            RunAdmission::AtCapacity { active: 1, max: 1 }
        ));
    }

    #[test]
    fn run_admission_replaces_a_stale_lease_and_fences_old_slot_cleanup() {
        let state = ServiceState::new(1);
        let old_payload = start_payload("run-1", "service-old", 1);
        let new_payload = start_payload("run-1", "service-new", 2);

        let (old_identity, old_token) = match state.try_register_run(&old_payload) {
            RunAdmission::Registered {
                identity,
                cancellation_token,
                replaced: false,
            } => (identity, cancellation_token),
            other => panic!("unexpected admission: {other:?}"),
        };
        let (new_identity, new_token) = match state.try_register_run(&new_payload) {
            RunAdmission::Registered {
                identity,
                cancellation_token,
                replaced: true,
            } => (identity, cancellation_token),
            other => panic!("unexpected replacement admission: {other:?}"),
        };

        assert!(old_token.is_cancelled());
        assert!(!new_token.is_cancelled());
        assert_eq!(state.active_run_count(), 1);

        // The old task can finish after the replacement started. Its guard
        // must not remove the fresh lease's registry entry.
        state.finish_run("run-1", &old_identity);
        assert_eq!(state.active_run_count(), 1);
        state.finish_run("run-1", &new_identity);
        assert_eq!(state.active_run_count(), 0);
    }

    #[test]
    fn shutdown_rejects_new_starts_without_user_cancelling_active_runs() {
        let state = ServiceState::new(2);
        let first = start_payload("run-1", "service-1", 1);
        let replacement = start_payload("run-1", "service-2", 2);
        let second = start_payload("run-2", "service-3", 1);
        let first_token = match state.try_register_run(&first) {
            RunAdmission::Registered {
                cancellation_token, ..
            } => cancellation_token,
            other => panic!("unexpected first admission: {other:?}"),
        };

        state.begin_shutdown();

        assert!(state.is_shutting_down());
        assert!(!first_token.is_cancelled());
        assert!(matches!(
            state.try_register_run(&replacement),
            RunAdmission::ShuttingDown
        ));
        assert!(matches!(
            state.try_register_run(&second),
            RunAdmission::ShuttingDown
        ));
        assert_eq!(state.active_run_count(), 1);
    }
}
