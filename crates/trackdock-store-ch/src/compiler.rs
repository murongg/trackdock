use serde_json::Value;
use trackdock_core::{
    FieldRef, FilterOp, FilterRule, MetricAgg, StandardColumn, TrackdockError, TrackdockResult,
};

pub fn session_attribution(project_id: uuid::Uuid) -> String {
    format!(
        include_str!("../../session-attribution.sql"),
        sessions = format!("sessions FINAL WHERE project_id = toUUID('{}')", project_id),
        host = r#"arrayElement(splitByRegexp('[/?:#]', raw_source), 1)"#,
    )
}

pub fn ch_column_name(col: StandardColumn) -> &'static str {
    match col {
        StandardColumn::Name => "name",
        StandardColumn::Source => "source",
        StandardColumn::ProfileId => "profile_id",
        StandardColumn::DeviceId => "events.device_id",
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

/// Collects native ClickHouse HTTP query parameters (`param_p0=...` with `{p0:String}` /
/// `{p0:Float64}` placeholders) so user-supplied values never touch raw SQL strings.
#[derive(Debug, Default, Clone)]
pub struct ChParams {
    entries: Vec<(String, String)>,
    project_id: Option<uuid::Uuid>,
}

impl ChParams {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn for_project(project_id: uuid::Uuid) -> Self {
        Self { project_id: Some(project_id), ..Self::default() }
    }

    pub fn bind_str(&mut self, val: impl Into<String>) -> String {
        let idx = self.entries.len();
        self.entries.push((format!("param_p{idx}"), val.into()));
        format!("{{p{idx}:String}}")
    }

    pub fn bind_f64(&mut self, val: f64) -> String {
        let idx = self.entries.len();
        self.entries.push((format!("param_p{idx}"), val.to_string()));
        format!("{{p{idx}:Float64}}")
    }

    pub fn as_query_pairs(&self) -> &[(String, String)] {
        &self.entries
    }
}

/// Strictly escapes a SQL string literal for ClickHouse single-quoted strings.
pub fn escape_ch_str(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 2);
    out.push('\'');
    for ch in raw.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '\'' => out.push_str("\\'"),
            '\0' => {}
            other => out.push(other),
        }
    }
    out.push('\'');
    out
}

fn ch_json_path_args(key: &str) -> String {
    key.split('.')
        .map(|seg| format!("'{seg}'"))
        .collect::<Vec<_>>()
        .join(", ")
}

fn ch_native_json_subcolumn(key: &str) -> String {
    let path = key
        .split('.')
        .map(|seg| format!("`{seg}`"))
        .collect::<Vec<_>>()
        .join(".");
    format!("properties.{path}")
}

#[cfg(test)]
pub fn field_text_expr(field: &FieldRef) -> TrackdockResult<String> {
    field_text_expr_mode(field, false)
}

pub fn field_text_expr_mode(field: &FieldRef, native_json: bool) -> TrackdockResult<String> {
    field.validate()?;
    Ok(match field {
        FieldRef::Session(_) => return Err(TrackdockError::InvalidInput(
            "session fields require a session breakdown or filter".into(),
        )),
        FieldRef::Column(StandardColumn::Revenue) => "toString(ifNull(revenue, 0))".to_string(),
        FieldRef::Column(col) => format!("toString({})", ch_column_name(*col)),
        FieldRef::Prop(key) if native_json => {
            format!("ifNull(toString({}), '')", ch_native_json_subcolumn(key))
        }
        FieldRef::Prop(key) => format!("JSONExtractString(properties, {})", ch_json_path_args(key)),
    })
}

#[cfg(test)]
pub fn field_num_expr(field: &FieldRef) -> TrackdockResult<String> {
    field_num_expr_mode(field, false)
}

pub fn field_num_expr_mode(field: &FieldRef, native_json: bool) -> TrackdockResult<String> {
    field.validate()?;
    Ok(match field {
        FieldRef::Session(_) => return Err(TrackdockError::InvalidInput(
            "session fields require a session breakdown or filter".into(),
        )),
        // Keep numeric extractions Nullable(Float64) so AVG/MIN/MAX/P95 ignore absent or
        // non-numeric values instead of coercing them to 0.0 and distorting aggregates.
        FieldRef::Column(StandardColumn::Revenue) => "revenue".to_string(),
        FieldRef::Column(col) => format!("toFloat64OrNull(toString({}))", ch_column_name(*col)),
        FieldRef::Prop(key) if native_json => {
            format!("toFloat64OrNull(toString({}))", ch_native_json_subcolumn(key))
        }
        FieldRef::Prop(key) => {
            let args = ch_json_path_args(key);
            format!(
                "if(JSONType(properties, {args}) IN ('Int64', 'UInt64', 'Double'), JSONExtractFloat(properties, {args}), CAST(NULL, 'Nullable(Float64)'))"
            )
        }
    })
}

