use std::collections::HashMap;

use jiff::{tz::TimeZone, Timestamp};

use crate::{DateRange, TimeBucket, TrackdockError, TrackdockResult, TrendPoint};

const HOUR: i64 = 3_600_000;
const DAY: i64 = 24 * HOUR;

fn parse_timezone(name: &str) -> TrackdockResult<TimeZone> {
    TimeZone::get(name)
        .ok()
        .filter(|zone| zone.iana_name().is_some())
        .ok_or_else(|| TrackdockError::InvalidInput("invalid IANA timezone".into()))
}

pub fn validate_timezone(name: &str) -> TrackdockResult<()> {
    parse_timezone(name).map(|_| ())
}

impl TimeBucket {
    pub fn duration_ms(self) -> i64 {
        match self {
            Self::Minute => 60_000,
            Self::Hour => HOUR,
            Self::Day => DAY,
            Self::Week => 7 * DAY,
            Self::Month => 30 * DAY,
        }
    }
}

/// Use local clock values for grouping and retention arithmetic. Only convert
/// bucket starts back to instants at the API boundary (a day can be 23 or 25h).
pub struct TimeBuckets {
    zone: TimeZone,
    step: i64,
    initial: i64,
    transitions: Vec<(i64, i64)>,
}

impl TimeBuckets {
    pub fn new(range: &DateRange, bucket: TimeBucket, end_ms: i64) -> TrackdockResult<Self> {
        let zone = parse_timezone(&range.timezone)?;
        let timestamp = |ms| {
            Timestamp::from_millisecond(ms).map_err(|_| {
                TrackdockError::InvalidInput("timestamp outside supported range".into())
            })
        };
        let start = timestamp(range.start_ms)?;
        let end = timestamp(end_ms)?;
        let step = bucket.duration_ms();
        // Keep repeated hours distinct on fall-back, including fractional-offset zones.
        let shift = |seconds: i32| (i64::from(seconds) * 1000) % step;
        let initial = shift(zone.to_offset(start).seconds());
        let transitions = zone
            .following(start)
            .take_while(|t| t.timestamp() <= end)
            .map(|t| (t.timestamp().as_millisecond(), shift(t.offset().seconds())))
            .collect();
        Ok(Self {
            zone,
            step,
            initial,
            transitions,
        })
    }

    pub fn local_ms(&self, ms: i64) -> i64 {
        ms + self
            .transitions
            .iter()
            .rev()
            .find(|(at, _)| ms >= *at)
            .map_or(self.initial, |(_, offset)| *offset)
    }

    pub fn utc_ms(&self, local: i64) -> TrackdockResult<i64> {
        if self.step < DAY || self.zone == TimeZone::UTC {
            let offset = self
                .transitions
                .iter()
                .rev()
                .find(|(at, offset)| local >= at + offset)
                .map_or(self.initial, |(_, offset)| *offset);
            return Ok(local - offset);
        }
        Timestamp::from_millisecond(local)
            .and_then(|ts| self.zone.to_timestamp(TimeZone::UTC.to_datetime(ts)))
            .map(|ts| ts.as_millisecond())
            .map_err(|_| TrackdockError::InvalidInput("invalid bucket timestamp".into()))
    }

    // UTC hourly rollups cannot split an hour at a local midnight such as 18:30 UTC.
    pub fn supports_hourly_rollup(&self) -> bool {
        self.step >= HOUR
            && self.initial % HOUR == 0
            && self
                .transitions
                .iter()
                .all(|(_, offset)| offset % HOUR == 0)
    }

    /// Portable integer expression. Only static column names and offsets from
    /// the embedded timezone database enter SQL, never the requested zone name.
    pub fn local_expr(&self, column: &'static str) -> String {
        if self.transitions.is_empty() && self.initial == 0 {
            return column.to_owned();
        }
        let mut shift = self.initial.to_string();
        for (at, offset) in &self.transitions {
            shift = format!("CASE WHEN {column} >= {at} THEN {offset} ELSE {shift} END");
        }
        format!("({column} + {shift})")
    }

    pub fn points(
        &self,
        range: &DateRange,
        values: &HashMap<i64, f64>,
    ) -> TrackdockResult<Vec<TrendPoint>> {
        let first = self.local_ms(range.start_ms).div_euclid(self.step) * self.step;
        let last = self.local_ms(range.end_ms - 1);
        let mut points = Vec::new();
        for key in (first..=last).step_by(self.step as usize).take(2_000) {
            let bucket_ms = self.utc_ms(key)?;
            if self.step >= DAY && self.local_ms(bucket_ms) >= key + self.step {
                continue; // A date-line change skipped this local date.
            }
            points.push(TrendPoint {
                bucket_ms,
                value: values.get(&key).copied().unwrap_or_default(),
            });
        }
        Ok(points)
    }
}
