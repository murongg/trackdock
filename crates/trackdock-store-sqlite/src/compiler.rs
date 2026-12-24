use serde_json::Value;
use sqlx::{QueryBuilder, Sqlite};
use trackdock_core::{
    FieldRef, FilterOp, FilterRule, MetricAgg, StandardColumn, TrackdockError, TrackdockResult,
};

pub fn session_attribution() -> String {
    format!(
        include_str!("../../session-attribution.sql"),
        sessions = "sessions",
        host = "substr(raw_source, 1, min(instr(raw_source || '/', '/'), instr(raw_source || '?', '?'), instr(raw_source || '#', '#'), instr(raw_source || ':', ':')) - 1)",
    )
}

pub fn sqlite_column_name(col: StandardColumn) -> &'static str {
    match col {
        StandardColumn::Name => "name",
        StandardColumn::Source => "source",
        StandardColumn::ProfileId => "profile_id",
        StandardColumn::DeviceId => "device_id",
        StandardColumn::SessionId => "session_id",
        StandardColumn::Path => "path",
        StandardColumn::Origin => "origin",
        StandardColumn::Referrer => "referrer",
        StandardColumn::Channel => "channel",
        StandardColumn::AiEngine => "ai_engine",
        StandardColumn::UtmSource => "utm_source",
        StandardColumn::UtmMedium => "utm_medium",
        StandardColumn::UtmCampaign => "utm_campaign",
        StandardColumn::Country => "country",
        StandardColumn::Region => "region",
        StandardColumn::City => "city",
        StandardColumn::Asn => "asn",
        StandardColumn::NetworkProvider => "network_provider",
        StandardColumn::Device => "device",
        StandardColumn::Browser => "browser",
        StandardColumn::Os => "os",
        StandardColumn::Revenue => "revenue",
        StandardColumn::Currency => "currency",
    }
}

fn sqlite_json_path(key: &str) -> String {
    // Quote every segment (`$."utm-tier"."sub"`) so hyphenated property keys never break SQLite JSONPath.
    let mut path = String::from("$");
    for seg in key.split('.') {
        path.push_str(".\"");
        path.push_str(seg);
        path.push('"');
    }
    path
}

pub fn field_text_expr(field: &FieldRef) -> TrackdockResult<String> {
    field.validate()?;
    Ok(match field {
        FieldRef::Session(_) => return Err(TrackdockError::InvalidInput(
            "session fields require a session breakdown or filter".into(),
        )),
        FieldRef::Column(col) => sqlite_column_name(*col).to_string(),
        FieldRef::Prop(key) => format!("CAST(json_extract(properties, '{}') AS TEXT)", sqlite_json_path(key)),
    })
}

pub fn field_num_expr(field: &FieldRef) -> TrackdockResult<String> {
    field.validate()?;
    Ok(match field {
        FieldRef::Session(_) => return Err(TrackdockError::InvalidInput(
            "session fields require a session breakdown or filter".into(),
        )),
        FieldRef::Column(col) => format!("CAST({} AS REAL)", sqlite_column_name(*col)),
        FieldRef::Prop(key) => format!("CAST(json_extract(properties, '{}') AS REAL)", sqlite_json_path(key)),
    })
}

/// Resolves an anonymous `device_id` to its canonical identified `profile_id` via
/// `identity_map`'s primary key so KPIs, trends, funnels, and retention never double-count
/// visitors who identify mid-session.
pub const RESOLVED_PROFILE_EXPR: &str = "COALESCE((SELECT im.profile_id FROM identity_map im WHERE events.profile_id = events.device_id AND im.project_id = events.project_id AND im.device_id = events.device_id), profile_id)";

pub fn agg_sql_expr(agg: MetricAgg, agg_field: Option<&FieldRef>) -> TrackdockResult<String> {
    Ok(match agg {
        MetricAgg::Count => "CAST(COUNT(*) AS REAL)".to_string(),
        MetricAgg::UniqueUsers => format!("CAST(COUNT(DISTINCT {RESOLVED_PROFILE_EXPR}) AS REAL)"),
        MetricAgg::UniqueSessions => {
            "CAST(COUNT(DISTINCT NULLIF(session_id, '')) AS REAL)".to_string()
        }
        MetricAgg::EventsPerUser => format!(
            "CASE WHEN COUNT(DISTINCT {RESOLVED_PROFILE_EXPR}) > 0 THEN CAST(COUNT(*) AS REAL) / CAST(COUNT(DISTINCT {RESOLVED_PROFILE_EXPR}) AS REAL) ELSE 0.0 END"
        ),
        MetricAgg::Sum | MetricAgg::Avg | MetricAgg::Min | MetricAgg::Max | MetricAgg::P95 => {
            let expr = match agg_field {
                Some(f) => field_num_expr(f)?,
                None => "revenue".to_string(),
            };
            match agg {
                MetricAgg::Sum => format!("COALESCE(SUM({expr}), 0.0)"),
                MetricAgg::Avg => format!("COALESCE(AVG({expr}), 0.0)"),
                MetricAgg::Min => format!("COALESCE(MIN({expr}), 0.0)"),
                MetricAgg::Max | MetricAgg::P95 => format!("COALESCE(MAX({expr}), 0.0)"),
                _ => unreachable!(),
            }
        }
    })
}

