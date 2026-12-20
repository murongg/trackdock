//! Per-shard append-only disk WAL (Write-Ahead Log) with reference-counted segment rotation.
//!
//! Safety invariant:
//! - Every `WorkerItem` is serialized as an NDJSON line and flushed to `shard-{id}-{gen:08}.wal`
//!   *before* entering the in-memory channel, incrementing `pending_by_gen[gen]`.
//! - Before flushing a batch to the database, the shard rotates `current_gen` so concurrent
//!   writers land in a fresh segment file.
//! - After the database commit succeeds, `pending_by_gen[g]` is decremented for each committed
//!   item's generation `g`. A sealed segment file (`g < current_gen`) is deleted **only** once
//!   `pending_by_gen[g] == 0`, eliminating any race with items still buffered in the mpsc channel.
//! - On restart after a crash (`kill -9` / OOM / power cut), any surviving `*.wal` files are
//!   replayed idempotently (`event_id` deduplication) and torn trailing lines are safely ignored.

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tracing::{info, warn};
use trackdock_core::{TrackdockError, TrackdockResult};

use crate::WorkerItem;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WalEntry {
    pub shard_key: String,
    pub item: WorkerItem,
}

struct ShardWalInner {
    dir: PathBuf,
    shard_id: usize,
    current_gen: u64,
    writer: Option<BufWriter<File>>,
    /// Number of items written to each generation that have not yet been committed to EventStore.
    pending_by_gen: HashMap<u64, usize>,
    /// Sealed generations whose flush failed after retries; retained on disk for crash recovery.
    retained_failed_gens: std::collections::HashSet<u64>,
}

impl ShardWalInner {
    fn segment_path(&self, gen: u64) -> PathBuf {
        self.dir
            .join(format!("shard-{:02}-{:012}.wal", self.shard_id, gen))
    }

    fn ensure_writer(&mut self) -> TrackdockResult<&mut BufWriter<File>> {
        if self.writer.is_none() {
            let path = self.segment_path(self.current_gen);
            let file = OpenOptions::new()
                .create(true)
                .append(true)
                .open(&path)
                .map_err(|e| TrackdockError::Storage(format!("open WAL {}: {e}", path.display())))?;
            self.writer = Some(BufWriter::new(file));
        }
        Ok(self.writer.as_mut().expect("writer initialized"))
    }
}

pub struct ShardWal {
    inner: Mutex<ShardWalInner>,
}

impl ShardWal {
    pub fn open(dir: PathBuf, shard_id: usize, start_gen: u64) -> TrackdockResult<Self> {
        fs::create_dir_all(&dir)
            .map_err(|e| TrackdockError::Storage(format!("create WAL dir {}: {e}", dir.display())))?;
        Ok(Self {
            inner: Mutex::new(ShardWalInner {
                dir,
                shard_id,
                current_gen: start_gen,
                writer: None,
                pending_by_gen: HashMap::new(),
                retained_failed_gens: std::collections::HashSet::new(),
            }),
        })
    }

    /// Appends one entry to the active WAL segment, flushes the OS buffer, and returns the
    /// generation number that owns this entry.
    pub fn append(&self, shard_key: &str, item: &WorkerItem) -> TrackdockResult<u64> {
        let mut guard = self.inner.lock().expect("wal mutex poisoned");
        let line = serde_json::to_string(&WalEntry {
            shard_key: shard_key.to_string(),
            item: item.clone(),
        })
        .map_err(|e| TrackdockError::Internal(format!("serialize WAL entry: {e}")))?;

        let gen = guard.current_gen;
        let writer = guard.ensure_writer()?;
        writer
            .write_all(line.as_bytes())
            .and_then(|_| writer.write_all(b"\n"))
            .and_then(|_| writer.flush())
            .map_err(|e| TrackdockError::Storage(format!("write WAL segment: {e}")))?;
        *guard.pending_by_gen.entry(gen).or_insert(0) += 1;
        Ok(gen)
    }

    /// Rotates the active WAL segment so new concurrent writes land in `current_gen + 1` while
    /// the current batch is being flushed to the database.
    pub fn rotate(&self) {
        let mut guard = self.inner.lock().expect("wal mutex poisoned");
        if let Some(mut w) = guard.writer.take() {
            let _ = w.flush();
            guard.current_gen += 1;
        }
    }

    pub fn has_failed_segments(&self) -> bool {
        !self
            .inner
            .lock()
            .expect("wal mutex poisoned")
            .retained_failed_gens
            .is_empty()
    }

