-- Undo migrations/0011_connectors.sql. No other table is touched.
-- Lost: approvals, picked records, waiting and past writes, and the connector's switches.
-- What was already written to the CRM stays there.
DROP TABLE connector_contacts;
DROP TABLE connector_writes;
DROP TABLE connector_state;
DELETE FROM team_settings WHERE key LIKE 'connector.salesforce%';
