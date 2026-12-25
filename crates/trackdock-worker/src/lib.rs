pub mod alerts;
pub mod session;
pub mod wal;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::sync::{broadcast, mpsc, watch, Mutex as AsyncMutex};
use tokio::task::JoinHandle;
use tracing::{error, info};
use trackdock_core::{
    AiCrawlerHit, EnrichedEvent, EventStore, LiveEventDto, MetadataStore, ProfileMutation,
    SessionDelta, TrackdockError, TrackdockResult,
};
use uuid::Uuid;
use xxhash_rust::xxh3::xxh3_64;

pub use crate::alerts::{
    build_safe_webhook_client, dispatch_alert_channels, evaluate_scheduled_alerts,
    validate_outbound_webhook_url, AlertEngine, TriggeredAlert,
};
use crate::session::ShardSessionTracker;
use crate::wal::{cleanup_recovered_files, scan_wal_recovery, ShardWal};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum WorkerItem {
    Event(EnrichedEvent),
    Mutation(ProfileMutation),
    CrawlerHit(AiCrawlerHit),
}

enum Command {
    Ingest(QueuedWorkerItem),
    Session(
        Uuid,
        String,
        i64,
        tokio::sync::oneshot::Sender<Option<String>>,
    ),
    ForgetAnonymous(Uuid, String),
    Erase(Uuid, Option<String>, tokio::sync::oneshot::Sender<bool>),
}

struct QueuedWorkerItem {
    item: WorkerItem,
    wal_gen: Option<u64>,
    session_reply: Option<tokio::sync::oneshot::Sender<String>>,
}

/// Sharded FIFO ingestion dispatcher with optional per-shard disk WAL and graceful drain.
/// Routes every event/mutation for a given `(project_id, identity)` to the same Tokio worker task
/// so `identify`, `alias`, `increment`, `track`, and 30-minute session transitions stay strictly ordered.
#[derive(Clone)]
pub struct ShardedIngestDispatcher {
    ingest_gate: Arc<tokio::sync::RwLock<()>>,
    shards: Vec<mpsc::Sender<Command>>,
    wals: Vec<Option<Arc<ShardWal>>>,
    live_tx: broadcast::Sender<LiveEventDto>,
    alert_engine: AlertEngine,
    shutdown_tx: watch::Sender<bool>,
    handles: Arc<AsyncMutex<Vec<JoinHandle<()>>>>,
}

/// Hold from client resolution through the last write so a deletion cannot split a request.
pub struct IngestPermit<'a> {
    dispatcher: &'a ShardedIngestDispatcher,
    _guard: tokio::sync::RwLockReadGuard<'a, ()>,
}

impl IngestPermit<'_> {
    pub async fn submit(&self, shard_key: &str, item: WorkerItem) -> TrackdockResult<()> {
        self.enqueue(shard_key, item, None).await
    }

    // Cap HTTP wait for worker session replies so a slow DB batch flush cannot stall `/track`
    // indefinitely; the event itself is already durably enqueued in the shard channel + WAL.
    const SESSION_REPLY_TIMEOUT: Duration = Duration::from_millis(250);

    // Mutation responses must not create or extend sessions, or reset the client's active ID.
    pub async fn current_session(
        &self,
        project: Uuid,
        device: &str,
        now: i64,
    ) -> TrackdockResult<Option<String>> {
        let key = format!("{project}:{device}");
        let idx = xxh3_64(key.as_bytes()) as usize % self.dispatcher.shards.len();
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.dispatcher.shards[idx]
            .send(Command::Session(project, device.into(), now, tx))
            .await
            .map_err(|_| TrackdockError::Internal("ingest shard channel closed".into()))?;
        match tokio::time::timeout(Self::SESSION_REPLY_TIMEOUT, rx).await {
            Ok(Ok(session)) => Ok(session),
            Ok(Err(_)) => Err(TrackdockError::Internal("session worker closed".into())),
            Err(_) => Ok(None),
        }
    }

    // Only callers needing the assigned session wait for the worker. Never predict it before FIFO processing.
    pub async fn submit_with_session(
        &self,
        shard_key: &str,
        event: EnrichedEvent,
    ) -> TrackdockResult<String> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.enqueue(shard_key, WorkerItem::Event(event), Some(tx))
            .await?;
        match tokio::time::timeout(Self::SESSION_REPLY_TIMEOUT, rx).await {
            Ok(Ok(session)) => Ok(session),
            Ok(Err(_)) => Err(TrackdockError::Internal("session worker closed".into())),
            Err(_) => Ok(String::new()),
        }
    }

    async fn enqueue(
        &self,
        shard_key: &str,
        item: WorkerItem,
        session_reply: Option<tokio::sync::oneshot::Sender<String>>,
    ) -> TrackdockResult<()> {
        let idx = (xxh3_64(shard_key.as_bytes()) as usize) % self.dispatcher.shards.len();
        let slot = self.dispatcher.shards[idx]
            .reserve()
            .await
            .map_err(|_| TrackdockError::Internal("ingest shard channel closed".into()))?;
        let wal_gen = match &self.dispatcher.wals[idx] {
            Some(wal) => Some(wal.append(shard_key, &item)?),
            None => None,
        };
        // No await after appending: cancellation must not strand an unqueued WAL entry.
        slot.send(Command::Ingest(QueuedWorkerItem {
            item,
            wal_gen,
            session_reply,
        }));
        Ok(())
    }
}

