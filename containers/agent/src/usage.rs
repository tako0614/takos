use std::sync::{Mutex, MutexGuard};

use serde::{Deserialize, Serialize};
use tracing::warn;

/// Conservative tokenizer-independent estimate used before provider usage is
/// available. CJK code points commonly occupy at least one token while dense
/// JSON/code/identifiers need a character-based fallback because they may have
/// no whitespace at all.
#[must_use]
pub fn estimate_tokens(text: &str) -> usize {
    if text.is_empty() {
        return 0;
    }
    let mut cjk = 0usize;
    let mut other_non_whitespace = 0usize;
    for ch in text.chars() {
        if is_cjk(ch) {
            cjk = cjk.saturating_add(1);
        } else if !ch.is_whitespace() {
            other_non_whitespace = other_non_whitespace.saturating_add(1);
        }
    }
    cjk.saturating_add(other_non_whitespace.saturating_add(3) / 4)
        .max(1)
}

const fn is_cjk(ch: char) -> bool {
    matches!(
        ch as u32,
        0x3000..=0x9fff | 0xf900..=0xfaff | 0xfe30..=0xfe6f
    )
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSnapshot {
    pub input_tokens: usize,
    pub output_tokens: usize,
    /// Subset of `input_tokens` served from the provider's prompt cache (OpenAI
    /// automatic prefix caching). Reported so the run ledger can price cache
    /// reads at the discounted rate and surface cache effectiveness.
    pub cached_input_tokens: usize,
}

#[derive(Debug, Default)]
pub struct UsageTracker {
    inner: Mutex<UsageSnapshot>,
}

impl UsageTracker {
    pub fn record(&self, input_tokens: usize, output_tokens: usize, cached_input_tokens: usize) {
        let mut guard = lock_usage_snapshot(&self.inner);
        guard.input_tokens = guard.input_tokens.saturating_add(input_tokens);
        guard.output_tokens = guard.output_tokens.saturating_add(output_tokens);
        guard.cached_input_tokens = guard
            .cached_input_tokens
            .saturating_add(cached_input_tokens);
    }

    /// Restore the cumulative provider usage persisted with an engine
    /// checkpoint. A fresh replacement container calls this exactly once
    /// before issuing another model request, so later `record` calls extend
    /// rather than replace the pre-crash total.
    pub fn restore(&self, snapshot: UsageSnapshot) {
        *lock_usage_snapshot(&self.inner) = snapshot;
    }

    pub fn snapshot(&self) -> UsageSnapshot {
        lock_usage_snapshot(&self.inner).clone()
    }
}

fn lock_usage_snapshot(inner: &Mutex<UsageSnapshot>) -> MutexGuard<'_, UsageSnapshot> {
    inner.lock().unwrap_or_else(|poisoned| {
        // Preserve the target used by existing log filters.
        warn!(
            target: "takos_agent::engine_support",
            "usage tracker lock poisoned; recovering current snapshot"
        );
        poisoned.into_inner()
    })
}

#[cfg(test)]
mod tests {
    use super::{estimate_tokens, UsageSnapshot, UsageTracker};

    #[test]
    fn token_estimator_accounts_for_japanese_and_dense_json() {
        assert_eq!(estimate_tokens("日本語の長い入力"), 8);
        let dense_json = format!(r#"{{"payload":"{}"}}"#, "x".repeat(400));
        assert!(estimate_tokens(&dense_json) >= 100);
        assert_eq!(estimate_tokens(""), 0);
    }

    #[test]
    fn restored_usage_is_extended_instead_of_recounted() {
        let tracker = UsageTracker::default();
        tracker.restore(UsageSnapshot {
            input_tokens: 12,
            output_tokens: 5,
            cached_input_tokens: 2,
        });
        tracker.record(3, 1, 1);

        assert_eq!(
            tracker.snapshot(),
            UsageSnapshot {
                input_tokens: 15,
                output_tokens: 6,
                cached_input_tokens: 3,
            },
        );
    }
}
