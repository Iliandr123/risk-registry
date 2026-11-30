--liquibase formatted sql

--changeset uptime:010-risk-description-chain
ALTER TABLE risk_versions RENAME COLUMN cause TO trigger;
ALTER TABLE risk_versions RENAME COLUMN possible_event TO immediate_effect;
ALTER TABLE risk_versions RENAME COLUMN product_consequences TO user_or_product_impact;
ALTER TABLE risk_versions ADD COLUMN loss text;

UPDATE risk_proposal_submission_snapshots
SET fields = (fields - ARRAY['cause', 'possibleEvent', 'productConsequences']) || jsonb_build_object(
    'trigger', fields -> 'cause',
    'immediateEffect', fields -> 'possibleEvent',
    'userOrProductImpact', fields -> 'productConsequences',
    'loss', NULL::text
)
WHERE jsonb_exists_any(fields, ARRAY['cause', 'possibleEvent', 'productConsequences']);