impl ShardedIngestDispatcher {
    pub fn spawn(
        store: Arc<dyn EventStore>,
        shard_count: usize,
        channel_capacity: usize,
        batch_size: usize,
        flush_interval: Duration,
    ) -> Self {
        Self::spawn_with_meta(
            store,
            None,
            shard_count,
            channel_capacity,
            batch_size,
            flush_interval,
        )
    }

    pub fn spawn_with_meta(
        store: Arc<dyn EventStore>,
        meta: Option<Arc<dyn MetadataStore>>,
        shard_count: usize,
        channel_capacity: usize,
        batch_size: usize,
        flush_interval: Duration,
    ) -> Self {
        Self::spawn_internal(
            store,
            meta,
            shard_count,
            channel_capacity,
            batch_size,
            flush_interval,
            None,
            1,
        )
        .expect("in-memory dispatcher initialization never fails")
    }

    /// Spawns sharded workers backed by a per-shard local disk WAL directory (`wal_dir`).
    /// Automatically scans and replays any surviving pre-crash WAL files on startup.
    pub async fn spawn_with_wal(
        store: Arc<dyn EventStore>,
        meta: Option<Arc<dyn MetadataStore>>,
        wal_dir: PathBuf,
        shard_count: usize,
        channel_capacity: usize,
        batch_size: usize,
        flush_interval: Duration,
    ) -> TrackdockResult<Self> {
        let (recovered, old_files, next_gen) = scan_wal_recovery(&wal_dir)?;
        let dispatcher = Self::spawn_internal(
            store,
            meta,
            shard_count,
            channel_capacity,
            batch_size,
            flush_interval,
            Some(wal_dir),
            next_gen,
        )?;

        if !recovered.is_empty() {
            let count = recovered.len();
            for entry in recovered {
                dispatcher.submit(&entry.shard_key, entry.item).await?;
            }
            // Pre-crash entries are now durably persisted in the fresh WAL generation; safe to clean up old segments.
            cleanup_recovered_files(&old_files);
            info!(recovered = count, "replayed pre-crash WAL entries into sharded workers");
        } else if !old_files.is_empty() {
            cleanup_recovered_files(&old_files);
        }

        Ok(dispatcher)
    }

    #[allow(clippy::too_many_arguments)]
    fn spawn_internal(
        store: Arc<dyn EventStore>,
        meta: Option<Arc<dyn MetadataStore>>,
        shard_count: usize,
        channel_capacity: usize,
        batch_size: usize,
        flush_interval: Duration,
        wal_dir: Option<PathBuf>,
        start_gen: u64,
    ) -> TrackdockResult<Self> {
        let shard_count = shard_count.max(1);
        let (live_tx, _) = broadcast::channel(4096);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let alert_engine = AlertEngine::new();
        let mut shards = Vec::with_capacity(shard_count);
        let mut wals = Vec::with_capacity(shard_count);
        let mut handles = Vec::with_capacity(shard_count);

        for shard_id in 0..shard_count {
            let (tx, rx) = mpsc::channel(channel_capacity);
            let wal = match &wal_dir {
                Some(dir) => Some(Arc::new(ShardWal::open(dir.clone(), shard_id, start_gen)?)),
                None => None,
            };
            shards.push(tx);
            wals.push(wal.clone());
            let store_clone = Arc::clone(&store);
            let meta_clone = meta.clone();
            let live_clone = live_tx.clone();
            let alerts_clone = alert_engine.clone();
            let shutdown_clone = shutdown_rx.clone();
            handles.push(tokio::spawn(run_shard_loop(
                shard_id,
                rx,
                store_clone,
                meta_clone,
                wal,
                live_clone,
                alerts_clone,
                batch_size,
                flush_interval,
                shutdown_clone,
            )));
        }

        info!(
            shard_count,
            batch_size,
            wal_enabled = wal_dir.is_some(),
            "started sharded ingest workers"
        );
        Ok(Self {
            ingest_gate: Default::default(),
            shards,
            wals,
            live_tx,
            alert_engine,
            shutdown_tx,
            handles: Arc::new(AsyncMutex::new(handles)),
        })
    }

