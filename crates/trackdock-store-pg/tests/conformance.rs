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

#[tokio::test]
#[ignore = "requires an isolated, disposable TRACKDOCK_TEST_PG_URL"]
async fn concurrent_event_claims_keep_the_first_timestamp() {
    use trackdock_core::{MetadataStore, TrackdockError};
    let url = std::env::var("TRACKDOCK_TEST_PG_URL").expect("temporary database URL");
    let store = PgStore::connect(&url).await.unwrap();
    let project = store.ensure_default_project().await.unwrap().project_id;
    let event = uuid::Uuid::new_v4();
    let (a, b) = tokio::join!(
        store.claim_event_id(project, event, 1000),
        store.claim_event_id(project, event, 2000),
    );
    let (claim, busy) = if a.is_ok() { (a, b) } else { (b, a) };
    let claim = claim.unwrap().unwrap();
    assert!(matches!(busy, Err(TrackdockError::Unavailable(_))));
    let original_timestamp = claim.created_at_ms;
    let received_at = claim.received_at_ms;
    store.finish_event_claim(project, event, claim, false).await.unwrap();
    let retry = store.claim_event_id(project, event, 3000).await.unwrap().unwrap();
    assert_eq!(retry.created_at_ms, original_timestamp);
    assert_eq!(retry.received_at_ms, received_at);
    store.finish_event_claim(project, event, retry, true).await.unwrap();
    assert!(store.claim_event_id(project, event, 4000).await.unwrap().is_none());
    store.prune_event_receipts(received_at + 7 * 86_400_000).await.unwrap();
    assert_eq!(store.claim_event_id(project, event, 4000).await.unwrap().unwrap().created_at_ms, 4000);
}
