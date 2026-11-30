package uptime.app.accounts;

import java.time.Instant;

final class McpToken {
    private McpToken() {}

    enum State {
        ABSENT, ACTIVE, EXPIRED
    }

    record Status(State status, Instant expiresAt) {}

    record Issued(String token, Instant expiresAt) {
        @Override
        public String toString() {
            return "Issued MCP token, expiresAt=" + expiresAt;
        }
    }
}
