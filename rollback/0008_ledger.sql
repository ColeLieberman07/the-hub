-- Undo migrations/0008_ledger.sql. Deploy the previous Worker first.
-- Lost: receipts, steps, contacts and block reasons. Kept: every event, item and fact.
DROP TABLE ledger;
ALTER TABLE actions DROP COLUMN step;
ALTER TABLE actions DROP COLUMN receipt;
ALTER TABLE actions DROP COLUMN block_reason;
ALTER TABLE actions DROP COLUMN blocked_by_agent;
