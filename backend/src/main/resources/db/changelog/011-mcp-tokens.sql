--liquibase formatted sql

--changeset uptime:011-mcp-tokens
CREATE TABLE mcp_tokens (
    account_id uuid PRIMARY KEY REFERENCES accounts(id),
    token_hash bytea NOT NULL UNIQUE,
    expires_at timestamptz NOT NULL
);
