import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS usage_limit_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      instance_id TEXT NOT NULL,
      driver TEXT NOT NULL,
      window_id TEXT NOT NULL,
      window_kind TEXT NOT NULL,
      window_label TEXT NOT NULL,
      used_percent REAL NOT NULL,
      resets_at TEXT,
      window_duration_mins INTEGER,
      checked_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS usage_limit_snapshots_lookup_idx
    ON usage_limit_snapshots(instance_id, window_id, checked_at DESC)
  `;
});
