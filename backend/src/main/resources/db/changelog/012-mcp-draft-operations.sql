--liquibase formatted sql

--changeset uptime:012-mcp-draft-operations
CREATE TABLE mcp_draft_operations (
    author_id uuid NOT NULL REFERENCES accounts(id),
    operation_id uuid NOT NULL,
    request_fingerprint bytea NOT NULL,
    result jsonb NOT NULL,
    PRIMARY KEY (author_id, operation_id)
);
