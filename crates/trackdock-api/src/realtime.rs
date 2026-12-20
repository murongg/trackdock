use std::pin::Pin;
use std::sync::Arc;

use async_trait::async_trait;
use futures_core::stream::BoxStream;
use tokio_stream::wrappers::BroadcastStream;
use tokio_stream::StreamExt;
use tracing::{info, warn};
use trackdock_core::{
    LiveEventDto, QueueBackend, RealtimeBroker, TrackdockError, TrackdockResult,
};
use trackdock_worker::ShardedIngestDispatcher;
use uuid::Uuid;

/// Default L0–L2 zero-dependency realtime broker reading from the in-process worker broadcast bus.
#[derive(Clone)]
pub struct LocalRealtimeBroker {
    dispatcher: ShardedIngestDispatcher,
}

impl LocalRealtimeBroker {
    pub fn new(dispatcher: ShardedIngestDispatcher) -> Self {
        Self { dispatcher }
    }
}

#[async_trait]
impl RealtimeBroker for LocalRealtimeBroker {
    async fn publish(&self, _project_id: Uuid, _event: LiveEventDto) -> TrackdockResult<()> {
        Ok(())
    }

    async fn subscribe(
        &self,
        project_id: Uuid,
    ) -> TrackdockResult<BoxStream<'static, LiveEventDto>> {
        let rx = self.dispatcher.subscribe_live();
        let stream = BroadcastStream::new(rx).filter_map(move |msg| match msg {
            Ok(ev) if ev.project_id == project_id => Some(ev),
            _ => None,
        });
        Ok(Box::pin(stream))
    }
}

/// L3 distributed NATS Core / JetStream realtime broker for multi-instance API fan-out.
#[derive(Clone)]
pub struct NatsRealtimeBroker {
    client: async_nats::Client,
}

impl NatsRealtimeBroker {
    pub async fn connect(url: &str) -> TrackdockResult<Self> {
        let client = async_nats::connect(url)
            .await
            .map_err(|_| TrackdockError::Storage("connect NATS failed".into()))?;
        info!("connected L3 NATS realtime broker");
        Ok(Self { client })
    }

    fn subject(project_id: Uuid) -> String {
        format!("trackdock.live.{project_id}")
    }
}

#[async_trait]
impl RealtimeBroker for NatsRealtimeBroker {
    fn backend(&self) -> &'static str {
        "nats"
    }
    async fn publish(&self, project_id: Uuid, event: LiveEventDto) -> TrackdockResult<()> {
        let payload = serde_json::to_vec(&event)
            .map_err(|e| TrackdockError::Internal(format!("serialize live event: {e}")))?;
        self.client
            .publish(Self::subject(project_id), payload.into())
            .await
            .map_err(|e| TrackdockError::Storage(format!("NATS publish failed: {e}")))?;
        Ok(())
    }

    async fn subscribe(
        &self,
        project_id: Uuid,
    ) -> TrackdockResult<BoxStream<'static, LiveEventDto>> {
        let sub = self
            .client
            .subscribe(Self::subject(project_id))
            .await
            .map_err(|e| TrackdockError::Storage(format!("NATS subscribe failed: {e}")))?;
        let stream = sub.filter_map(|msg| serde_json::from_slice::<LiveEventDto>(&msg.payload).ok());
        Ok(Box::pin(stream) as Pin<Box<dyn futures_core::Stream<Item = LiveEventDto> + Send>>)
    }
}

/// Constructs the configured realtime broker, spawning a local->NATS forwarder when L3 NATS is active.
pub async fn build_realtime_broker(
    backend: &QueueBackend,
    dispatcher: &ShardedIngestDispatcher,
) -> Arc<dyn RealtimeBroker> {
    match backend {
        QueueBackend::InProcessWal => Arc::new(LocalRealtimeBroker::new(dispatcher.clone())),
        QueueBackend::Nats { url } => match NatsRealtimeBroker::connect(url).await {
            Ok(broker) => {
                let b_clone = broker.clone();
                let mut rx = dispatcher.subscribe_live();
                tokio::spawn(async move {
                    loop {
                        match rx.recv().await {
                            Ok(ev) => {
                                let _ = b_clone.publish(ev.project_id, ev).await;
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                                warn!(skipped, "NATS live forwarder lagged behind broadcast bus; continuing");
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                        }
                    }
                });
                Arc::new(broker)
            }
            Err(err) => {
                warn!(%err, "failed to connect NATS; falling back to local broadcast broker");
                Arc::new(LocalRealtimeBroker::new(dispatcher.clone()))
            }
        },
    }
}
