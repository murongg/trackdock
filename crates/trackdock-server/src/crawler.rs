use std::time::Duration;

use anyhow::{ensure, Result};
use trackdock_ingest::CrawlerRanges;

const FEEDS: &[(&[&str], &str)] = &[
    (&["GPTBot"], "https://openai.com/gptbot.json"),
    (&["ChatGPT-User"], "https://openai.com/chatgpt-user.json"),
    (&["OAI-SearchBot"], "https://openai.com/searchbot.json"),
    (
        &["PerplexityBot"],
        "https://www.perplexity.ai/perplexitybot.json",
    ),
    (
        &["Perplexity-User"],
        "https://www.perplexity.ai/perplexity-user.json",
    ),
    (
        &["ClaudeBot", "Claude-SearchBot", "Claude-User"],
        "https://claude.com/crawling/bots.json",
    ),
];

pub fn start_refresh(ranges: CrawlerRanges) -> Result<()> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(concat!("Trackdock/", env!("CARGO_PKG_VERSION")))
        .build()?;
    for &(bots, url) in FEEDS {
        let client = client.clone();
        let ranges = ranges.clone();
        tokio::spawn(async move {
            loop {
                let delay = match refresh(&client, &ranges, bots, url).await {
                    Ok(()) => {
                        tracing::info!(url, "refreshed crawler ranges");
                        24 * 3600
                    }
                    Err(err) => {
                        tracing::warn!(url, %err, "crawler range refresh failed");
                        3600
                    }
                };
                tokio::time::sleep(Duration::from_secs(delay)).await;
            }
        });
    }
    Ok(())
}

async fn refresh(
    client: &reqwest::Client,
    ranges: &CrawlerRanges,
    bots: &[&'static str],
    url: &str,
) -> Result<()> {
    let mut response = client.get(url).send().await?.error_for_status()?;
    ensure!(
        response.status() == reqwest::StatusCode::OK,
        "unexpected status {}",
        response.status()
    );
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        ensure!(
            body.len() + chunk.len() <= 1024 * 1024,
            "oversized crawler feed"
        );
        body.extend_from_slice(&chunk);
    }
    ranges.update(bots, &body).map_err(anyhow::Error::msg)
}
