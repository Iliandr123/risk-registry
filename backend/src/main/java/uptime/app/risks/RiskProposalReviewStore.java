package uptime.app.risks;

import java.time.OffsetDateTime;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.ObjectMapper;
import uptime.app.risks.RiskProposalReview.Reply;
import uptime.app.risks.RiskProposalReview.Snapshot;
import uptime.app.risks.RiskProposalReview.Submission;
import uptime.app.risks.RiskResponses.Identity;
import uptime.app.risks.RiskVersion.Status;

@Repository
class RiskProposalReviewStore {
    record ResponseDraft(long returnEventId, String text) {}
    record Operation(byte[] fingerprint, Submission result) {}

    private final JdbcClient jdbc;
    private final ObjectMapper json;

    RiskProposalReviewStore(JdbcClient jdbc, ObjectMapper json) {
        this.jdbc = jdbc;
        this.json = json;
    }

    Optional<ResponseDraft> responseDraft(UUID versionId) {
        return jdbc.sql("SELECT return_event_id, response_text FROM risk_proposal_response_drafts WHERE version_id = ?")
                .param(versionId).query((row, index) -> new ResponseDraft(row.getLong(1), row.getString(2))).optional();
    }

    long latestReturn(UUID versionId) {
        return jdbc.sql("SELECT id FROM risk_events WHERE version_id = ? AND action = 'RETURN' ORDER BY id DESC LIMIT 1")
                .param(versionId).query(Long.class).single();
    }

    void saveResponse(UUID versionId, ResponseDraft response) {
        if (response == null) {
            jdbc.sql("DELETE FROM risk_proposal_response_drafts WHERE version_id = ?").param(versionId).update();
        } else {
            jdbc.sql("""
                    INSERT INTO risk_proposal_response_drafts (version_id, return_event_id, response_text) VALUES (?, ?, ?)
                    ON CONFLICT (version_id) DO UPDATE
                    SET return_event_id = EXCLUDED.return_event_id, response_text = EXCLUDED.response_text
                    """).param(versionId).param(response.returnEventId()).param(response.text()).update();
        }
    }

    void insertSnapshot(long eventId, Snapshot snapshot, ResponseDraft response) {
        jdbc.sql("""
                INSERT INTO risk_proposal_submission_snapshots
                    (submit_event_id, fields, risk_group, occurrences, return_event_id, response_text)
                VALUES (?, ?::jsonb, ?::jsonb, ?::jsonb, ?, ?)
                """).param(eventId).param(json.writeValueAsString(snapshot.fields()))
                .param(snapshot.group() == null ? null : json.writeValueAsString(snapshot.group()))
                .param(json.writeValueAsString(snapshot.occurrences()))
                .param(response == null ? null : response.returnEventId())
                .param(response == null ? null : response.text()).update();
    }

    Optional<Snapshot> snapshot(long eventId) {
        return jdbc.sql("""
                SELECT fields, risk_group, occurrences FROM risk_proposal_submission_snapshots WHERE submit_event_id = ?
                """).param(eventId).query((row, index) -> {
                    String group = row.getString("risk_group");
                    return new Snapshot(Long.toString(eventId), json.readTree(row.getString("fields")),
                            group == null ? null : json.readValue(group, RiskGroup.class),
                            json.readValue(row.getString("occurrences"), new TypeReference<List<RiskOccurrence>>() {}));
                }).optional();
    }

    record SubmittedReply(long eventId, Reply reply) {}

    List<SubmittedReply> replies(UUID versionId) {
        return jdbc.sql("""
                SELECT s.submit_event_id, s.return_event_id, s.response_text
                FROM risk_proposal_submission_snapshots s JOIN risk_events e ON e.id = s.submit_event_id
                WHERE e.version_id = ? AND s.response_text IS NOT NULL
                """).param(versionId).query((row, index) -> new SubmittedReply(row.getLong(1),
                        new Reply(row.getString(2), row.getString(3)))).list();
    }

    Optional<Operation> operation(UUID riskId, UUID versionId, UUID authorId, UUID operationId) {
        return jdbc.sql("""
                SELECT o.request_fingerprint, o.result_revision, e.occurred_at
                FROM risk_proposal_submission_operations o JOIN risk_events e ON e.id = o.submit_event_id
                WHERE e.risk_id = ? AND o.version_id = ? AND o.author_id = ? AND o.operation_id = ?
                """).param(riskId).param(versionId).param(authorId).param(operationId)
                .query((row, index) -> new Operation(row.getBytes(1),
                        new Submission(new Identity(riskId, versionId, row.getLong(2), Status.IN_REVIEW),
                                operationId, row.getObject(3, OffsetDateTime.class)))).optional();
    }

    void insertOperation(RiskVersion version, UUID operationId, byte[] fingerprint, long eventId) {
        jdbc.sql("""
                INSERT INTO risk_proposal_submission_operations
                    (version_id, author_id, operation_id, request_fingerprint, submit_event_id, result_revision)
                VALUES (?, ?, ?, ?, ?, ?)
                """).param(version.id()).param(version.authorId()).param(operationId)
                .param(fingerprint).param(eventId).param(version.revision()).update();
    }
}