    /// Records generations whose DB flush failed after retries so their WAL segment files remain
    /// on disk for recovery while freeing `pending_by_gen` memory.
    pub fn mark_failed(&self, failed_gens: &[u64]) {
        if failed_gens.is_empty() {
            return;
        }
        let mut guard = self.inner.lock().expect("wal mutex poisoned");
        for &g in failed_gens {
            guard.retained_failed_gens.insert(g);
            if let Some(cnt) = guard.pending_by_gen.get_mut(&g) {
                *cnt = cnt.saturating_sub(1);
                if *cnt == 0 {
                    guard.pending_by_gen.remove(&g);
                }
            }
        }
    }

    /// Marks `committed_gens` as durably written to `EventStore` and deletes any sealed segment
    /// files whose pending reference count has reached zero.
    pub fn mark_committed(&self, committed_gens: &[u64]) {
        if committed_gens.is_empty() {
            return;
        }
        let mut guard = self.inner.lock().expect("wal mutex poisoned");
        for &g in committed_gens {
            if let Some(cnt) = guard.pending_by_gen.get_mut(&g) {
                *cnt = cnt.saturating_sub(1);
                if *cnt == 0 {
                    guard.pending_by_gen.remove(&g);
                }
            }
        }

        // Remove any sealed generation (< current_gen) that now has zero pending items
        // and is not retained due to a prior persistent flush failure.
        let current_gen = guard.current_gen;
        let active_gens: Vec<u64> = guard
            .pending_by_gen
            .keys()
            .chain(guard.retained_failed_gens.iter())
            .copied()
            .collect();
        let dir = guard.dir.clone();
        let prefix = format!("shard-{:02}-", guard.shard_id);
        drop(guard);

        if let Ok(entries) = fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
                    continue;
                };
                if let Some(rest) = name.strip_prefix(&prefix).and_then(|s| s.strip_suffix(".wal")) {
                    if let Ok(g) = rest.parse::<u64>() {
                        if g < current_gen && !active_gens.contains(&g) {
                            let _ = fs::remove_file(&path);
                        }
                    }
                }
            }
        }
    }
}

/// Scans `dir` for any surviving pre-crash `*.wal` files, returns all valid entries in
/// chronological segment order along with the file paths to delete after recovery completes
/// and the next safe generation number.
pub fn scan_wal_recovery(dir: &Path) -> TrackdockResult<(Vec<WalEntry>, Vec<PathBuf>, u64)> {
    if !dir.exists() {
        return Ok((Vec::new(), Vec::new(), 1));
    }

    let mut files: Vec<(u64, PathBuf)> = Vec::new();
    let mut max_gen: u64 = 0;

    for entry in fs::read_dir(dir)
        .map_err(|e| TrackdockError::Storage(format!("read WAL dir {}: {e}", dir.display())))?
    {
        let entry = match entry {
            Ok(e) => e,
            Err(_) => continue,
        };
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if !name.ends_with(".wal") {
            continue;
        }
        let gen = name
            .trim_end_matches(".wal")
            .rsplit('-')
            .next()
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0);
        if gen > max_gen {
            max_gen = gen;
        }
        files.push((gen, path));
    }

    // Replay lower generations first to preserve causal ordering across shards.
    files.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));

    let mut recovered = Vec::new();
    let mut paths = Vec::with_capacity(files.len());
    let mut skipped_lines = 0usize;

    for (_, path) in files {
        let file = match File::open(&path) {
            Ok(f) => f,
            Err(err) => {
                warn!(path = %path.display(), %err, "failed to open WAL file during recovery");
                continue;
            }
        };
        paths.push(path.clone());
        let reader = BufReader::new(file);
        for line in reader.lines() {
            let Ok(line) = line else {
                skipped_lines += 1;
                continue;
            };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            match serde_json::from_str::<WalEntry>(trimmed) {
                Ok(entry) => recovered.push(entry),
                Err(_) => {
                    // A torn trailing line after sudden power loss is expected and safely skipped.
                    skipped_lines += 1;
                }
            }
        }
    }

    if !recovered.is_empty() || skipped_lines > 0 {
        info!(
            dir = %dir.display(),
            recovered = recovered.len(),
            files = paths.len(),
            skipped_torn_lines = skipped_lines,
            "scanned local disk WAL for crash recovery"
        );
    }

    Ok((recovered, paths, max_gen + 1))
}

/// Removes already-replayed pre-crash WAL files after recovery items have been durably committed.
pub fn cleanup_recovered_files(paths: &[PathBuf]) {
    for path in paths {
        let _ = fs::remove_file(path);
    }
}
