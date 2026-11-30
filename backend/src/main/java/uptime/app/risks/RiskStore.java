package uptime.app.risks;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.LocalDate;
import java.time.OffsetDateTime;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;
import uptime.app.accounts.AccountDirectory.Participant;
import uptime.app.risks.DraftFields.RiskState;
import uptime.app.risks.RiskVersion.Status;

@Repository
class RiskStore {
    private static final String OPEN = "status IN ('DRAFT', 'IN_REVIEW', 'RETURNED')";
    private static final String SUBMITTED = """
            EXISTS (SELECT 1 FROM risk_events e WHERE e.version_id = v.id AND e.action = 'SUBMIT')
            """;
    private static final String VERSIONS = "SELECT v.*, " + SUBMITTED + " AS submitted FROM risk_versions v ";
    private static final String FIELD_VALUES = """
            :title, :trigger, :immediateEffect, :userOrProductImpact, :loss, :likelihood, :impact,
            :note, :url, :state, :reason
            """;
    private static final String FIELD_COLUMNS = """
            title, trigger, immediate_effect, user_or_product_impact, loss, likelihood, impact,
            decision_note, tracker_url, risk_state, closure_reason
            """;

    enum EventAction {
        SUBMIT, RETURN, APPROVE, WITHDRAW, UNBLOCK, CONFIRM_ASSESSMENT, ASSIGNMENT_CHANGED, ASSIGNMENT_MIGRATED,
        GROUP_CHANGED, FIELDS_UPDATED, EDIT_CLOSED_BY_MIGRATION;

        boolean isProposalAction() {
            return switch (this) {
                case SUBMIT, RETURN, APPROVE, WITHDRAW, UNBLOCK, EDIT_CLOSED_BY_MIGRATION -> true;
                default -> false;
            };
        }

        boolean isAssignment() {
            return this == ASSIGNMENT_CHANGED || this == ASSIGNMENT_MIGRATED;
        }
    }

    record Risk(UUID id, UUID publishedVersionId, LocalDate assessmentDate, LocalDate manualReviewDate,
                UUID assigneeId, long assignmentRevision, UUID groupId, long groupRevision, long occurrenceSetRevision) {
        boolean published() {
            return publishedVersionId != null;
        }
    }

    record PublishedRow(RiskVersion version, LocalDate assessmentDate, LocalDate manualReviewDate, boolean hasOpenDraft,
                        Participant assignee, RiskGroup group) {}

    record ReviewRow(RiskVersion version, boolean published, RiskGroup group) {}

    record OpenProposalRow(RiskVersion version, long occurrenceSetRevision) {}

    record Event(long id, UUID versionId, UUID actorId, EventAction action, OffsetDateTime occurredAt, String comment,
                 UUID previousAssigneeId, UUID newAssigneeId, boolean firstPublicationWithGroupHistory,
                 String initialGroupName, String previousGroupName, String newGroupName, UUID previousVersionId,
                 LocalDate previousManualReviewDate, LocalDate newManualReviewDate) {}

    private final JdbcClient jdbc;

    RiskStore(JdbcClient jdbc) {
        this.jdbc = jdbc;
    }

    void insertRisk(UUID id) {
        jdbc.sql("INSERT INTO risks (id) VALUES (?)").param(id).update();
    }

    Optional<Risk> risk(UUID id, boolean lock) {
        String select = """
                SELECT id, published_version_id, assessment_date, manual_review_date,
                       assignee_id, assignment_revision, group_id, group_revision, occurrence_set_revision
                FROM risks WHERE id = ?
                """;
        return jdbc.sql(lock ? select + " FOR UPDATE" : select).param(id).query((row, index) ->
                new Risk(uuid(row, "id"), uuid(row, "published_version_id"),
                        row.getObject("assessment_date", LocalDate.class),
                        row.getObject("manual_review_date", LocalDate.class),
                        uuid(row, "assignee_id"), row.getLong("assignment_revision"),
                        uuid(row, "group_id"), row.getLong("group_revision"), row.getLong("occurrence_set_revision"))).optional();
    }

    long incrementOccurrenceSetRevision(UUID riskId) {
        return jdbc.sql("""
                UPDATE risks SET occurrence_set_revision = occurrence_set_revision + 1
                WHERE id = ? RETURNING occurrence_set_revision
                """).param(riskId).query(Long.class).single();
    }

    RiskVersion insertDraft(UUID riskId, UUID authorId, DraftFields fields, UUID proposedGroupId) {
        UUID id = UUID.randomUUID();
        bindFields(jdbc.sql("INSERT INTO risk_versions (id, risk_id, author_id, status, proposed_group_id, "
                        + FIELD_COLUMNS + ") VALUES (:id, :risk, :author, 'DRAFT', :groupId, " + FIELD_VALUES + ")"), fields)
                .param("id", id).param("risk", riskId).param("author", authorId).param("groupId", proposedGroupId).update();
        return new RiskVersion(riskId, id, authorId, 1, Status.DRAFT, fields, null, false, proposedGroupId);
    }

