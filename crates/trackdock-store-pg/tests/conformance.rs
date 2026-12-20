use trackdock_store_conformance::run_event_store_conformance;
use trackdock_store_pg::PgStore;

#[tokio::test]
#[ignore = "requires an isolated, disposable TRACKDOCK_TEST_PG_URL"]
async fn postgres_passes_event_store_conformance_suite() {
    let url = std::env::var("TRACKDOCK_TEST_PG_URL").expect("temporary database URL");
    let store = PgStore::connect(&url).await.unwrap();
    run_event_store_conformance(&store).await;
}

#[tokio::test]
#[ignore = "requires an isolated, disposable TRACKDOCK_TEST_PG_URL"]
async fn concurrent_owner_changes_leave_one_owner() {
    use trackdock_core::{MetadataStore, OrgRole};
    let url = std::env::var("TRACKDOCK_TEST_PG_URL").expect("temporary database URL");
    let store = PgStore::connect(&url).await.unwrap();
    let key = uuid::Uuid::new_v4();
    let a = store
        .create_user(&format!("a-{key}@example.test"), "A", "synthetic")
        .await
        .unwrap();
    let b = store
        .create_user(&format!("b-{key}@example.test"), "B", "synthetic")
        .await
        .unwrap();
    let (org, _, _) = store.create_org("Synthetic", a.id).await.unwrap();
    store
        .upsert_org_member(org.id, b.id, OrgRole::Owner)
        .await
        .unwrap();
    let (x, y) = tokio::join!(
        store.remove_org_member(org.id, a.id),
        store.upsert_org_member(org.id, b.id, OrgRole::Read)
    );
    assert_ne!(x.is_ok(), y.is_ok());
    assert_eq!(store.count_org_owners(org.id).await.unwrap(), 1);
}
