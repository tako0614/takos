use std::sync::{Arc, Mutex, MutexGuard};

/// The fatal outcome shared by a run's tool executor and checkpoint repository.
#[derive(Clone, Default)]
pub struct RunFatalState(Arc<Mutex<Option<String>>>);

impl RunFatalState {
    pub(crate) fn snapshot(&self) -> Option<String> {
        self.lock().clone()
    }

    /// Apply the Worker checkpoint's value, including an absent fatal error.
    pub(crate) fn restore_checkpoint(&self, error: Option<String>) {
        *self.lock() = error;
    }

    pub(crate) fn record_first(&self, error: String) {
        let mut fatal_error = self.lock();
        if fatal_error.is_none() {
            *fatal_error = Some(error);
        }
    }

    fn lock(&self) -> MutexGuard<'_, Option<String>> {
        self.0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

#[cfg(test)]
mod tests {
    use super::RunFatalState;

    #[test]
    fn records_only_the_first_error_across_clones() {
        let state = RunFatalState::default();
        let clone = state.clone();

        assert_eq!(state.snapshot(), None);
        clone.record_first("first error".to_string());
        state.record_first("second error".to_string());

        assert_eq!(clone.snapshot().as_deref(), Some("first error"));
        assert_eq!(RunFatalState::default().snapshot(), None);
    }

    #[test]
    fn checkpoint_restore_can_replace_and_clear_an_error() {
        let state = RunFatalState::default();
        state.record_first("local error".to_string());

        state.restore_checkpoint(Some("saved error".to_string()));
        state.record_first("later error".to_string());
        assert_eq!(state.snapshot().as_deref(), Some("saved error"));

        state.restore_checkpoint(None);
        assert_eq!(state.snapshot(), None);
        state.record_first("new error".to_string());
        assert_eq!(state.snapshot().as_deref(), Some("new error"));
    }

    #[test]
    fn operations_recover_poisoned_state() {
        let state = RunFatalState::default();
        state.record_first("local error".to_string());
        let poisoned = std::panic::catch_unwind(|| {
            let _guard = state.lock();
            panic!("poison the fatal state for this test");
        });

        assert!(poisoned.is_err());
        state.record_first("second error".to_string());
        assert_eq!(state.snapshot().as_deref(), Some("local error"));
        state.restore_checkpoint(None);
        state.record_first("new error".to_string());
        assert_eq!(state.snapshot().as_deref(), Some("new error"));
    }
}
