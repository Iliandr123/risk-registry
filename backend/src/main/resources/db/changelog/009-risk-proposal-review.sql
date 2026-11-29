--liquibase formatted sql

--changeset uptime:009-risk-proposal-review
ALTER TABLE risks
    ADD COLUMN occurrence_set_revision bigint NOT NULL DEFAULT 1 CHECK (occurrence_set_revision >= 1);

CREATE TABLE risk_proposal_response_drafts (
    version_id uuid PRIMARY KEY REFERENCES risk_versions(id),
    return_event_id bigint NOT NULL REFERENCES risk_events(id),
    response_text text NOT NULL CHECK (response_text ~ '[^[:space:]]')
);

CREATE TABLE risk_proposal_submission_snapshots (
    submit_event_id bigint PRIMARY KEY REFERENCES risk_events(id),
    fields jsonb NOT NULL CHECK (jsonb_typeof(fields) = 'object'),
    risk_group jsonb CHECK (jsonb_typeof(risk_group) = 'object'),
    occurrences jsonb NOT NULL CHECK (jsonb_typeof(occurrences) = 'array'),
    return_event_id bigint REFERENCES risk_events(id),
    response_text text CHECK (
        response_text IS NULL OR (response_text ~ '[^[:space:]]' AND return_event_id IS NOT NULL)
    )
);

CREATE TABLE risk_proposal_submission_operations (
    version_id uuid NOT NULL REFERENCES risk_versions(id),
    author_id uuid NOT NULL REFERENCES accounts(id),
    operation_id uuid NOT NULL,
    request_fingerprint bytea NOT NULL CHECK (octet_length(request_fingerprint) = 32),
    submit_event_id bigint NOT NULL UNIQUE REFERENCES risk_proposal_submission_snapshots(submit_event_id),
    result_revision bigint NOT NULL CHECK (result_revision >= 1),
    PRIMARY KEY (version_id, author_id, operation_id)
);
