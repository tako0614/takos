use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use tokio::time::sleep;
use tokio_util::sync::CancellationToken;
use tracing::warn;

use crate::control_rpc::StartPayload;
use crate::TRACE_TARGET;

#[derive(Clone)]
pub(super) struct ServiceState {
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
    pub(super) fn new(max_concurrent_runs: usize) -> Self {
        Self {
            active_runs: Arc::new(Mutex::new(HashMap::new())),
            shutting_down: Arc::new(AtomicBool::new(false)),
            max_concurrent_runs,
        }
    }

    pub(super) fn active_run_count(&self) -> usize {
        let guard = lock_active_runs(&self.active_runs);
        guard.len()
    }

    pub(super) fn max_concurrent_runs(&self) -> usize {
        self.max_concurrent_runs
    }

    pub(super) fn available_run_slots(&self) -> usize {
        self.max_concurrent_runs
            .saturating_sub(self.active_run_count())
    }

    pub(super) fn try_register_run(&self, payload: &StartPayload) -> RunAdmission {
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
        let replaced = if let Some(existing) = guard.get(run_id) {
            if existing.identity == identity {
                return RunAdmission::Duplicate;
            }

            // Stale recovery can dispatch the same run to the same pooled
            // container under a fresh serviceId/leaseVersion. Cancel the old
            // task and replace its registry entry instead of incorrectly
            // returning a duplicate 202 that never starts the fresh lease.
            existing.cancellation_token.cancel();
            true
        } else if guard.len() >= self.max_concurrent_runs {
            return RunAdmission::AtCapacity {
                active: guard.len(),
                max: self.max_concurrent_runs,
            };
        } else {
            false
        };
        let cancellation_token = CancellationToken::new();
        guard.insert(
            run_id.clone(),
            ActiveRun {
                identity: identity.clone(),
                cancellation_token: cancellation_token.clone(),
            },
        );
        drop(guard);

        RunAdmission::Registered {
            run: RegisteredRun {
                run_id: run_id.clone(),
                identity,
                cancellation_token,
            },
            replaced,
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

    pub(super) fn begin_shutdown(&self) {
        self.shutting_down.store(true, Ordering::SeqCst);
    }

    pub(super) fn is_shutting_down(&self) -> bool {
        self.shutting_down.load(Ordering::SeqCst)
    }

    pub(super) async fn wait_for_runs_to_drain(&self, timeout: Duration) {
        let drained = tokio::time::timeout(timeout, async {
            while self.active_run_count() > 0 {
                sleep(Duration::from_millis(100)).await;
            }
        })
        .await;
        if drained.is_err() {
            warn!(
                target: TRACE_TARGET,
                active_runs = self.active_run_count(),
                "timed out waiting for agent runs to drain during shutdown"
            );
        }
    }
}

/// A registered run carries its lease identity and cancellation token together.
#[derive(Debug)]
pub(super) struct RegisteredRun {
    run_id: String,
    identity: RunLeaseIdentity,
    cancellation_token: CancellationToken,
}

impl RegisteredRun {
    /// Enter the run task on its first poll. The slot guard covers execution
    /// and asynchronous error handling until the task returns or is dropped.
    pub(super) fn enter(self, state: &Arc<ServiceState>) -> (RunSlotGuard, CancellationToken) {
        (
            RunSlotGuard {
                state: state.clone(),
                run_id: self.run_id,
                identity: self.identity,
            },
            self.cancellation_token,
        )
    }
}

/// Release only the matching lease's slot when the task exits.
pub(super) struct RunSlotGuard {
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
        warn!(target: TRACE_TARGET, "run registry lock poisoned; recovering current registry");
        poisoned.into_inner()
    })
}

#[derive(Debug)]
pub(super) enum RunAdmission {
    Registered { run: RegisteredRun, replaced: bool },
    Duplicate,
    AtCapacity { active: usize, max: usize },
    ShuttingDown,
}
