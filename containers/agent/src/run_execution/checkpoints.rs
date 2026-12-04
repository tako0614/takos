//! Select the engine's checkpoint repository and distinguish the two Worker reads.

use std::sync::Arc;

use takos_agent_engine::domain::LoopState;
use takos_agent_engine::model::ConversationMessage;
use takos_agent_engine::storage::{InMemoryLoopStateRepository, LoopStateRepository};
use takos_agent_engine::ExecutionState;

use crate::control_rpc::{ControlRpcClient, ControlRpcLoopStateRepository};
use crate::run_fatal_state::RunFatalState;
use crate::usage::UsageTracker;
use crate::AppResult;

pub(super) struct RunCheckpoints<'a> {
    client: &'a ControlRpcClient,
    durable: Option<Arc<ControlRpcLoopStateRepository>>,
}

impl<'a> RunCheckpoints<'a> {
    pub(super) fn durable(
        client: &'a ControlRpcClient,
        usage_tracker: Arc<UsageTracker>,
        fatal_state: &RunFatalState,
    ) -> Self {
        Self {
            client,
            durable: Some(Arc::new(ControlRpcLoopStateRepository::new(
                client.clone(),
                usage_tracker,
                fatal_state.clone(),
            ))),
        }
    }

    pub(super) fn in_memory(client: &'a ControlRpcClient) -> Self {
        Self {
            client,
            durable: None,
        }
    }

    /// Restore the Worker-owned checkpoint and its accounting for engine startup.
    pub(super) async fn load_for_resume(&self) -> AppResult<Option<LoopState>> {
        match &self.durable {
            Some(repository) => repository.load_current().await,
            None => Ok(None),
        }
    }

    pub(super) fn engine_repository(&self) -> Arc<dyn LoopStateRepository> {
        match &self.durable {
            Some(repository) => repository.clone(),
            None => Arc::new(InMemoryLoopStateRepository::default()),
        }
    }

    /// Read the final transcript without restoring usage or fatal state.
    pub(super) async fn read_failure_turn_messages(&self) -> Option<Vec<ConversationMessage>> {
        self.durable.as_ref()?;
        let checkpoint = self
            .client
            .load_engine_checkpoint_response()
            .await
            .ok()?
            .checkpoint?;
        let (state, _, _) = ExecutionState::from_checkpoint(checkpoint).ok()?;
        Some(state.turn_messages)
    }
}
