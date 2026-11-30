use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use takos_agent_engine::domain::LoopState;
use takos_agent_engine::ids::{LoopId, SessionId};
use takos_agent_engine::storage::LoopStateRepository;
use takos_agent_engine::{EngineError, Result as EngineResult};

use super::ControlRpcClient;
use crate::engine_support::UsageTracker;
use crate::AppResult;

#[derive(Clone)]
pub struct ControlRpcLoopStateRepository {
    client: ControlRpcClient,
    usage_tracker: Arc<UsageTracker>,
    fatal_error: Arc<Mutex<Option<String>>>,
}

impl ControlRpcLoopStateRepository {
    pub fn new(
        client: ControlRpcClient,
        usage_tracker: Arc<UsageTracker>,
        fatal_error: Arc<Mutex<Option<String>>>,
    ) -> Self {
        Self {
            client,
            usage_tracker,
            fatal_error,
        }
    }

    pub async fn load_current(&self) -> AppResult<Option<LoopState>> {
        let (checkpoint, usage, fatal_error) = self.client.load_engine_checkpoint().await?;
        self.usage_tracker.restore(usage);
        *self
            .fatal_error
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = fatal_error;
        Ok(checkpoint)
    }
}

#[async_trait]
impl LoopStateRepository for ControlRpcLoopStateRepository {
    async fn save_checkpoint(&self, state: LoopState) -> EngineResult<()> {
        let usage = self.usage_tracker.snapshot();
        let fatal_error = self
            .fatal_error
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        // The engine already committed a Running checkpoint immediately before
        // invoking this tool node. Once its remote outcome becomes uncertain,
        // leave that safe pointer untouched instead of replacing it with a
        // reasonless Cancelled/Failed checkpoint. This is also rollback-safe:
        // a v1 Worker can drop the v2 fatal field, but recovery re-enters only
        // the operation-ledger lookup, which cannot replay the mutation/model.
        if fatal_error.is_some() {
            return Ok(());
        }
        self.client
            .save_engine_checkpoint(&state, &usage)
            .await
            .map_err(|error| {
                EngineError::Storage(format!("control-plane checkpoint save failed: {error}"))
            })
    }

    async fn load_checkpoint(
        &self,
        session_id: &SessionId,
        loop_id: &LoopId,
    ) -> EngineResult<Option<LoopState>> {
        let checkpoint = self.load_current().await.map_err(|error| {
            EngineError::Storage(format!("control-plane checkpoint load failed: {error}"))
        })?;
        match checkpoint {
            Some(checkpoint)
                if checkpoint.session_id != *session_id || checkpoint.loop_id != *loop_id =>
            {
                Err(EngineError::Storage(
                    "control-plane checkpoint identity does not match the requested loop"
                        .to_string(),
                ))
            }
            value => Ok(value),
        }
    }

    async fn clear_checkpoint(
        &self,
        _session_id: &SessionId,
        _loop_id: &LoopId,
    ) -> EngineResult<()> {
        // Keep the final pre-node checkpoint until complete-run atomically
        // commits the transcript and terminal Run ledger. Clearing here would
        // reopen a crash window between engine completion and that commit.
        Ok(())
    }
}
