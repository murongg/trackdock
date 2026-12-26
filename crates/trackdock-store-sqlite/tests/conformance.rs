use trackdock_store_conformance::run_event_store_conformance;
use trackdock_store_sqlite::SqliteStore;
use uuid::Uuid;

#[tokio::test]
async fn sqlite_passes_event_store_conformance_suite() {
    let store = SqliteStore::open_in_memory()
        .await
        .expect("open in-memory sqlite");
    run_event_store_conformance(&store).await;
}

#[tokio::test]
async fn sqlite_file_wal_pools_and_online_backup_work() {
    let dir = std::env::temp_dir().join(format!("trackdock_test_{}", Uuid::now_v7()));
    let db_path = dir.join("trackdock.db");
    let backup_path = dir.join("backup.db");

    let store = SqliteStore::open_file(&db_path)
        .await
        .expect("open file-backed WAL sqlite");
    run_event_store_conformance(&store).await;

    store
        .backup_to(&backup_path)
        .await
        .expect("VACUUM INTO backup");
    assert!(backup_path.exists());

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn sqlite_metadata_openpanel_parity_crud() {
    use serde_json::json;
    use trackdock_core::{ClientMode, MetadataStore, ProjectSettings, ProjectType};

    let store = SqliteStore::open_in_memory().await.unwrap();
    let default = store.ensure_default_project().await.unwrap();
    assert_eq!(default.mode, ClientMode::Write);
    assert_eq!(
        store.ensure_default_project().await.unwrap().mode,
        ClientMode::Write
    );

    // Projects CRUD
    let (proj, write_client) = store
        .create_project(ProjectSettings {
            name: "Synthetic SaaS",
            project_type: ProjectType::App,
            timezone: Some("Asia/Shanghai"),
            domain: "com.example.saas",
            cors_origins: &["https://saas.example.test".into()],
            retention_days: 180,
        })
        .await
        .unwrap();
    assert_eq!(proj.project_type, ProjectType::App);
    assert_eq!(write_client.client.mode, ClientMode::Write);
    assert_eq!(
        store.list_clients(proj.id).await.unwrap()[0].mode,
        ClientMode::Write
    );
    assert!(write_client.client.client_id.starts_with("td_pub_"));
    assert!(store.list_projects().await.unwrap().len() >= 2);
    let updated = store
        .update_project(
            proj.id,
            ProjectSettings {
                name: "Synthetic SaaS v2",
                project_type: ProjectType::Backend,
                timezone: None,
                domain: "api.saas.example.test",
                cors_origins: &["*".into()],
                retention_days: 90,
            },
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(updated.name, "Synthetic SaaS v2");
    assert_eq!(updated.project_type, ProjectType::Backend);
    assert_eq!(updated.retention_days, 90);
    assert_eq!(updated.timezone, "Asia/Shanghai");

    let mut snapshot = store.export_metadata_snapshot().await.unwrap();
    let original = snapshot["projects"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|p| p["id"] != proj.id.to_string())
        .unwrap();
    original.as_object_mut().unwrap().remove("timezone");
    let restored = SqliteStore::open_in_memory().await.unwrap();
    restored.import_metadata_snapshot(&snapshot).await.unwrap();
    let projects = restored.list_projects().await.unwrap();
    assert_eq!(projects.len(), 2);
    for project in projects {
        let expected = if project.id == proj.id { "Asia/Shanghai" } else { "UTC" };
        assert_eq!(project.timezone, expected);
    }

    // Clients CRUD & Revoke
    let read_client = store
        .create_client(proj.id, "CI Reader", ClientMode::Read, &[])
        .await
        .unwrap();
    assert_eq!(read_client.client.mode, ClientMode::Read);
    assert!(store.resolve_client(&read_client.client.client_id).await.unwrap().is_some());
    assert!(store.revoke_client(proj.id, read_client.client.id).await.unwrap());
    assert!(store.resolve_client(&read_client.client.client_id).await.unwrap().is_none());

    // Dashboards Update/Delete + Share Links
    let dash = store.create_dashboard(proj.id, "Exec", "Initial").await.unwrap();
    let renamed = store
        .update_dashboard(proj.id, dash.id, "Executive KPI", "Updated")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(renamed.name, "Executive KPI");

    let share = store
        .create_share_link(proj.id, Some(dash.id), None, None)
        .await
        .unwrap();
    let (resolved, _) = store.resolve_share_link(&share.token).await.unwrap().unwrap();
    assert_eq!(resolved.dashboard_id, Some(dash.id));
    assert!(store.delete_share_link(proj.id, share.id).await.unwrap());
    assert!(store.delete_dashboard(proj.id, dash.id).await.unwrap());

    // Alerts CRUD & Deliveries
    let alert = store
        .create_alert(
            proj.id,
            "Paid Alert",
            "event_realtime",
            &json!({ "event_name": "$revenue" }),
            &json!([{ "type": "webhook" }]),
            60,
        )
        .await
        .unwrap();
    assert_eq!(store.list_all_enabled_alerts().await.unwrap().len(), 1);
    let delivery = store
        .record_alert_delivery(alert.id, proj.id, "$revenue", "triggered", "Synthetic fired")
        .await
        .unwrap();
    assert_eq!(delivery.status, "triggered");
    assert_eq!(store.list_alert_deliveries(proj.id, 10).await.unwrap().len(), 1);
    let toggled = store
        .update_alert(proj.id, alert.id, Some(false), None, None, None, None)
        .await
        .unwrap()
        .unwrap();
    assert!(!toggled.enabled);
    assert!(store.delete_alert(proj.id, alert.id).await.unwrap());

    // Users / Local Auth
    assert_eq!(store.count_users().await.unwrap(), 0);
    let user = store
        .create_user("owner@example.test", "Synth Owner", "v1:salt:hash")
        .await
        .unwrap();
    assert_eq!(store.count_users().await.unwrap(), 1);
    let (found, hash) = store
        .find_user_with_hash("OWNER@example.test")
        .await
        .unwrap()
        .unwrap();
    assert_eq!(found.id, user.id);
    assert_eq!(hash, "v1:salt:hash");
}

#[tokio::test]
async fn anonymous_dashboard_after_restart_preserves_the_public_client() {
    use trackdock_core::{ClientMode, MetadataStore};

    let store = SqliteStore::open_in_memory().await.unwrap();
    let public = store.ensure_default_project().await.unwrap();
    let local = store.with_anonymous_dashboard(true);
    let dashboard = local.ensure_default_project().await.unwrap();
    assert_eq!(dashboard.mode, ClientMode::Root);
    assert_ne!(dashboard.id, public.id);
    assert_eq!(dashboard.project_id, public.project_id);
    assert_eq!(
        local.ensure_default_project().await.unwrap().id,
        dashboard.id
    );
    let clients = local.list_clients(public.project_id).await.unwrap();
    assert_eq!(clients.len(), 2);
    assert!(clients
        .iter()
        .any(|c| c.client_id == public.client_id && c.mode == ClientMode::Write));
}

#[tokio::test]
async fn anonymous_dashboard_never_adds_a_root_for_registered_users() {
    use trackdock_core::MetadataStore;

    let store = SqliteStore::open_in_memory().await.unwrap();
    let public = store.ensure_default_project().await.unwrap();
    store
        .create_user("synth@example.test", "Synthetic", "v1:salt:hash")
        .await
        .unwrap();
    let local = store.with_anonymous_dashboard(true);
    assert_eq!(local.ensure_default_project().await.unwrap().id, public.id);
    assert_eq!(
        local.list_clients(public.project_id).await.unwrap().len(),
        1
    );
}
