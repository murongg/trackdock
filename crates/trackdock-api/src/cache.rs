use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use chrono::Utc;
use moka::future::Cache;
use moka::Expiry;
use redis::AsyncCommands;
use serde::de::DeserializeOwned;
use serde::Serialize;
use tokio::sync::{watch, Mutex};
use tracing::{info, warn};
use trackdock_core::{CacheBackend, CacheStore, DateRange, TrackdockError, TrackdockResult};
use uuid::Uuid;

#[derive(Clone)]
struct CachedEntry {
    bytes: Vec<u8>,
    ttl: Duration,
}

/// Honors each entry's explicit TTL so immutable historical ranges can stay warm
/// for 15 minutes while live windows expire in 15 seconds.
struct PerEntryExpiry;

impl Expiry<String, CachedEntry> for PerEntryExpiry {
    fn expire_after_create(
        &self,
        _key: &String,
        value: &CachedEntry,
        _created_at: Instant,
    ) -> Option<Duration> {
        Some(value.ttl)
    }

    fn expire_after_update(
        &self,
        _key: &String,
        value: &CachedEntry,
        _updated_at: Instant,
        _duration_until_expiry: Option<Duration>,
    ) -> Option<Duration> {
        Some(value.ttl)
    }
}

/// Default L0–L2 in-process TinyLFU cache using `moka` (zero external dependencies).
#[derive(Clone)]
pub struct MokaCache {
    inner: Cache<String, CachedEntry>,
    default_ttl: Duration,
}

impl MokaCache {
    pub fn new(max_capacity: u64, ttl: Duration) -> Self {
        let inner = Cache::builder()
            .max_capacity(max_capacity)
            .expire_after(PerEntryExpiry)
            .support_invalidation_closures()
            .build();
        Self {
            inner,
            default_ttl: ttl,
        }
    }
}

#[async_trait]
impl CacheStore for MokaCache {
    async fn get_bytes(&self, key: &str) -> TrackdockResult<Option<Vec<u8>>> {
        Ok(self.inner.get(key).await.map(|e| e.bytes))
    }

    async fn set_bytes(&self, key: &str, val: Vec<u8>, ttl: Duration) -> TrackdockResult<()> {
        let effective_ttl = if ttl.is_zero() { self.default_ttl } else { ttl };
        self.inner
            .insert(
                key.to_string(),
                CachedEntry {
                    bytes: val,
                    ttl: effective_ttl,
                },
            )
            .await;
        Ok(())
    }

    async fn invalidate_prefix(&self, prefix: &str) -> TrackdockResult<()> {
        let owned = prefix.to_string();
        let _ = self
            .inner
            .invalidate_entries_if(move |k, _| k.starts_with(&owned));
        Ok(())
    }
}

/// L4 distributed cache backed by Redis / Valkey for multi-instance API deployments.
#[derive(Clone)]
pub struct RedisCache {
    client: redis::Client,
}

impl RedisCache {
    pub fn connect(url: &str) -> TrackdockResult<Self> {
        let client = redis::Client::open(url)
            .map_err(|e| TrackdockError::Storage(format!("invalid redis URL: {e}")))?;
        info!("configured L4 Redis/Valkey cache backend");
        Ok(Self { client })
    }
}

#[async_trait]
impl CacheStore for RedisCache {
    fn backend(&self) -> &'static str {
        "redis"
    }
    async fn get_bytes(&self, key: &str) -> TrackdockResult<Option<Vec<u8>>> {
        let mut conn = match self.client.get_multiplexed_async_connection().await {
            Ok(c) => c,
            Err(err) => {
                warn!(%err, "redis cache get skipped (connection unavailable)");
                return Ok(None);
            }
        };
        let val: Option<Vec<u8>> = conn.get(key).await.unwrap_or(None);
        Ok(val)
    }

    async fn set_bytes(&self, key: &str, val: Vec<u8>, ttl: Duration) -> TrackdockResult<()> {
        let Ok(mut conn) = self.client.get_multiplexed_async_connection().await else {
            return Ok(());
        };
        let secs = ttl.as_secs().max(1);
        let _: Result<(), _> = conn.set_ex(key, val, secs).await;
        Ok(())
    }

    async fn invalidate_prefix(&self, prefix: &str) -> TrackdockResult<()> {
        let Ok(mut conn) = self.client.get_multiplexed_async_connection().await else {
            return Ok(());
        };
        let pattern = format!("{prefix}*");
        let mut cursor: u64 = 0;
        loop {
            let scan_res: Result<(u64, Vec<String>), _> = redis::cmd("SCAN")
                .arg(cursor)
                .arg("MATCH")
                .arg(&pattern)
                .arg("COUNT")
                .arg(200)
                .query_async(&mut conn)
                .await;
            let Ok((next_cursor, keys)) = scan_res else {
                break;
            };
            if !keys.is_empty() {
                let _: Result<(), _> = conn.del(keys).await;
            }
            if next_cursor == 0 {
                break;
            }
            cursor = next_cursor;
        }
        Ok(())
    }
}

