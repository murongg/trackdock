use trackdock_store_ch::ClickHouseStore;
use trackdock_store_conformance::run_event_store_conformance;

#[tokio::test]
#[ignore = "requires an isolated, disposable TRACKDOCK_TEST_CH_URL"]
async fn clickhouse_passes_event_store_conformance_suite() {
    let url = std::env::var("TRACKDOCK_TEST_CH_URL").expect("temporary database URL");
    let store = ClickHouseStore::connect(&url).await.unwrap();
    run_event_store_conformance(&store).await;
}