/// Appends `AND <compiled filter>` clauses using strictly parameterized bindings.
pub fn push_filters<'a>(
    qb: &mut QueryBuilder<'a, Sqlite>,
    filters: &'a [FilterRule],
) -> TrackdockResult<()> {
    for rule in filters {
        qb.push(" AND ");
        push_single_filter(qb, rule)?;
    }
    Ok(())
}

/// Appends a single boolean SQL predicate (without leading `AND`) for use in `WHERE` or `CASE WHEN`.
pub fn push_single_filter<'a>(
    qb: &mut QueryBuilder<'a, Sqlite>,
    rule: &'a FilterRule,
) -> TrackdockResult<()> {
    if let FieldRef::Session(field) = rule.field {
        qb.push("EXISTS (SELECT 1 FROM (").push(session_attribution())
            .push(") AS entry WHERE entry.project_id = events.project_id AND entry.session_id = events.session_id AND ");
        push_predicate(qb, rule, format!("entry.{}", field.entry_key()))?;
        qb.push(")");
        return Ok(());
    }
    push_predicate(qb, rule, field_text_expr(&rule.field)?)
}

fn push_predicate<'a>(
    qb: &mut QueryBuilder<'a, Sqlite>,
    rule: &'a FilterRule,
    text_expr: String,
) -> TrackdockResult<()> {
    match rule.op {
        FilterOp::IsSet => {
            qb.push("(");
            qb.push(text_expr.clone());
            qb.push(" IS NOT NULL AND ");
            qb.push(text_expr);
            qb.push(" != '')");
        }
        FilterOp::IsNotSet => {
            qb.push("(");
            qb.push(text_expr.clone());
            qb.push(" IS NULL OR ");
            qb.push(text_expr);
            qb.push(" = '')");
        }
        FilterOp::Eq | FilterOp::Neq => {
            let val = rule.value.as_ref().ok_or_else(|| {
                TrackdockError::InvalidInput("filter operator requires a value".into())
            })?;
            let op_sql = if matches!(rule.op, FilterOp::Eq) {
                " = "
            } else {
                " != "
            };
            if let Some(num) = val.as_f64() {
                let num_expr = field_num_expr(&rule.field)?;
                if matches!(rule.op, FilterOp::Neq) {
                    qb.push("(");
                    qb.push(num_expr.clone());
                    qb.push(" IS NULL OR ");
                    qb.push(num_expr);
                    qb.push(" != ");
                    qb.push_bind(num);
                    qb.push(")");
                } else {
                    qb.push(num_expr);
                    qb.push(" = ");
                    qb.push_bind(num);
                }
            } else {
                qb.push("COALESCE(");
                qb.push(text_expr);
                qb.push(", '')");
                qb.push(op_sql);
                qb.push_bind(value_to_string(val));
            }
        }
        FilterOp::Gt | FilterOp::Gte | FilterOp::Lt | FilterOp::Lte => {
            let val = rule.value.as_ref().and_then(Value::as_f64).ok_or_else(|| {
                TrackdockError::InvalidInput("numeric comparison filter requires a number".into())
            })?;
            let op_sql = match rule.op {
                FilterOp::Gt => " > ",
                FilterOp::Gte => " >= ",
                FilterOp::Lt => " < ",
                FilterOp::Lte => " <= ",
                _ => unreachable!(),
            };
            qb.push(field_num_expr(&rule.field)?);
            qb.push(op_sql);
            qb.push_bind(val);
        }
        FilterOp::Contains | FilterOp::NotContains | FilterOp::StartsWith => {
            let val = rule.value.as_ref().ok_or_else(|| {
                TrackdockError::InvalidInput("string match filter requires a value".into())
            })?;
            let raw = value_to_string(val);
            let pattern = match rule.op {
                FilterOp::StartsWith => format!("{raw}%"),
                _ => format!("%{raw}%"),
            };
            qb.push("COALESCE(");
            qb.push(text_expr);
            qb.push(", '')");
            if matches!(rule.op, FilterOp::NotContains) {
                qb.push(" NOT LIKE ");
            } else {
                qb.push(" LIKE ");
            }
            qb.push_bind(pattern);
        }
        FilterOp::In | FilterOp::NotIn => {
            let arr = rule.value.as_ref().and_then(Value::as_array).ok_or_else(|| {
                TrackdockError::InvalidInput("in/not_in filter requires a JSON array".into())
            })?;
            if arr.is_empty() {
                qb.push(if matches!(rule.op, FilterOp::In) {
                    "1 = 0"
                } else {
                    "1 = 1"
                });
                return Ok(());
            }
            qb.push("COALESCE(");
            qb.push(text_expr);
            qb.push(", '')");
            qb.push(if matches!(rule.op, FilterOp::In) {
                " IN ("
            } else {
                " NOT IN ("
            });
            let mut sep = qb.separated(", ");
            for item in arr {
                sep.push_bind(value_to_string(item));
            }
            qb.push(")");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quotes_hyphenated_and_nested_sqlite_json_paths() {
        let expr = field_text_expr(&FieldRef::Prop("utm-tier.sub-key".into())).unwrap();
        assert_eq!(
            expr,
            "CAST(json_extract(properties, '$.\"utm-tier\".\"sub-key\"') AS TEXT)"
        );
    }
}

fn value_to_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}