    Optional<RiskVersion> version(UUID riskId, UUID versionId) {
        return jdbc.sql(VERSIONS + "WHERE v.risk_id = ? AND v.id = ?")
                .param(riskId).param(versionId).query(RiskStore::version).optional();
    }

    Optional<RiskVersion> draft(UUID riskId) {
        return jdbc.sql(VERSIONS + "WHERE v.risk_id = ? AND " + OPEN)
                .param(riskId).query(RiskStore::version).optional();
    }

    List<RiskVersion> versions(UUID riskId) {
        return jdbc.sql(VERSIONS + "WHERE v.risk_id = ?")
                .param(riskId).query(RiskStore::version).list();
    }

    List<RiskVersion> proposals(UUID authorId) {
        return jdbc.sql(VERSIONS + "WHERE v.author_id = ? AND v.status <> 'APPROVED' ORDER BY v.risk_id, v.id")
                .param(authorId).query(RiskStore::version).list();
    }

    List<OpenProposalRow> firstProposalsPage(UUID authorId, UUID groupId, UUID after, int limit) {
        return jdbc.sql("""
                SELECT v.*, r.occurrence_set_revision, v.status <> 'DRAFT' AS submitted
                FROM risk_versions v JOIN risks r ON r.id = v.risk_id
                WHERE r.published_version_id IS NULL AND v.author_id = :authorId AND
                """ + OPEN + """
                  AND v.proposed_group_id IS NOT DISTINCT FROM :groupId::uuid
                  AND (:after::uuid IS NULL OR r.id > :after)
                ORDER BY r.id LIMIT :limit
                """).param("authorId", authorId).param("groupId", groupId).param("after", after).param("limit", limit)
                .query((row, index) -> new OpenProposalRow(version(row, index), row.getLong("occurrence_set_revision")))
                .list();
    }

    List<RiskVersion> activeSnapshotsPage(UUID groupId, UUID after, int limit) {
        return jdbc.sql("""
                SELECT v.*, true AS submitted
                FROM risks r JOIN risk_versions v ON (v.risk_id, v.id) = (r.id, r.published_version_id)
                WHERE v.risk_state = 'ACTIVE' AND r.group_id IS NOT DISTINCT FROM :groupId::uuid
                  AND (:after::uuid IS NULL OR r.id > :after)
                ORDER BY r.id LIMIT :limit
                """).param("groupId", groupId).param("after", after).param("limit", limit)
                .query(RiskStore::version).list();
    }

    List<ReviewRow> reviewQueue() {
        return jdbc.sql("""
                SELECT v.*, true AS submitted, r.published_version_id IS NOT NULL AS published,
                       g.id AS group_id, g.name AS group_name
                FROM risk_versions v JOIN risks r ON r.id = v.risk_id
                LEFT JOIN risk_groups g ON g.id = CASE WHEN r.published_version_id IS NULL
                                                       THEN v.proposed_group_id ELSE r.group_id END
                WHERE v.status = 'IN_REVIEW'
                ORDER BY v.risk_id
                """).query((row, index) -> new ReviewRow(version(row, index), row.getBoolean("published"), group(row)))
                .list();
    }

    List<PublishedRow> published(boolean archive, UUID groupId, boolean ungrouped) {
        return jdbc.sql("""
                SELECT v.*, true AS submitted, r.assessment_date, r.manual_review_date, r.assignee_id,
                       a.display_name AS assignee_name, a.active AS assignee_active,
                       r.group_id, g.name AS group_name,
                       EXISTS (SELECT 1 FROM risk_versions d WHERE d.risk_id = r.id AND
                """ + OPEN + """
                       ) AS has_open_draft
                FROM risks r JOIN risk_versions v ON (v.risk_id, v.id) = (r.id, r.published_version_id)
                LEFT JOIN accounts a ON a.id = r.assignee_id
                LEFT JOIN risk_groups g ON g.id = r.group_id
                WHERE (v.risk_state <> 'ACTIVE') = :archive
                    AND (:groupId::uuid IS NULL OR r.group_id = :groupId)
                    AND (NOT :ungrouped OR r.group_id IS NULL)
                """).param("archive", archive).param("groupId", groupId).param("ungrouped", ungrouped)
                .query((row, index) -> {
                    UUID assigneeId = uuid(row, "assignee_id");
                    Participant assignee = assigneeId == null ? null : new Participant(
                            assigneeId, row.getString("assignee_name"), row.getBoolean("assignee_active"));
                    return new PublishedRow(version(row, index), row.getObject("assessment_date", LocalDate.class),
                            row.getObject("manual_review_date", LocalDate.class),
                            row.getBoolean("has_open_draft"), assignee, group(row));
                }).list();
    }