pub fn build_cache(backend: &CacheBackend) -> Arc<dyn CacheStore> {
    match backend {
        CacheBackend::InProcessMoka => Arc::new(MokaCache::new(8192, Duration::from_secs(15))),
        CacheBackend::Redis { url } => match RedisCache::connect(url) {
            Ok(r) => Arc::new(r),
            Err(err) => {
                warn!(%err, "falling back to in-process Moka cache");
                Arc::new(MokaCache::new(8192, Duration::from_secs(15)))
            }
        },
    }
}

/// Builds a project-prefixed analytical cache key (`td:q:{project_id}:{namespace}:{hash}`)
/// so `invalidate_project_queries` can clear all analytical namespaces for a project in one scan.
pub fn cache_key(namespace: &str, project_id: Uuid, payload: &impl Serialize) -> String {
    let bytes = serde_json::to_vec(payload).unwrap_or_default();
    let hash = blake3::hash(&bytes).to_hex();
    format!("td:q:{project_id}:{namespace}:{}", &hash[..16])
}

/// Invalidates all cached analytical queries for a project (used after GDPR deletion or project delete).
pub async fn invalidate_project_queries(cache: &Arc<dyn CacheStore>, project_id: Uuid) {
    let _ = cache
        .invalidate_prefix(&format!("td:q:{project_id}:"))
        .await;
}

/// Tiered cache TTL based on how far in the past the requested `DateRange` ends:
/// - Live / active window (ends within the last hour): 15s
/// - Recent window (ends 1h..24h ago): 120s
/// - Historical window (ends >24h ago, effectively immutable): 900s (15 min)
pub fn query_cache_ttl(range: &DateRange, now_ms: i64) -> Duration {
    const HOUR_MS: i64 = 3_600_000;
    const DAY_MS: i64 = 86_400_000;
    let age_ms = now_ms.saturating_sub(range.end_ms);
    if age_ms >= DAY_MS {
        Duration::from_secs(900)
    } else if age_ms >= HOUR_MS {
        Duration::from_secs(120)
    } else {
        Duration::from_secs(15)
    }
}

/// In-process singleflight coalescer preventing cache stampedes when multiple viewers
/// load the same long-range report concurrently.
/// Uses `watch::Receiver<bool>` so followers never miss a wakeup even if the leader
/// completes between releasing the map lock and awaiting completion.
struct Singleflight {
    inflight: Mutex<HashMap<String, watch::Receiver<bool>>>,
}

impl Singleflight {
    fn new() -> Self {
        Self {
            inflight: Mutex::new(HashMap::new()),
        }
    }
}

fn global_singleflight() -> &'static Singleflight {
    static INSTANCE: OnceLock<Singleflight> = OnceLock::new();
    INSTANCE.get_or_init(Singleflight::new)
}

struct InflightGuard<'a> {
    sf: &'a Singleflight,
    key: String,
    tx: watch::Sender<bool>,
}

impl Drop for InflightGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut map) = self.sf.inflight.try_lock() {
            map.remove(&self.key);
        }
        let _ = self.tx.send_replace(true);
    }
}

