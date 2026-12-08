CREATE TABLE download_click_rollup_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  started_at INTEGER NOT NULL,
  covered_until INTEGER NOT NULL,
  last_raw_event_id INTEGER NOT NULL DEFAULT 0
);

-- Start with the deployment's receipt time, even when it falls inside a bucket.
INSERT INTO download_click_rollup_state (id, started_at, covered_until)
SELECT 1, now_ms, now_ms - now_ms % 1800000
FROM (
  SELECT CAST(strftime('%s', 'now') AS INTEGER) * 1000
    + CAST(substr(strftime('%f', 'now'), 4) AS INTEGER) AS now_ms
);

CREATE TABLE download_click_buckets (
  bucket_start INTEGER PRIMARY KEY,
  ios INTEGER NOT NULL,
  android INTEGER NOT NULL,
  web_app INTEGER NOT NULL
);
