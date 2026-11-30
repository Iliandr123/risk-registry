package uptime.app.mcp;

import java.net.URI;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Arrays;
import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ObjectNode;
import uptime.app.accounts.AccountDirectory.Member;
import uptime.app.http.ApiProblem;
import uptime.app.risks.RiskService;
import uptime.app.risks.RiskService.FirstDraftInput;

@Service
class McpDraftOperations {
    private record Accepted(byte[] fingerprint, JsonNode result) {}

    private final JdbcClient jdbc;
    private final RiskService risks;
    private final ObjectMapper json;

    McpDraftOperations(JdbcClient jdbc, RiskService risks, ObjectMapper json) {
        this.jdbc = jdbc;
        this.risks = risks;
        this.json = json;
    }

    @Transactional(isolation = Isolation.READ_COMMITTED)
    public JsonNode create(Member member, UUID operationId, FirstDraftInput input, URI publicUrl) {
        byte[] fingerprint = fingerprint(input);
        // The lock also covers keys with no stored result. Read after acquiring it to see the winner's commit.
        jdbc.sql("SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(?, 0))")
                .param("mcp-create-draft:" + member.id() + ":" + operationId).query(Integer.class).single();
        var accepted = jdbc.sql("""
                SELECT request_fingerprint, result FROM mcp_draft_operations
                WHERE author_id = ? AND operation_id = ?
                """).param(member.id()).param(operationId)
                .query((row, index) -> new Accepted(row.getBytes(1), json.readTree(row.getString(2)))).optional();
        if (accepted.isPresent()) {
            var operation = accepted.orElseThrow();
            if (!Arrays.equals(fingerprint, operation.fingerprint())) {
                throw new ApiProblem(409, "OPERATION_CONFLICT", "Идентификатор уже использован для создания другого черновика.");
            }
            return operation.result();
        }

        var draft = risks.createFirstDraft(member, input);
        ObjectNode result = json.valueToTree(draft);
        result.put("url", McpRiskTools.cardUrl(publicUrl, draft.riskId(), draft.versionId()));
        jdbc.sql("""
                INSERT INTO mcp_draft_operations (author_id, operation_id, request_fingerprint, result)
                VALUES (?, ?, ?, CAST(? AS jsonb))
                """).param(member.id()).param(operationId).param(fingerprint)
                .param(json.writeValueAsString(result)).update();
        return result;
    }

    private byte[] fingerprint(FirstDraftInput input) {
        try {
            return MessageDigest.getInstance("SHA-256").digest(json.writeValueAsBytes(input));
        } catch (NoSuchAlgorithmException exception) {
            throw new IllegalStateException(exception);
        }
    }
}
