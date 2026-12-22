-- Undo migrations/0009_team.sql. Back up first. Run this BEFORE deploying the previous
-- Worker: this version runs on both schemas, the previous one has no privacy rules.
-- No teammates yet: restores exactly the 0008 database.
-- With teammates: their facts, events, logins and agents are deleted, so they don't turn into
-- the owner's. What they finished or hold stays blocked, without receipts or addresses.
DROP TRIGGER actions_person_ai;

-- An item a teammate touched last goes back to the owner's own view of it.
UPDATE claims SET state = p.state, topic = p.topic, holder_agent = p.agent, holder_key = NULL,
                  claimed_at = NULL, expires_at = NULL, updated_at = p.updated_at, user_id = 'owner'
  FROM person_items p
 WHERE p.user_id = 'owner' AND p.target = claims.target
   AND instr(COALESCE(claims.holder_agent, claims.user_id || '/'), '/') > 0 AND claims.user_id <> 'owner'
   AND claims.state NOT IN ('done', 'claimed', 'in_progress');
DELETE FROM claims
 WHERE user_id <> 'owner' AND instr(COALESCE(holder_agent, '/'), '/') > 0 AND state NOT IN ('done', 'claimed', 'in_progress');
UPDATE claims SET topic = (SELECT p.topic FROM person_items p WHERE p.user_id = 'owner' AND p.target = claims.target)
 WHERE user_id <> 'owner';
-- contact_key stays: it is what blocks a second email to the same person.
UPDATE ledger SET receipt = NULL, contact = NULL WHERE instr(COALESCE(holder_agent, ''), '/') > 0;

UPDATE memories SET replaces_id = NULL, replaced_by = NULL WHERE user_id <> 'owner';
DELETE FROM memories WHERE user_id <> 'owner';
DELETE FROM actions  WHERE user_id <> 'owner';
DELETE FROM agent_seen WHERE agent LIKE '%/%';

DROP INDEX idx_actions_user;
DROP INDEX idx_memories_user;
ALTER TABLE actions  DROP COLUMN user_id;
ALTER TABLE claims   DROP COLUMN user_id;
ALTER TABLE memories DROP COLUMN user_id;
ALTER TABLE ledger   DROP COLUMN user_id;
DROP TABLE person_items;
DROP TABLE topic_shares;
DROP TABLE member_agents;
DROP TABLE invites;
DROP TABLE users;