fn field_has_expr_mode(field: &FieldRef, native_json: bool) -> Option<String> {
    match field {
        FieldRef::Prop(key) if native_json => {
            Some(format!("isNotNull({})", ch_native_json_subcolumn(key)))
        }
        FieldRef::Prop(key) => Some(format!("JSONHas(properties, {})", ch_json_path_args(key))),
        FieldRef::Column(StandardColumn::Revenue) => Some("isNotNull(revenue)".to_string()),
        FieldRef::Column(_) | FieldRef::Session(_) => None,
    }
}

#[cfg(test)]
pub fn agg_sql_expr(agg: MetricAgg, agg_field: Option<&FieldRef>) -> TrackdockResult<String> {
    agg_sql_expr_with_profile(agg, agg_field, "profile_id")
}

#[cfg(test)]
pub fn agg_sql_expr_with_profile(
    agg: MetricAgg,
    agg_field: Option<&FieldRef>,
    profile_expr: &str,
) -> TrackdockResult<String> {
    agg_sql_expr_with_profile_ex(agg, agg_field, profile_expr, false, false)
}

/// Compiles an analytical aggregation expression for ClickHouse.
/// When `use_approx_uniq` is true (e.g. >30d long-range spans), switches `uniqExact` to
/// ClickHouse's HyperLogLog++ `uniq` (~3-5x faster, ~10x less RAM, <1% error).
pub fn agg_sql_expr_with_profile_ex(
    agg: MetricAgg,
    agg_field: Option<&FieldRef>,
    profile_expr: &str,
    use_approx_uniq: bool,
    native_json: bool,
) -> TrackdockResult<String> {
    let uniq_fn = if use_approx_uniq { "uniq" } else { "uniqExact" };
    let uniq_if_fn = if use_approx_uniq { "uniqIf" } else { "uniqExactIf" };
    Ok(match agg {
        MetricAgg::Count => "toFloat64(count())".to_string(),
        MetricAgg::UniqueUsers => format!("toFloat64({uniq_fn}({profile_expr}))"),
        MetricAgg::UniqueSessions => {
            format!("toFloat64({uniq_if_fn}(session_id, session_id != ''))")
        }
        MetricAgg::EventsPerUser => format!(
            "toFloat64(if({uniq_fn}({profile_expr}) > 0, count() / {uniq_fn}({profile_expr}), 0.0))"
        ),
        MetricAgg::Sum | MetricAgg::Avg | MetricAgg::Min | MetricAgg::Max | MetricAgg::P95 => {
            let expr = match agg_field {
                Some(f) => field_num_expr_mode(f, native_json)?,
                None => "revenue".to_string(),
            };
            match agg {
                MetricAgg::Sum => format!("ifNull(toFloat64(sum({expr})), 0.0)"),
                MetricAgg::Avg => {
                    format!("ifNull(toFloat64(if(isNaN(avg({expr})), 0, avg({expr}))), 0.0)")
                }
                MetricAgg::Min => format!("ifNull(toFloat64(min({expr})), 0.0)"),
                MetricAgg::Max => format!("ifNull(toFloat64(max({expr})), 0.0)"),
                MetricAgg::P95 => format!(
                    "ifNull(toFloat64(if(isNaN(quantileExact(0.95)({expr})), 0, quantileExact(0.95)({expr}))), 0.0)"
                ),
                _ => unreachable!(),
            }
        }
    })
}

pub fn compile_filters_param_mode(
    filters: &[FilterRule],
    params: &mut ChParams,
    native_json: bool,
) -> TrackdockResult<String> {
    let mut sql = String::new();
    for rule in filters {
        sql.push_str(" AND ");
        sql.push_str(&compile_single_filter_param_mode(rule, params, native_json)?);
    }
    Ok(sql)
}

