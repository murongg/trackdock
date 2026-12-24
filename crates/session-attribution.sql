-- The ranking and its drill-down must resolve the same entry, including older UTM-only visits.
WITH origins AS (
    SELECT project_id, session_id, referrer, utm_source, utm_medium, utm_campaign, ai_engine, channel,
           lower(coalesce(nullif(trim(utm_source), ''), referrer)) AS original_source
    FROM {sessions}
), authorities AS (
    SELECT *, CASE WHEN original_source LIKE 'https://%' THEN substr(original_source, 9)
                   WHEN original_source LIKE 'http://%' THEN substr(original_source, 8)
                   WHEN original_source LIKE '//%' THEN substr(original_source, 3)
                   ELSE original_source END AS raw_source
    FROM origins
), hosts AS (
    SELECT *, {host} AS raw_host FROM authorities
), entries AS (
    SELECT *, CASE WHEN raw_host LIKE 'www.%' THEN substr(raw_host, 5) ELSE raw_host END AS entry_host
    FROM hosts
), brands AS (
    SELECT *, CASE
        WHEN entry_host IN ('chatgpt','chatgpt.com','openai.com','openai','gpt')
             OR entry_host LIKE '%.chatgpt.com' OR entry_host LIKE '%.openai.com' THEN 'chatgpt.com'
        WHEN entry_host = 'google' OR entry_host LIKE 'google.%' OR entry_host LIKE 'm.google.%'
             OR entry_host LIKE 'search.google.%' OR entry_host LIKE 'scholar.google.%'
             OR entry_host LIKE 'images.google.%' OR entry_host LIKE 'news.google.%'
             OR entry_host LIKE 'cse.google.%' OR entry_host LIKE 'lens.google.%' THEN 'google.com'
        WHEN ai_engine != '' THEN ai_engine
        WHEN entry_host = 'github' OR entry_host LIKE '%.github.com' THEN 'github.com'
        WHEN entry_host IN ('twitter','twitter.com','x','t.co') OR entry_host LIKE '%.twitter.com'
             OR entry_host LIKE '%.x.com' THEN 'x.com'
        WHEN entry_host = 'bing' OR entry_host LIKE '%.bing.com' THEN 'bing.com'
        WHEN entry_host = 'yandex' OR entry_host LIKE 'yandex.%' THEN 'yandex.com'
        WHEN entry_host = 'v2ex' OR entry_host LIKE '%.v2ex.com' THEN 'v2ex.com'
        WHEN entry_host = 'reddit' OR entry_host LIKE '%.reddit.com' THEN 'reddit.com'
        WHEN entry_host = 'linkedin' OR entry_host LIKE '%.linkedin.com' THEN 'linkedin.com'
        WHEN entry_host = 'youtube' OR entry_host LIKE '%.youtube.com' THEN 'youtube.com'
        ELSE entry_host END AS entry_source
    FROM entries
)
SELECT project_id, session_id, referrer, utm_source, utm_medium, utm_campaign, entry_source,
       CASE WHEN entry_source = 'chatgpt.com' THEN 'chatgpt' ELSE ai_engine END AS entry_ai,
       CASE WHEN entry_source = 'chatgpt.com' THEN 'ai_search' ELSE channel END AS entry_channel
FROM brands