    private static RiskGroup group(ResultSet row) throws SQLException {
        UUID groupId = uuid(row, "group_id");
        return groupId == null ? null : new RiskGroup(groupId, row.getString("group_name"));
    }

    UUID firstApprovedAuthor(UUID riskId) {
        return jdbc.sql("""
                SELECT v.author_id
                FROM risk_events e JOIN risk_versions v ON (v.risk_id, v.id) = (e.risk_id, e.version_id)
                WHERE e.risk_id = ? AND e.action = 'APPROVE'
                ORDER BY e.id LIMIT 1
                """).param(riskId).query(UUID.class).single();
    }

    RiskVersion save(RiskVersion version, DraftFields fields, UUID proposedGroupId) {
        bindFields(jdbc.sql("UPDATE risk_versions SET (" + FIELD_COLUMNS + ") = (" + FIELD_VALUES
                        + "), proposed_group_id = :groupId, revision = revision + 1 WHERE id = :id"), fields)
                .param("id", version.id()).param("groupId", proposedGroupId).update();
        return new RiskVersion(version.riskId(), version.id(), version.authorId(), version.revision() + 1,
                version.status(), fields, version.historicalOwnerId(), version.submitted(), proposedGroupId);
    }

    RiskVersion transition(RiskVersion version, Status status, DraftFields fields) {
        return transition(version, status, fields, version.proposedGroupId());
    }

    RiskVersion transition(RiskVersion version, Status status, DraftFields fields, UUID proposedGroupId) {
        bindFields(jdbc.sql("UPDATE risk_versions SET (" + FIELD_COLUMNS + ") = (" + FIELD_VALUES
                        + "), status = :status, proposed_group_id = :groupId, revision = revision + 1 WHERE id = :id"), fields)
                .param("status", status.name()).param("groupId", proposedGroupId).param("id", version.id()).update();
        return new RiskVersion(version.riskId(), version.id(), version.authorId(), version.revision() + 1,
                status, fields, version.historicalOwnerId(), version.submitted() || status == Status.IN_REVIEW,
                proposedGroupId);
    }

    void publish(UUID riskId, UUID versionId, LocalDate assessmentDate, LocalDate manualReviewDate) {
        jdbc.sql("UPDATE risks SET published_version_id = ?, assessment_date = ?, manual_review_date = ? WHERE id = ?")
                .param(versionId).param(assessmentDate).param(manualReviewDate).param(riskId).update();
    }

    UUID insertPublishedEdit(Risk risk, UUID actorId, DraftFields fields, LocalDate manualReviewDate, OffsetDateTime time) {
        UUID id = UUID.randomUUID();
        bindFields(jdbc.sql("INSERT INTO risk_versions (id, risk_id, author_id, status, "
                        + FIELD_COLUMNS + ") VALUES (:id, :risk, :author, 'APPROVED', " + FIELD_VALUES + ")"), fields)
                .param("id", id).param("risk", risk.id()).param("author", actorId).update();
        jdbc.sql("""
                INSERT INTO risk_events (risk_id, version_id, actor_id, action, occurred_at, previous_version_id,
                                         previous_manual_review_date, new_manual_review_date)
                VALUES (?, ?, ?, 'FIELDS_UPDATED', ?, ?, ?, ?)
                """).param(risk.id()).param(id).param(actorId).param(time).param(risk.publishedVersionId())
                .param(risk.manualReviewDate()).param(manualReviewDate).update();
        return id;
    }

    void confirmAssessment(Risk risk, UUID actorId, OffsetDateTime time) {
        jdbc.sql("UPDATE risks SET assessment_date = ?, manual_review_date = NULL WHERE id = ?")
                .param(time.toLocalDate()).param(risk.id()).update();
        jdbc.sql("""
                INSERT INTO risk_events (risk_id, version_id, actor_id, action, occurred_at, previous_manual_review_date)
                VALUES (?, ?, ?, 'CONFIRM_ASSESSMENT', ?, ?)
                """).param(risk.id()).param(risk.publishedVersionId()).param(actorId).param(time)
                .param(risk.manualReviewDate()).update();
    }

