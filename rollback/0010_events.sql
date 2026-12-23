-- Undo migrations/0010_events.sql. Core tables are untouched.
-- Lost: team, admin and connector events, and settings. Item and fact history stays in
-- actions and memories, and a second apply backfills it again.
DROP TRIGGER events_actions_ai;
DROP TRIGGER events_actions_ad;
DROP TRIGGER events_memories_ai;
DROP TRIGGER events_memories_au;
DROP TRIGGER events_memories_ad;
DROP TABLE events;
DROP TABLE team_settings;
