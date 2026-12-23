-- The current reward buckets are the newest published claim of each slot
-- (ADR 0129, amendment 2026-12-23). The first three columns name a slot, so the
-- next slot of a programme is a seek, and so is the newest claim of a slot and
-- release. The rowid follows observed_at and settles ties. promotion_release is not first:
-- the high-water and cursor reads of one release would then prefer this index
-- and read the whole release.
CREATE INDEX reward_bucket_claims_v2_slot ON reward_bucket_claims_v2(
  program_id, holding_ref, bucket_ref, promotion_release, observed_at
);