    void publishFirst(RiskVersion version, UUID actorId, OffsetDateTime time, String comment, String initialGroupName) {
        jdbc.sql("UPDATE risks SET published_version_id = ?, assessment_date = ?, group_id = ? WHERE id = ?")
                .param(version.id()).param(time.toLocalDate()).param(version.proposedGroupId()).param(version.riskId())
                .update();
        jdbc.sql("""
                INSERT INTO risk_events (risk_id, version_id, actor_id, action, occurred_at, comment,
                                         first_publication_with_group_history, initial_group_name)
                VALUES (?, ?, ?, 'APPROVE', ?, ?, true, ?)
                """).param(version.riskId()).param(version.id()).param(actorId).param(time).param(comment)
                .param(initialGroupName).update();
    }

    long append(UUID riskId, UUID versionId, UUID actorId, EventAction action, OffsetDateTime time, String comment) {
        return jdbc.sql("""
                INSERT INTO risk_events (risk_id, version_id, actor_id, action, occurred_at, comment)
                VALUES (?, ?, ?, ?, ?, ?) RETURNING id
                """).param(riskId).param(versionId).param(actorId).param(action.name()).param(time).param(comment)
                .query(Long.class).single();
    }

    void changeAssignment(Risk risk, UUID assigneeId, UUID actorId, OffsetDateTime time) {
        jdbc.sql("UPDATE risks SET assignee_id = ?, assignment_revision = assignment_revision + 1 WHERE id = ?")
                .param(assigneeId).param(risk.id()).update();
        jdbc.sql("""
                INSERT INTO risk_events (risk_id, version_id, actor_id, action, occurred_at,
                                         previous_assignee_id, new_assignee_id)
                VALUES (?, ?, ?, 'ASSIGNMENT_CHANGED', ?, ?, ?)
                """).param(risk.id()).param(risk.publishedVersionId()).param(actorId).param(time)
                .param(risk.assigneeId()).param(assigneeId).update();
    }

    void changeGroup(Risk risk, UUID groupId, UUID actorId, OffsetDateTime time, String previousName, String newName) {
        jdbc.sql("UPDATE risks SET group_id = ?, group_revision = group_revision + 1 WHERE id = ?")
                .param(groupId).param(risk.id()).update();
        jdbc.sql("""
                INSERT INTO risk_events (risk_id, version_id, actor_id, action, occurred_at,
                                         previous_group_name, new_group_name)
                VALUES (?, ?, ?, 'GROUP_CHANGED', ?, ?, ?)
                """).param(risk.id()).param(risk.publishedVersionId()).param(actorId).param(time)
                .param(previousName).param(newName).update();
    }

    List<Event> events(UUID riskId) {
        return jdbc.sql("SELECT * FROM risk_events WHERE risk_id = ? ORDER BY id")
                .param(riskId).query((row, index) -> new Event(row.getLong("id"), uuid(row, "version_id"), uuid(row, "actor_id"),
                        EventAction.valueOf(row.getString("action")), row.getObject("occurred_at", OffsetDateTime.class),
                        row.getString("comment"), uuid(row, "previous_assignee_id"), uuid(row, "new_assignee_id"),
                        row.getBoolean("first_publication_with_group_history"), row.getString("initial_group_name"),
                        row.getString("previous_group_name"), row.getString("new_group_name"),
                        uuid(row, "previous_version_id"), row.getObject("previous_manual_review_date", LocalDate.class),
                        row.getObject("new_manual_review_date", LocalDate.class))).list();
    }

    private static JdbcClient.StatementSpec bindFields(JdbcClient.StatementSpec query, DraftFields fields) {
        return query.param("title", fields.title()).param("trigger", fields.trigger())
                .param("immediateEffect", fields.immediateEffect()).param("userOrProductImpact", fields.userOrProductImpact())
                .param("loss", fields.loss())
                .param("likelihood", fields.likelihood()).param("impact", fields.impact())
                .param("note", fields.decisionNote()).param("url", fields.trackerUrl())
                .param("state", fields.riskState().name()).param("reason", fields.closureReason());
    }

    private static RiskVersion version(ResultSet row, int index) throws SQLException {
        var fields = new DraftFields(row.getString("title"), row.getString("trigger"), row.getString("immediate_effect"),
                row.getString("user_or_product_impact"), row.getString("loss"), row.getObject("likelihood", Integer.class),
                row.getObject("impact", Integer.class), row.getString("decision_note"), row.getString("tracker_url"),
                RiskState.valueOf(row.getString("risk_state")), row.getString("closure_reason"));
        return new RiskVersion(uuid(row, "risk_id"), uuid(row, "id"), uuid(row, "author_id"),
                row.getLong("revision"), Status.valueOf(row.getString("status")), fields, uuid(row, "owner_id"),
                row.getBoolean("submitted"), uuid(row, "proposed_group_id"));
    }

    private static UUID uuid(ResultSet row, String column) throws SQLException {
        return row.getObject(column, UUID.class);
    }
}