#[cfg(test)]
pub fn compile_single_filter_param(
    rule: &FilterRule,
    params: &mut ChParams,
) -> TrackdockResult<String> {
    compile_single_filter_param_mode(rule, params, false)
}

pub fn compile_single_filter_param_mode(
    rule: &FilterRule,
    params: &mut ChParams,
    native_json: bool,
) -> TrackdockResult<String> {
    if let FieldRef::Session(field) = rule.field {
        // Limit the ClickHouse IN set to this project before it is materialized.
        let project = params.project_id.ok_or_else(|| {
            TrackdockError::Internal("session filter requires project scope".into())
        })?;
        let predicate = compile_predicate(rule, params, native_json, field.entry_key().into())?;
        return Ok(format!(
            "session_id IN (SELECT session_id FROM ({}) AS entry WHERE {predicate})",
            session_attribution(project),
        ));
    }
    let expr = field_text_expr_mode(&rule.field, native_json)?;
    compile_predicate(rule, params, native_json, expr)
}

fn compile_predicate(
    rule: &FilterRule,
    params: &mut ChParams,
    native_json: bool,
    text_expr: String,
) -> TrackdockResult<String> {
    Ok(match rule.op {
        FilterOp::IsSet => {
            if matches!(rule.field, FieldRef::Column(StandardColumn::Revenue)) {
                "(isNotNull(revenue))".to_string()
            } else {
                format!("({text_expr} != '')")
            }
        }
        FilterOp::IsNotSet => {
            if matches!(rule.field, FieldRef::Column(StandardColumn::Revenue)) {
                "(isNull(revenue))".to_string()
            } else {
                format!("({text_expr} = '')")
            }
        }
        FilterOp::Eq | FilterOp::Neq => {
            let val = rule.value.as_ref().ok_or_else(|| {
                TrackdockError::InvalidInput("filter operator requires a value".into())
            })?;
            let op = if matches!(rule.op, FilterOp::Eq) { "=" } else { "!=" };
            if let Some(num) = val.as_f64() {
                let num_expr = field_num_expr_mode(&rule.field, native_json)?;
                let ph = params.bind_f64(num);
                match (rule.op, field_has_expr_mode(&rule.field, native_json)) {
                    (FilterOp::Eq, Some(has)) => format!("({has} AND {num_expr} = {ph})"),
                    (FilterOp::Neq, Some(has)) => {
                        format!("((NOT {has}) OR isNull({num_expr}) OR {num_expr} != {ph})")
                    }
                    _ => format!("({num_expr} {op} {ph})"),
                }
            } else {
                let ph = params.bind_str(value_to_string(val));
                format!("({text_expr} {op} {ph})")
            }
        }
        FilterOp::Gt | FilterOp::Gte | FilterOp::Lt | FilterOp::Lte => {
            let num = rule.value.as_ref().and_then(Value::as_f64).ok_or_else(|| {
                TrackdockError::InvalidInput("numeric comparison filter requires a number".into())
            })?;
            let op = match rule.op {
                FilterOp::Gt => ">",
                FilterOp::Gte => ">=",
                FilterOp::Lt => "<",
                FilterOp::Lte => "<=",
                _ => unreachable!(),
            };
            let num_expr = field_num_expr_mode(&rule.field, native_json)?;
            let ph = params.bind_f64(num);
            if let Some(has) = field_has_expr_mode(&rule.field, native_json) {
                format!("({has} AND {num_expr} {op} {ph})")
            } else {
                format!("({num_expr} {op} {ph})")
            }
        }
        FilterOp::Contains | FilterOp::NotContains | FilterOp::StartsWith => {
            let val = rule.value.as_ref().ok_or_else(|| {
                TrackdockError::InvalidInput("string match filter requires a value".into())
            })?;
            let ph = params.bind_str(value_to_string(val));
            match rule.op {
                FilterOp::Contains => format!("(position({text_expr}, {ph}) > 0)"),
                FilterOp::NotContains => format!("(position({text_expr}, {ph}) = 0)"),
                FilterOp::StartsWith => format!("(startsWith({text_expr}, {ph}))"),
                _ => unreachable!(),
            }
        }
        FilterOp::In | FilterOp::NotIn => {
            let arr = rule.value.as_ref().and_then(Value::as_array).ok_or_else(|| {
                TrackdockError::InvalidInput("in/not_in filter requires a JSON array".into())
            })?;
            if arr.is_empty() {
                return Ok(if matches!(rule.op, FilterOp::In) { "0" } else { "1" }.into());
            }
            let list = arr
                .iter()
                .map(|v| params.bind_str(value_to_string(v)))
                .collect::<Vec<_>>()
                .join(", ");
            let op = if matches!(rule.op, FilterOp::In) { "IN" } else { "NOT IN" };
            format!("({text_expr} {op} ({list}))")
        }
    })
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
    fn compiles_clickhouse_json_extract_and_p95() {
        let expr = agg_sql_expr(MetricAgg::P95, Some(&FieldRef::Prop("latency_ms".into()))).unwrap();
        assert_eq!(
            expr,
            "ifNull(toFloat64(if(isNaN(quantileExact(0.95)(if(JSONType(properties, 'latency_ms') IN ('Int64', 'UInt64', 'Double'), JSONExtractFloat(properties, 'latency_ms'), CAST(NULL, 'Nullable(Float64)')))), 0, quantileExact(0.95)(if(JSONType(properties, 'latency_ms') IN ('Int64', 'UInt64', 'Double'), JSONExtractFloat(properties, 'latency_ms'), CAST(NULL, 'Nullable(Float64)'))))), 0.0)"
        );
    }

    #[test]
    fn preserves_nulls_for_revenue_aggregates_and_is_set_filters() {
        assert_eq!(
            field_num_expr(&FieldRef::Column(StandardColumn::Revenue)).unwrap(),
            "revenue"
        );
        assert_eq!(
            agg_sql_expr(MetricAgg::Avg, Some(&FieldRef::Column(StandardColumn::Revenue))).unwrap(),
            "ifNull(toFloat64(if(isNaN(avg(revenue)), 0, avg(revenue))), 0.0)"
        );
        let mut params = ChParams::new();
        assert_eq!(
            compile_single_filter_param(
                &FilterRule {
                    field: FieldRef::Column(StandardColumn::Revenue),
                    op: FilterOp::IsSet,
                    value: None,
                },
                &mut params
            )
            .unwrap(),
            "(isNotNull(revenue))"
        );
        assert_eq!(
            compile_single_filter_param(
                &FilterRule {
                    field: FieldRef::Column(StandardColumn::Revenue),
                    op: FilterOp::IsNotSet,
                    value: None,
                },
                &mut params
            )
            .unwrap(),
            "(isNull(revenue))"
        );
        assert_eq!(
            field_text_expr(&FieldRef::Column(StandardColumn::DeviceId)).unwrap(),
            "toString(events.device_id)"
        );
    }

    #[test]
    fn escapes_clickhouse_string_literals_safely() {
        assert_eq!(escape_ch_str("pro' OR 1=1--"), "'pro\\' OR 1=1--'");
    }

    #[test]
    fn splits_nested_property_keys_for_clickhouse_json_extract() {
        assert_eq!(
            field_text_expr(&FieldRef::Prop("billing.tier".into())).unwrap(),
            "JSONExtractString(properties, 'billing', 'tier')"
        );
        assert_eq!(
            field_num_expr(&FieldRef::Prop("billing.seats".into())).unwrap(),
            "if(JSONType(properties, 'billing', 'seats') IN ('Int64', 'UInt64', 'Double'), JSONExtractFloat(properties, 'billing', 'seats'), CAST(NULL, 'Nullable(Float64)'))"
        );
    }

    #[test]
    fn rejects_malicious_property_key() {
        assert!(field_text_expr(&FieldRef::Prop("a'); DROP TABLE events;--".into())).is_err());
    }

    #[test]
    fn binds_clickhouse_http_query_parameters_without_interpolating_input() {
        let mut params = ChParams::new();
        let sql = compile_single_filter_param(
            &FilterRule {
                field: FieldRef::Prop("plan".into()),
                op: FilterOp::Eq,
                value: Some(json!("pro'; DROP TABLE events;--")),
            },
            &mut params,
        )
        .unwrap();
        assert_eq!(sql, "(JSONExtractString(properties, 'plan') = {p0:String})");
        assert!(!sql.contains("DROP TABLE"));
        assert_eq!(
            params.as_query_pairs(),
            &[("param_p0".to_string(), "pro'; DROP TABLE events;--".to_string())]
        );
    }
}