/// Executes an analytical query behind tiered caching + singleflight request coalescing.
pub async fn cached_query<T, P, F, Fut>(
    cache: &Arc<dyn CacheStore>,
    namespace: &str,
    project_id: Uuid,
    payload: &P,
    range: &DateRange,
    compute: F,
) -> TrackdockResult<T>
where
    T: Serialize + DeserializeOwned,
    P: Serialize,
    F: FnOnce() -> Fut,
    Fut: Future<Output = TrackdockResult<T>>,
{
    let key = cache_key(namespace, project_id, payload);
    if let Ok(Some(bytes)) = cache.get_bytes(&key).await {
        if let Ok(cached) = serde_json::from_slice::<T>(&bytes) {
            return Ok(cached);
        }
    }

    let sf = global_singleflight();
    let leader_tx = {
        let mut map = sf.inflight.lock().await;
        if let Some(existing_rx) = map.get(&key).cloned() {
            drop(map);
            let mut rx = existing_rx;
            let _ = rx.wait_for(|done| *done).await;
            if let Ok(Some(bytes)) = cache.get_bytes(&key).await {
                if let Ok(cached) = serde_json::from_slice::<T>(&bytes) {
                    return Ok(cached);
                }
            }
            // Leader failed or entry evicted; compute directly without re-blocking.
            let res = compute().await?;
            if let Ok(bytes) = serde_json::to_vec(&res) {
                let ttl = query_cache_ttl(range, Utc::now().timestamp_millis());
                let _ = cache.set_bytes(&key, bytes, ttl).await;
            }
            return Ok(res);
        } else {
            let (tx, rx) = watch::channel(false);
            map.insert(key.clone(), rx);
            tx
        }
    };

    let guard = InflightGuard {
        sf,
        key: key.clone(),
        tx: leader_tx.clone(),
    };

    let res = compute().await;
    if let Ok(ref value) = res {
        if let Ok(bytes) = serde_json::to_vec(value) {
            let ttl = query_cache_ttl(range, Utc::now().timestamp_millis());
            let _ = cache.set_bytes(&key, bytes, ttl).await;
        }
    }

    {
        let mut map = sf.inflight.lock().await;
        map.remove(&key);
    }
    let _ = leader_tx.send_replace(true);
    std::mem::forget(guard);
    res
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    #[tokio::test]
    async fn moka_cache_honors_per_entry_ttl_and_prefix_invalidation() {
        let cache = MokaCache::new(64, Duration::from_secs(30));
        cache
            .set_bytes("td:q:p1:short", b"1".to_vec(), Duration::from_millis(60))
            .await
            .unwrap();
        cache
            .set_bytes("td:q:p1:long", b"2".to_vec(), Duration::from_secs(30))
            .await
            .unwrap();

        tokio::time::sleep(Duration::from_millis(120)).await;
        assert!(
            cache.get_bytes("td:q:p1:short").await.unwrap().is_none(),
            "short-TTL entry should expire independently"
        );
        assert_eq!(
            cache.get_bytes("td:q:p1:long").await.unwrap().as_deref(),
            Some(b"2".as_slice()),
            "long-TTL historical entry must remain warm"
        );

        cache.invalidate_prefix("td:q:p1:").await.unwrap();
        cache.inner.run_pending_tasks().await;
        assert!(cache.get_bytes("td:q:p1:long").await.unwrap().is_none());
    }

    #[test]
    fn query_cache_ttl_scales_by_historical_age() {
        let now = 1_750_000_000_000_i64;
        let live = DateRange {
            start_ms: now - 86_400_000,
            end_ms: now,
            timezone: "UTC".into(),
        };
        let recent = DateRange {
            start_ms: now - 86_400_000,
            end_ms: now - 2 * 3_600_000,
            timezone: "UTC".into(),
        };
        let historical = DateRange {
            start_ms: now - 90 * 86_400_000,
            end_ms: now - 2 * 86_400_000,
            timezone: "UTC".into(),
        };
        assert_eq!(query_cache_ttl(&live, now), Duration::from_secs(15));
        assert_eq!(query_cache_ttl(&recent, now), Duration::from_secs(120));
        assert_eq!(query_cache_ttl(&historical, now), Duration::from_secs(900));
    }

    #[tokio::test]
    async fn singleflight_coalesces_concurrent_identical_queries() {
        let cache: Arc<dyn CacheStore> = Arc::new(MokaCache::new(128, Duration::from_secs(30)));
        let project_id = Uuid::now_v7();
        let calls = Arc::new(AtomicUsize::new(0));
        let now = Utc::now().timestamp_millis();
        let range = DateRange {
            start_ms: now - 30 * 86_400_000,
            end_ms: now - 2 * 86_400_000,
            timezone: "UTC".into(),
        };

        let mut handles = Vec::new();
        for _ in 0..8 {
            let cache = cache.clone();
            let calls = calls.clone();
            let range = range.clone();
            handles.push(tokio::spawn(async move {
                cached_query(
                    &cache,
                    "sf_test",
                    project_id,
                    &"same_query",
                    &range,
                    move || async move {
                        calls.fetch_add(1, Ordering::SeqCst);
                        tokio::time::sleep(Duration::from_millis(40)).await;
                        Ok::<u64, TrackdockError>(42)
                    },
                )
                .await
            }));
        }

        for h in handles {
            assert_eq!(h.await.unwrap().unwrap(), 42);
        }
        assert_eq!(
            calls.load(Ordering::SeqCst),
            1,
            "8 concurrent identical queries must execute compute() only once"
        );
    }
}
