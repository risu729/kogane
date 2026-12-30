import type { Database } from "bun:sqlite";
import { STORE_SNAPSHOT_MEMO_SQL } from "../src/snapshot-memo";

/** What the Processor's `ensureSnapshotMemo` writes, as one transaction. */
export function storeMemo(db: Database, nowMs = 1): void {
  db.transaction(() => {
    db.run(STORE_SNAPSHOT_MEMO_SQL.dropStaleMembers);
    db.run(STORE_SNAPSHOT_MEMO_SQL.dropStaleKeys);
    db.query(STORE_SNAPSHOT_MEMO_SQL.insertKey).run(nowMs);
    db.run(STORE_SNAPSHOT_MEMO_SQL.insertMembers);
  })();
}
