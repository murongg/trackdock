use serde_json::Value;
use sqlx::{Postgres, QueryBuilder};
use trackdock_core::{
    FieldRef, FilterOp, FilterRule, MetricAgg, StandardColumn, TrackdockError, TrackdockResult,
};

pub fn session_attribution() -> String {
    format!(
        include_str!("../../session-attribution.sql"),
        sessions = "sessions",
        host = r#"substring(raw_source from '^[^/?:#]*')"#,
    )
}

pub fn pg_column_name(col: StandardColumn) -> &'static str {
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

fn pg_jsonb_text_expr(key: &str) -> String {
    if key.contains('.') {
        let segs = key
            .split('.')
            .map(|s| format!("'{s}'"))
            .collect::<Vec<_>>()
            .join(", ");
        format!("(properties #>> ARRAY[{segs}])")
    } else {
        format!("(properties ->> '{key}')")
    }
}

pub fn field_text_expr(field: &FieldRef) -> TrackdockResult<String> {
    field.validate()?;
    Ok(match field {
        FieldRef::Session(_) => return Err(TrackdockError::InvalidInput(
            "session fields require a session breakdown or filter".into(),
        )),
        FieldRef::Column(StandardColumn::Revenue) => "CAST(revenue AS TEXT)".to_string(),
        FieldRef::Column(col) => pg_column_name(*col).to_string(),
        // `field.validate()` guarantees key matches `[A-Za-z0-9_.-]+`, preventing SQL injection.
        FieldRef::Prop(key) => pg_jsonb_text_expr(key),
    })
}

pub fn field_num_expr(field: &FieldRef) -> TrackdockResult<String> {
    field.validate()?;
    Ok(match field {
        FieldRef::Session(_) => return Err(TrackdockError::InvalidInput(
            "session fields require a session breakdown or filter".into(),
        )),
        FieldRef::Column(StandardColumn::Revenue) => "revenue".to_string(),
        FieldRef::Column(col) => {
            let c = pg_column_name(*col);
            format!(
                "CASE WHEN ({c})::TEXT ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN ({c})::DOUBLE PRECISION ELSE NULL END"
            )
        }
        FieldRef::Prop(key) => {
            let expr = pg_jsonb_text_expr(key);
            format!(
                "CASE WHEN {expr} ~ '^-?[0-9]+(\\.[0-9]+)?$' THEN {expr}::DOUBLE PRECISION ELSE NULL END"
            )
        }
    })
}

pub const RESOLVED_PROFILE_EXPR: &str = "COALESCE((SELECT im.profile_id FROM identity_map im WHERE events.profile_id = events.device_id AND im.project_id = events.project_id AND im.device_id = events.device_id), profile_id)";

pub fn agg_sql_expr(agg: MetricAgg, agg_field: Option<&FieldRef>) -> TrackdockResult<String> {
    Ok(match agg {
        MetricAgg::Count => "COUNT(*)::DOUBLE PRECISION".to_string(),
        MetricAgg::UniqueUsers => {
            format!("COUNT(DISTINCT {RESOLVED_PROFILE_EXPR})::DOUBLE PRECISION")
        }
        MetricAgg::UniqueSessions => {
            "COUNT(DISTINCT NULLIF(session_id, ''))::DOUBLE PRECISION".to_string()
        }
        MetricAgg::EventsPerUser => format!(
            "(CASE WHEN COUNT(DISTINCT {RESOLVED_PROFILE_EXPR}) > 0 THEN COUNT(*)::DOUBLE PRECISION / COUNT(DISTINCT {RESOLVED_PROFILE_EXPR})::DOUBLE PRECISION ELSE 0.0 END)"
        ),
        MetricAgg::Sum | MetricAgg::Avg | MetricAgg::Min | MetricAgg::Max | MetricAgg::P95 => {
            let expr = match agg_field {
                Some(f) => field_num_expr(f)?,
                None => "revenue".to_string(),
            };
            match agg {
                MetricAgg::Sum => format!("COALESCE(SUM({expr}), 0.0)::DOUBLE PRECISION"),
                MetricAgg::Avg => format!("COALESCE(AVG({expr}), 0.0)::DOUBLE PRECISION"),
                MetricAgg::Min => format!("COALESCE(MIN({expr}), 0.0)::DOUBLE PRECISION"),
                MetricAgg::Max => format!("COALESCE(MAX({expr}), 0.0)::DOUBLE PRECISION"),
                MetricAgg::P95 => format!(
                    "COALESCE(PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY {expr}), 0.0)::DOUBLE PRECISION"
                ),
                _ => unreachable!(),
            }
        }
    })
}

pub fn push_filters<'a>(
    qb: &mut QueryBuilder<'a, Postgres>,
    filters: &'a [FilterRule],
) -> TrackdockResult<()> {
    for rule in filters {
        qb.push(" AND ");
        push_single_filter(qb, rule)?;
    }
    Ok(())
}

pub fn push_single_filter<'a>(
    qb: &mut QueryBuilder<'a, Postgres>,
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
    qb: &mut QueryBuilder<'a, Postgres>,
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
                    "FALSE"
                } else {
                    "TRUE"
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

fn value_to_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn compiles_jsonb_property_and_p95_aggregation() {
        let p95 = agg_sql_expr(MetricAgg::P95, Some(&FieldRef::Prop("latency_ms".into()))).unwrap();
        assert!(p95.contains("PERCENTILE_CONT(0.95)"));
        assert!(p95.contains("properties ->> 'latency_ms'"));
    }

    #[test]
    fn rejects_invalid_property_key_in_pg_compiler() {
        let err = field_text_expr(&FieldRef::Prop("plan'; DROP TABLE events;--".into()));
        assert!(err.is_err());
    }

    #[test]
    fn compiles_nested_jsonb_path_and_guards_column_numeric_cast() {
        let nested = field_text_expr(&FieldRef::Prop("billing.tier".into())).unwrap();
        assert_eq!(nested, "(properties #>> ARRAY['billing', 'tier'])");
        let num_col = field_num_expr(&FieldRef::Column(StandardColumn::ProfileId)).unwrap();
        assert!(num_col.contains("CASE WHEN"));
    }

    #[test]
    fn builds_parameterized_filter_clause() {
        let mut qb = QueryBuilder::<Postgres>::new("SELECT 1 FROM events WHERE project_id = ");
        qb.push_bind(uuid::Uuid::nil());
        let filters = [
            FilterRule {
                field: FieldRef::Prop("plan".into()),
                op: FilterOp::Eq,
                value: Some(json!("pro")),
            },
            FilterRule {
                field: FieldRef::Column(StandardColumn::Revenue),
                op: FilterOp::Gte,
                value: Some(json!(49.0)),
            },
        ];
        push_filters(&mut qb, &filters).unwrap();
        let sql = qb.sql();
        assert!(sql.contains("(properties ->> 'plan')"));
        assert!(sql.contains("revenue >= $3"));
    }
}
