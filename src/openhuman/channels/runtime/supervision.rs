//! Supervisor helpers for channel listeners.

use super::super::context::{
    CHANNEL_MAX_IN_FLIGHT_MESSAGES, CHANNEL_MIN_IN_FLIGHT_MESSAGES, CHANNEL_PARALLELISM_PER_CHANNEL,
};
use super::super::traits;
use super::super::Channel;
use crate::core::event_bus::{publish_global, DomainEvent};
use std::sync::Arc;
use std::time::Duration;

pub(crate) fn spawn_supervised_listener(
    ch: Arc<dyn Channel>,
    tx: tokio::sync::mpsc::Sender<traits::ChannelMessage>,
    initial_backoff_secs: u64,
    max_backoff_secs: u64,
) -> tokio::task::JoinHandle<()> {
    // This helper is used directly in tests and isolated runtime paths, so make
    // sure channel health events always have a live bus + subscriber target.
    crate::core::event_bus::init_global(crate::core::event_bus::DEFAULT_CAPACITY);
    crate::openhuman::health::bus::register_health_subscriber();

    tokio::spawn(async move {
        let component = format!("channel:{}", ch.name());
        let mut backoff = initial_backoff_secs.max(1);
        let max_backoff = max_backoff_secs.max(backoff);

        tracing::info!(
            channel = ch.name(),
            initial_backoff_secs,
            max_backoff_secs,
            "[channels] supervised listener started"
        );

        loop {
            publish_global(DomainEvent::ChannelConnected {
                channel: ch.name().to_string(),
            });
            tracing::debug!(
                channel = ch.name(),
                "[channels] listener entering recv loop"
            );
            let result = ch.listen(tx.clone()).await;

            if tx.is_closed() {
                break;
            }

            match result {
                Ok(()) => {
                    // Treat "clean" exits the same as errors for backoff
                    // purposes. A long-lived listener that returns `Ok(())`
                    // while `tx` is still open is, by definition, an
                    // unexpected disconnect — the supervisor's loop only
                    // continues when the channel was supposed to keep
                    // running. Resetting backoff here caused tight
                    // reconnect loops (notably on Discord, which exits the
                    // gateway read loop on op 7 / op 9 / Close frames),
                    // burning through Discord's per-day IDENTIFY cap and
                    // tripping its rate-limiter into resetting the bot
                    // token. Apply exponential backoff regardless of how
                    // the listener exited; the only "ran successfully"
                    // signal that matters is the supervisor seeing tx
                    // closed (handled above) and breaking the outer loop.
                    tracing::warn!("Channel {} exited unexpectedly; restarting", ch.name());
                    publish_global(DomainEvent::ChannelDisconnected {
                        channel: ch.name().to_string(),
                        reason: "exited unexpectedly".to_string(),
                    });
                }
                Err(e) => {
                    tracing::error!("Channel {} error: {e}; restarting", ch.name());
                    publish_global(DomainEvent::ChannelDisconnected {
                        channel: ch.name().to_string(),
                        reason: e.to_string(),
                    });
                }
            }

            publish_global(DomainEvent::HealthRestarted {
                component: component.clone(),
            });
            tokio::time::sleep(Duration::from_secs(backoff)).await;
            // Double backoff AFTER sleeping so first error uses initial_backoff
            backoff = backoff.saturating_mul(2).min(max_backoff);
        }
    })
}

pub(crate) fn compute_max_in_flight_messages(channel_count: usize) -> usize {
    channel_count
        .saturating_mul(CHANNEL_PARALLELISM_PER_CHANNEL)
        .clamp(
            CHANNEL_MIN_IN_FLIGHT_MESSAGES,
            CHANNEL_MAX_IN_FLIGHT_MESSAGES,
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compute_max_in_flight_messages_zero_channels() {
        let result = compute_max_in_flight_messages(0);
        assert_eq!(result, CHANNEL_MIN_IN_FLIGHT_MESSAGES);
    }

    #[test]
    fn compute_max_in_flight_messages_one_channel() {
        let result = compute_max_in_flight_messages(1);
        assert!(result >= CHANNEL_MIN_IN_FLIGHT_MESSAGES);
        assert!(result <= CHANNEL_MAX_IN_FLIGHT_MESSAGES);
    }

    #[test]
    fn compute_max_in_flight_messages_many_channels() {
        let result = compute_max_in_flight_messages(100);
        assert_eq!(result, CHANNEL_MAX_IN_FLIGHT_MESSAGES);
    }

    #[test]
    fn compute_max_in_flight_messages_clamps_to_min() {
        let result = compute_max_in_flight_messages(0);
        assert!(result >= CHANNEL_MIN_IN_FLIGHT_MESSAGES);
    }

    #[test]
    fn compute_max_in_flight_messages_clamps_to_max() {
        let result = compute_max_in_flight_messages(usize::MAX);
        assert!(result <= CHANNEL_MAX_IN_FLIGHT_MESSAGES);
    }

    // Regression: clean `Ok(())` exits from `listen()` previously reset the
    // backoff to `initial_backoff_secs`, causing tight reconnect loops on
    // channels (e.g. Discord) whose listener exits cleanly on transient
    // disconnects. Discord rate-limits IDENTIFY at ~1000/day; the old behavior
    // could blow through that in minutes. The supervisor must apply
    // exponential backoff regardless of how the listener exited.
    #[tokio::test(start_paused = true)]
    async fn supervisor_does_not_reset_backoff_on_clean_listener_exit() {
        use crate::openhuman::channels::traits::{ChannelMessage, SendMessage};
        use async_trait::async_trait;
        use std::sync::atomic::{AtomicU32, Ordering};

        struct InstantOkChannel {
            calls: Arc<AtomicU32>,
        }

        #[async_trait]
        impl Channel for InstantOkChannel {
            fn name(&self) -> &str {
                "test-instant-ok"
            }
            async fn send(&self, _message: &SendMessage) -> anyhow::Result<()> {
                Ok(())
            }
            async fn listen(
                &self,
                _tx: tokio::sync::mpsc::Sender<ChannelMessage>,
            ) -> anyhow::Result<()> {
                self.calls.fetch_add(1, Ordering::SeqCst);
                Ok(())
            }
        }

        let calls = Arc::new(AtomicU32::new(0));
        let ch = Arc::new(InstantOkChannel {
            calls: calls.clone(),
        });
        let (tx, _rx) = tokio::sync::mpsc::channel::<ChannelMessage>(32);

        let handle = spawn_supervised_listener(ch, tx, 1, 8);

        // With paused clock, advance 10s in 100ms increments. Each `yield_now`
        // lets the supervised task run. With exponential backoff (1s, 2s, 4s,
        // 8s capped), only ~4 listen() invocations should fit in 10s. The old
        // buggy behavior (reset to 1s on Ok) would yield ~10 invocations.
        for _ in 0..100 {
            tokio::time::advance(Duration::from_millis(100)).await;
            tokio::task::yield_now().await;
        }

        handle.abort();
        let n = calls.load(Ordering::SeqCst);
        assert!(
            n <= 5,
            "supervisor restarted {n} times in 10s on clean Ok(()) exits — \
             backoff is not escalating; expected exponential growth (1,2,4,8 capped)"
        );
    }
}