    pub fn alert_engine(&self) -> &AlertEngine {
        &self.alert_engine
    }

    pub async fn begin_ingest(&self) -> IngestPermit<'_> {
        IngestPermit {
            dispatcher: self,
            _guard: self.ingest_gate.read().await,
        }
    }

    pub async fn submit(&self, shard_key: &str, item: WorkerItem) -> TrackdockResult<()> {
        self.begin_ingest().await.submit(shard_key, item).await
    }

    // Keep new submissions behind the FIFO flush until the storage delete commits.
    pub async fn prepare_erasure(
        &self,
        projects: &[Uuid],
        profile: Option<&str>,
    ) -> TrackdockResult<tokio::sync::RwLockWriteGuard<'_, ()>> {
        let guard = self.ingest_gate.write().await;
        for &project in projects {
            for shard in &self.shards {
                let (tx, rx) = tokio::sync::oneshot::channel();
                let cmd = Command::Erase(project, profile.map(str::to_owned), tx);
                if shard.send(cmd).await.is_err() || !rx.await.unwrap_or(false) {
                    return Err(TrackdockError::Storage(
                        "cannot erase while ingest writes are pending recovery".into(),
                    ));
                }
            }
        }
        Ok(guard)
    }

    pub async fn prepare_profile_erasure<'a>(
        &'a self,
        store: &dyn EventStore,
        project: Uuid,
        profile: &str,
    ) -> TrackdockResult<tokio::sync::RwLockWriteGuard<'a, ()>> {
        let guard = self.prepare_erasure(&[project], Some(profile)).await?;
        // Aliases may have been written in the batch just drained. Read them before deletion.
        let mut after = String::new();
        loop {
            let page = store.alias_page(project, &after, Some(profile)).await?;
            let done = page.len() < 200;
            for alias in page {
                let ProfileMutation::Alias { device_id, .. } = alias else {
                    return Err(TrackdockError::Internal("invalid identity mapping".into()));
                };
                after.clone_from(&device_id);
                let key = format!("{project}:{device_id}");
                let idx = xxh3_64(key.as_bytes()) as usize % self.shards.len();
                self.shards[idx]
                    .send(Command::ForgetAnonymous(project, device_id))
                    .await
                    .map_err(|_| TrackdockError::Internal("ingest shard channel closed".into()))?;
            }
            if done {
                break;
            }
        }
        Ok(guard)
    }

    pub fn subscribe_live(&self) -> broadcast::Receiver<LiveEventDto> {
        self.live_tx.subscribe()
    }

    /// Signals every shard worker to drain all queued items and flush them durably to `EventStore`,
    /// waiting for all shard tasks to finish so normal restarts lose zero events.
    pub async fn shutdown_and_drain(&self) {
        let _ = self.shutdown_tx.send(true);
        let handles: Vec<JoinHandle<()>> = {
            let mut guard = self.handles.lock().await;
            std::mem::take(&mut *guard)
        };
        for handle in handles {
            let _ = handle.await;
        }
        info!("all sharded ingest workers drained and stopped cleanly");
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_shard_loop(
    shard_id: usize,
    mut rx: mpsc::Receiver<Command>,
    store: Arc<dyn EventStore>,
    meta: Option<Arc<dyn MetadataStore>>,
    wal: Option<Arc<ShardWal>>,
    live_tx: broadcast::Sender<LiveEventDto>,
    alert_engine: AlertEngine,
    batch_size: usize,
    flush_interval: Duration,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let mut events = Vec::with_capacity(batch_size);
    let mut mutations = Vec::new();
    let mut crawler_hits = Vec::new();
    let mut batch_wal_gens = Vec::with_capacity(batch_size);
    // Deduplicate multiple updates to the same session within one flush window.
    let mut sessions_buf: HashMap<(Uuid, String), SessionDelta> = HashMap::new();
    let mut session_tracker = ShardSessionTracker::new();

    let mut ticker = tokio::time::interval(flush_interval);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let http_client = build_safe_webhook_client();

    let handle_item = |queued: QueuedWorkerItem,
                       events: &mut Vec<EnrichedEvent>,
                       mutations: &mut Vec<ProfileMutation>,
                       crawler_hits: &mut Vec<AiCrawlerHit>,
                       sessions_buf: &mut HashMap<(Uuid, String), SessionDelta>,
                       batch_wal_gens: &mut Vec<u64>,
                       session_tracker: &mut ShardSessionTracker| {
        if let Some(g) = queued.wal_gen {
            batch_wal_gens.push(g);
        }
        match queued.item {
            WorkerItem::Event(mut ev) => {
                if let Some(delta) = session_tracker.process(&mut ev) {
                    sessions_buf.insert((delta.project_id, delta.session_id.clone()), delta);
                }
                if let Some(reply) = queued.session_reply {
                    let _ = reply.send(ev.session_id.clone());
                }
                let triggered = alert_engine.evaluate_event(&ev);
                if !triggered.is_empty() {
                    if let Some(meta_store) = meta.clone() {
                        let http = http_client.clone();
                        tokio::spawn(async move {
                            for item in triggered {
                                let (status, msg) = dispatch_alert_channels(&http, &item).await;
                                if let Err(err) = meta_store
                                    .record_alert_delivery(
                                        item.alert_id,
                                        item.project_id,
                                        &item.event_name,
                                        &status,
                                        &msg,
                                    )
                                    .await
                                {
                                    error!(%err, alert_id = %item.alert_id, "failed to record alert delivery");
                                }
                            }
                        });
                    }
                }
                let _ = live_tx.send(LiveEventDto::from(&ev));
                events.push(ev);
            }
            WorkerItem::Mutation(m) => mutations.push(m),
            WorkerItem::CrawlerHit(h) => crawler_hits.push(h),
        }
    };

    loop {
        tokio::select! {
            biased;
            _ = shutdown_rx.changed() => {
                if *shutdown_rx.borrow() {
                    while let Ok(cmd) = rx.try_recv() {
                        let Command::Ingest(queued) = cmd else { continue };
                        handle_item(
                            queued,
                            &mut events,
                            &mut mutations,
                            &mut crawler_hits,
                            &mut sessions_buf,
                            &mut batch_wal_gens,
                            &mut session_tracker,
                        );
                    }
                    flush_batch(
                        shard_id,
                        &store,
                        wal.as_deref(),
                        &mut events,
                        &mut sessions_buf,
                        &mut mutations,
                        &mut crawler_hits,
                        &mut batch_wal_gens,
                    )
                    .await;
                    break;
                }
            }
            maybe_item = rx.recv() => {
                match maybe_item {
                    Some(Command::Session(project, device, now, reply)) => {
                        let _ = reply.send(session_tracker.current(project, device, now));
                    }
                    Some(Command::ForgetAnonymous(project, device)) => {
                        session_tracker.forget_anonymous(project, device);
                    }
                    Some(Command::Erase(project, profile, done)) => {
                        flush_batch(shard_id, &store, wal.as_deref(), &mut events, &mut sessions_buf,
                            &mut mutations, &mut crawler_hits, &mut batch_wal_gens).await;
                        session_tracker.forget(project, profile.as_deref());
                        let _ = done.send(!wal.as_ref().is_some_and(|w| w.has_failed_segments()));
                    }
                    Some(Command::Ingest(queued)) => {
                        handle_item(
                            queued,
                            &mut events,
                            &mut mutations,
                            &mut crawler_hits,
                            &mut sessions_buf,
                            &mut batch_wal_gens,
                            &mut session_tracker,
                        );
                        if events.len() >= batch_size || mutations.len() >= batch_size || crawler_hits.len() >= batch_size {
                            flush_batch(
                                shard_id,
                                &store,
                                wal.as_deref(),
                                &mut events,
                                &mut sessions_buf,
                                &mut mutations,
                                &mut crawler_hits,
                                &mut batch_wal_gens,
                            )
                            .await;
                        }
                    }
                    None => {
                        flush_batch(
                            shard_id,
                            &store,
                            wal.as_deref(),
                            &mut events,
                            &mut sessions_buf,
                            &mut mutations,
                            &mut crawler_hits,
                            &mut batch_wal_gens,
                        )
                        .await;
                        break;
                    }
                }
            }
            _ = ticker.tick() => {
                if !events.is_empty() || !mutations.is_empty() || !sessions_buf.is_empty() || !crawler_hits.is_empty() {
                    flush_batch(
                        shard_id,
                        &store,
                        wal.as_deref(),
                        &mut events,
                        &mut sessions_buf,
                        &mut mutations,
                        &mut crawler_hits,
                        &mut batch_wal_gens,
                    )
                    .await;
                }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn flush_batch(
    shard_id: usize,
    store: &Arc<dyn EventStore>,
    wal: Option<&ShardWal>,
    events: &mut Vec<EnrichedEvent>,
    sessions_buf: &mut HashMap<(Uuid, String), SessionDelta>,
    mutations: &mut Vec<ProfileMutation>,
    crawler_hits: &mut Vec<AiCrawlerHit>,
    batch_wal_gens: &mut Vec<u64>,
) {
    if events.is_empty()
        && sessions_buf.is_empty()
        && mutations.is_empty()
        && crawler_hits.is_empty()
    {
        return;
    }

    // Rotate active WAL segment *before* flushing so new concurrent writes land in `gen + 1`.
    if let Some(w) = wal {
        w.rotate();
    }

    // Retain failed generations. Increment operation IDs survive both retries and replay.
    let mut all_ok = true;

    if !sessions_buf.is_empty() {
        let batch: Vec<SessionDelta> = sessions_buf.drain().map(|(_, v)| v).collect();
        if let Err(err) = retry_flush(|| store.upsert_sessions(&batch)).await {
            error!(shard_id, %err, count = batch.len(), "failed to flush session deltas after retries");
            all_ok = false;
        }
    }
    if !events.is_empty() {
        if let Err(err) = retry_flush(|| store.insert_events(events, true)).await {
            error!(shard_id, %err, count = events.len(), "failed to flush events batch after retries");
            all_ok = false;
        }
        events.clear();
    }
    if !crawler_hits.is_empty() {
        if let Err(err) = retry_flush(|| store.insert_crawler_hits(crawler_hits)).await {
            error!(shard_id, %err, count = crawler_hits.len(), "failed to flush crawler hits after retries");
            all_ok = false;
        }
        crawler_hits.clear();
    }
    if !mutations.is_empty() {
        if all_ok {
            if let Err(err) = retry_flush(|| store.apply_profile_mutations(mutations)).await {
                error!(shard_id, %err, count = mutations.len(), "failed to flush profile mutations after retries");
                all_ok = false;
            }
        }
        mutations.clear();
    }

    // Release WAL segments once the database commit succeeded; on persistent errors after retries,
    // mark generations as failed so WAL files remain on disk for recovery without leaking refcounts.
    if let Some(w) = wal {
        if all_ok {
            w.mark_committed(batch_wal_gens);
        } else {
            w.mark_failed(batch_wal_gens);
        }
    }
    batch_wal_gens.clear();
}

async fn retry_flush<F, Fut>(mut op: F) -> TrackdockResult<()>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = TrackdockResult<()>>,
{
    const BACKOFFS_MS: [u64; 3] = [50, 150, 400];
    let mut last_err = None;
    for (attempt, delay_ms) in BACKOFFS_MS.iter().enumerate() {
        match op().await {
            Ok(()) => return Ok(()),
            Err(err) => {
                last_err = Some(err);
                if attempt + 1 < BACKOFFS_MS.len() {
                    tokio::time::sleep(Duration::from_millis(*delay_ms)).await;
                }
            }
        }
    }
    Err(last_err.unwrap_or_else(|| TrackdockError::Internal("flush failed".into())))
}

#[cfg(test)]
mod tests {
    use super::*;
    use async_trait::async_trait;
    use serde_json::json;
    use std::fs::{self, OpenOptions};
    use std::io::Write;
    use std::sync::Mutex;
    use trackdock_core::*;

    #[derive(Default)]
    struct MockEventStore {
        events: Mutex<Vec<EnrichedEvent>>,
    }

    #[async_trait]
    impl EventStore for MockEventStore {
        async fn has_events(&self) -> TrackdockResult<bool> {
            Ok(false)
        }

        async fn has_project_events(&self, _project_id: Uuid) -> TrackdockResult<bool> {
            Ok(false)
        }

        async fn insert_events(
            &self,
            batch: &[EnrichedEvent],
            _idempotent: bool,
        ) -> TrackdockResult<()> {
            self.events.lock().unwrap().extend_from_slice(batch);
            Ok(())
        }
        async fn upsert_sessions(&self, _batch: &[SessionDelta]) -> TrackdockResult<()> { Ok(()) }
        async fn apply_profile_mutations(&self, _batch: &[ProfileMutation]) -> TrackdockResult<()> { Ok(()) }
        async fn insert_crawler_hits(&self, _batch: &[AiCrawlerHit]) -> TrackdockResult<()> { Ok(()) }
        async fn insert_replay_segment(&self, _seg: &ReplaySegment) -> TrackdockResult<()> { Ok(()) }
        async fn query_metrics(&self, _q: &MetricsQuery) -> TrackdockResult<MetricsResult> { Ok(Default::default()) }
        async fn query_live_stats(&self, _p: Uuid, _n: i64) -> TrackdockResult<LiveStatsResult> { Ok(Default::default()) }
        async fn query_trends(&self, _q: &TrendQuery) -> TrackdockResult<TrendResult> { Ok(TrendResult { series: vec![] }) }
        async fn query_funnel(&self, _q: &FunnelQuery) -> TrackdockResult<FunnelResult> { Ok(FunnelResult { steps: vec![] }) }
        async fn query_retention(&self, _q: &RetentionQuery) -> TrackdockResult<RetentionResult> { Ok(RetentionResult { cohorts: vec![] }) }
        async fn query_breakdown(&self, _q: &BreakdownQuery) -> TrackdockResult<BreakdownResult> { Ok(BreakdownResult { rows: vec![] }) }
        async fn query_session_breakdown(&self, _q: &SessionBreakdownQuery) -> TrackdockResult<BreakdownResult> { Ok(BreakdownResult { rows: vec![] }) }
        async fn query_sessions(&self, _q: &trackdock_core::SessionListQuery) -> TrackdockResult<trackdock_core::SessionListPage> { Ok(Default::default()) }
        async fn query_events(&self, _q: &EventListQuery) -> TrackdockResult<EventPage> { Ok(EventPage { events: vec![], next_cursor: None }) }
        async fn query_profiles(&self, _q: &ProfileListQuery) -> TrackdockResult<ProfileListPage> { Ok(Default::default()) }
        async fn query_profile_timeline(&self, _q: &ProfileTimelineQuery) -> TrackdockResult<TimelinePage> { Ok(TimelinePage { events: vec![], counters: vec![], next_cursor: None }) }
        async fn query_crawler_summary(&self, _p: Uuid, _r: &DateRange) -> TrackdockResult<CrawlerSummaryResult> { Ok(Default::default()) }
        async fn query_crawler_hits(&self, _p: Uuid, _r: &DateRange, _c: Option<(i64, Uuid)>, _l: u32) -> TrackdockResult<(Vec<AiCrawlerHit>, Option<(i64, Uuid)>)> { Ok((vec![], None)) }
        async fn list_replay_sessions(&self, _p: Uuid, _r: &DateRange, _l: u32) -> TrackdockResult<Vec<ReplaySessionSummary>> { Ok(vec![]) }
        async fn query_replay_segments(&self, _p: Uuid, _s: &str) -> TrackdockResult<Vec<ReplaySegment>> { Ok(vec![]) }
        async fn query_ai_observability(&self, _p: Uuid, _r: &DateRange) -> TrackdockResult<AiObservabilityResult> { Ok(Default::default()) }
        async fn delete_profile_data(&self, _p: Uuid, _u: &str) -> TrackdockResult<u64> { Ok(0) }
        async fn run_maintenance(&self, _d: u32) -> TrackdockResult<MaintenanceStats> { Ok(Default::default()) }
        fn engine_name(&self) -> &'static str { "mock" }
    }

    fn sample_event(project_id: Uuid, name: &str) -> EnrichedEvent {
        EnrichedEvent {
            event_id: Uuid::now_v7(),
            project_id,
            name: name.to_string(),
            source: EventSource::Web,
            profile_id: "synth_wal_user".to_string(),
            device_id: "synth_wal_dev".to_string(),
            session_id: String::new(),
            created_at_ms: 1_766_200_000_000,
            path: "/".to_string(),
            origin: "https://example.test".to_string(),
            referrer: String::new(),
            channel: "direct".to_string(),
            ai_engine: String::new(),
            utm_source: String::new(),
            utm_medium: String::new(),
            utm_campaign: String::new(),
            country: String::new(),
            region: String::new(),
            city: String::new(),
            asn: String::new(),
            network_provider: String::new(),
            device: String::new(),
            browser: String::new(),
            os: String::new(),
            revenue: None,
            currency: None,
            properties: json!({}),
        }
    }

    #[tokio::test]
    async fn graceful_shutdown_drains_buffered_events_and_cleans_wal() {
        let wal_dir = std::env::temp_dir().join(format!("td_wal_drain_{}", Uuid::new_v4()));
        let store = Arc::new(MockEventStore::default());
        let pid = Uuid::now_v7();

        // 60-second flush interval guarantees the periodic timer does NOT fire before shutdown.
        let dispatcher = ShardedIngestDispatcher::spawn_with_wal(
            store.clone(),
            None,
            wal_dir.clone(),
            2,
            1024,
            500,
            Duration::from_secs(60),
        )
        .await
        .unwrap();

        for i in 0..25 {
            dispatcher
                .submit(&format!("k:{i}"), WorkerItem::Event(sample_event(pid, &format!("ev_{i}"))))
                .await
                .unwrap();
        }

        let request = dispatcher.begin_ingest().await;
        assert!(tokio::time::timeout(
            Duration::from_millis(20),
            dispatcher.prepare_erasure(&[pid], None)
        )
        .await
        .is_err());
        drop(request);
        drop(dispatcher.prepare_erasure(&[pid], None).await.unwrap());
        assert_eq!(store.events.lock().unwrap().len(), 25);
        dispatcher.shutdown_and_drain().await;

        assert_eq!(store.events.lock().unwrap().len(), 25);
        let remaining_wals: Vec<_> = fs::read_dir(&wal_dir)
            .unwrap()
            .flatten()
            .filter(|e| e.path().extension().and_then(|s| s.to_str()) == Some("wal"))
            .collect();
        assert!(remaining_wals.is_empty(), "expected all committed WAL files removed, got {remaining_wals:?}");
        let _ = fs::remove_dir_all(&wal_dir);
    }

    #[tokio::test]
    async fn wal_recovers_unflushed_events_after_simulated_crash_and_ignores_torn_tail() {
        let wal_dir = std::env::temp_dir().join(format!("td_wal_crash_{}", Uuid::new_v4()));
        let pid = Uuid::now_v7();

        // Simulate a process that wrote 5 WAL entries and was killed before flushing to DB,
        // leaving a torn/truncated JSON line at the end of the WAL segment.
        let pre_crash_wal = ShardWal::open(wal_dir.clone(), 0, 1).unwrap();
        for i in 0..5 {
            pre_crash_wal
                .append("user:crash", &WorkerItem::Event(sample_event(pid, &format!("crash_ev_{i}"))))
                .unwrap();
        }
        drop(pre_crash_wal);

        let wal_file = wal_dir.join("shard-00-000000000001.wal");
        let mut f = OpenOptions::new().append(true).open(&wal_file).unwrap();
        f.write_all(b"{\"shard_key\":\"torn\",\"item\":{\"Event\":{\"broken_json").unwrap();
        f.flush().unwrap();

        // Boot a fresh dispatcher against the same WAL directory -> must replay all 5 valid events.
        let store = Arc::new(MockEventStore::default());
        let dispatcher = ShardedIngestDispatcher::spawn_with_wal(
            store.clone(),
            None,
            wal_dir.clone(),
            2,
            1024,
            500,
            Duration::from_secs(60),
        )
        .await
        .unwrap();

        dispatcher.shutdown_and_drain().await;

        assert_eq!(store.events.lock().unwrap().len(), 5);
        assert!(!wal_file.exists(), "old pre-crash WAL file should be removed after recovery");
        let _ = fs::remove_dir_all(&wal_dir);
    }
}
