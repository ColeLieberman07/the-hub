-- research:* items were logged as done when they had only been discovered.
-- done means the task was completed, so relabel them as found.
-- Event rows keep their id, agent, time, note, url and topic; only the stage label changes.
-- The "auto-claimed by log" events stay as written.
UPDATE actions SET status = 'found' WHERE target LIKE 'research:%' AND status = 'done';
UPDATE claims  SET state  = 'found' WHERE target LIKE 'research:%' AND state  = 'done';
