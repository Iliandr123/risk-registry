package uptime.app.risks;

import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.text.Collator;
import java.time.LocalDate;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.util.Arrays;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.TreeMap;
import java.util.UUID;
import java.util.function.Function;
import java.util.stream.Collectors;
import java.util.stream.Stream;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.NullNode;
import tools.jackson.databind.node.StringNode;
import uptime.app.accounts.AccountDirectory;
import uptime.app.accounts.AccountDirectory.Member;
import uptime.app.http.ApiProblem;
import uptime.app.risks.DraftFields.RiskState;
import uptime.app.risks.RiskOccurrence.Content;
import uptime.app.risks.RiskOccurrence.Cursor;
import uptime.app.risks.RiskProposalReview.Details;
import uptime.app.risks.RiskProposalReview.OccurrenceSet;
import uptime.app.risks.RiskProposalReview.OccurrenceSetVersion;
import uptime.app.risks.RiskProposalReview.OccurrenceWrite;
import uptime.app.risks.RiskProposalReview.ReviewEvent;
import uptime.app.risks.RiskProposalReview.ReviewFields;
import uptime.app.risks.RiskProposalReview.Submission;
import uptime.app.risks.RiskProposalReviewStore.ResponseDraft;
import uptime.app.risks.RiskResponses.Assessment;
import uptime.app.risks.RiskResponses.AssessmentConfirmedEvent;
import uptime.app.risks.RiskResponses.AssignmentEvent;
import uptime.app.risks.RiskResponses.Category;
import uptime.app.risks.RiskResponses.Event;
import uptime.app.risks.RiskResponses.FieldChange;
import uptime.app.risks.RiskResponses.FieldsUpdatedEvent;
import uptime.app.risks.RiskResponses.FirstProposalFields;
import uptime.app.risks.RiskResponses.FirstPublicationEvent;
import uptime.app.risks.RiskResponses.GroupEvent;
import uptime.app.risks.RiskResponses.HistoricalSnapshot;
import uptime.app.risks.RiskResponses.History;
import uptime.app.risks.RiskResponses.Identity;
import uptime.app.risks.RiskResponses.Listing;
import uptime.app.risks.RiskResponses.Participant;
import uptime.app.risks.RiskResponses.Priority;
import uptime.app.risks.RiskResponses.Proposal;
import uptime.app.risks.RiskResponses.ProposalFields;
import uptime.app.risks.RiskResponses.ProposalKind;
import uptime.app.risks.RiskResponses.Published;
import uptime.app.risks.RiskResponses.ReviewQueueItem;
import uptime.app.risks.RiskResponses.Snapshot;
import uptime.app.risks.RiskResponses.Summary;
import uptime.app.risks.RiskResponses.Unblock;
import uptime.app.risks.RiskResponses.WorkflowEvent;
import uptime.app.risks.RiskStore.EventAction;
import uptime.app.risks.RiskStore.Risk;
import uptime.app.risks.RiskVersion.Status;

@Service
@Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
public class RiskService {
    private static final int OCCURRENCE_PAGE_SIZE = 20;
    private final RiskStore store;
    private final RiskOccurrenceStore occurrenceStore;
    private final RiskGroupStore groups;
    private final AccountDirectory accounts;
    private final RiskCalendar calendar;
    private final RiskProposalReviewStore reviewStore;
    private final ObjectMapper json;

    record ManualReviewDateEdit(LocalDate expected, LocalDate value) {}

    public record FirstDraftInput(UUID groupId, DraftFields fields) {
        public static FirstDraftInput parse(UUID groupId, JsonNode fields) {
            if (fields.has("groupId") || fields.has("riskState") || fields.has("closureReason")) {
                throw ApiProblem.invalidRequest();
            }
            return new FirstDraftInput(groupId, DraftFields.initial().merge(fields));
        }
    }

    public record CreatedDraft(UUID riskId, UUID versionId, long revision, long occurrenceSetRevision, String status) {}

    RiskService(RiskStore store, RiskOccurrenceStore occurrenceStore, RiskGroupStore groups, AccountDirectory accounts,
                RiskCalendar calendar, RiskProposalReviewStore reviewStore, ObjectMapper json) {
        this.store = store;
        this.occurrenceStore = occurrenceStore;
        this.groups = groups;
        this.accounts = accounts;
        this.calendar = calendar;
        this.reviewStore = reviewStore;
        this.json = json;
    }

    Listing<?> list(Member member, String view, String query, UUID assigneeId, boolean needsAssignment,
                    Category category, UUID groupId, boolean ungrouped, boolean reviewRequired) {
        return switch (view) {
            case "active", "archive" -> new Listing<>(view,
                    summaries(view.equals("archive"), query, assigneeId, needsAssignment, category, groupId, ungrouped,
                            reviewRequired));
            case "mine" -> new Listing<>(view, proposals(member.id()));
            case "review" -> {
                requireReviewer(member);
                yield new Listing<>(view, store.reviewQueue().stream()
                        .map(row -> new ReviewQueueItem(proposal(row.version(), row.published()), row.group()))
                        .toList());
            }
            default -> throw ApiProblem.invalidRequest();
        };
    }

    Published published(Member member, UUID id) {
        return published(member, risk(id, false));
    }

    @Transactional
    Published updatePublished(Member member, UUID id, UUID expectedSnapshot, JsonNode input,
                              ManualReviewDateEdit reviewDate) {
        Risk risk = risk(id, true);
        requirePublished(risk);
        if (!member.reviewer() && !member.admin() && !member.id().equals(risk.assigneeId())) {
            throw ApiProblem.forbidden();
        }
        DraftFields previous = requireActiveSnapshot(risk, expectedSnapshot).fields();
        LocalDate previousDate = risk.manualReviewDate();
        if (reviewDate != null) {
            requireTransition(Objects.equals(previousDate, reviewDate.expected()));
        }
        LocalDate manualDate = reviewDate == null ? previousDate : reviewDate.value();
        boolean dateChanged = !Objects.equals(previousDate, manualDate);
        var now = calendar.now();
        LocalDate today = now.toLocalDate();
        if (dateChanged && manualDate != null && manualDate.isBefore(today)) {
            throw ApiProblem.invalidRequest();
        }
        DraftFields fields = previous.mergePublished(input);
        if (fields.changesFrom(previous).isEmpty() && !dateChanged) {
            return published(member, risk);
        }
        UUID updatedId = store.insertPublishedEdit(risk, member.id(), fields, manualDate, now);
        store.publish(id, updatedId, Assessment.dateAfterEdit(risk.assessmentDate(), today, previous, fields), manualDate);
        return published(member, risk(id, false));
    }

    RiskOccurrence.Page occurrences(UUID id, String encodedCursor) {
        return occurrences(id, encodedCursor, false);
    }

    RiskOccurrence.Page occurrences(UUID id, String encodedCursor, boolean activeOnly) {
        Risk risk = risk(id, false);
        requirePublished(risk);
        if (activeOnly && version(risk, risk.publishedVersionId()).fields().riskState() != RiskState.ACTIVE) {
            throw ApiProblem.notFound();
        }
        Cursor cursor = encodedCursor == null ? null : Cursor.decode(id, encodedCursor);
        var items = occurrenceStore.page(id, cursor, OCCURRENCE_PAGE_SIZE + 1);
        if (items.size() <= OCCURRENCE_PAGE_SIZE) {
            return new RiskOccurrence.Page(items, null);
        }
        var page = items.subList(0, OCCURRENCE_PAGE_SIZE);
        var last = page.getLast();
        return new RiskOccurrence.Page(page, new Cursor(id, last.createdAt(), last.id()).encode());
    }

    @Transactional
    RiskOccurrence createOccurrence(Member member, UUID id, Content content) {
        Risk risk = risk(id, true);
        requireActiveSnapshot(risk, risk.publishedVersionId());
        RiskOccurrence occurrence = occurrenceStore.insert(id, member.id(), content);
        store.incrementOccurrenceSetRevision(id);
        return occurrence;
    }

    @Transactional
    RiskOccurrence updateOccurrence(Member member, UUID id, UUID occurrenceId, long revision, Content content) {
        requireOccurrenceChange(member, id, occurrenceId, revision);
        RiskOccurrence occurrence = occurrenceStore.update(id, occurrenceId, content);
        store.incrementOccurrenceSetRevision(id);
        return occurrence;
    }

    @Transactional
    void deleteOccurrence(Member member, UUID id, UUID occurrenceId, long revision) {
        requireOccurrenceChange(member, id, occurrenceId, revision);
        occurrenceStore.delete(id, occurrenceId);
        store.incrementOccurrenceSetRevision(id);
    }

    private void requireOccurrenceChange(Member member, UUID id, UUID occurrenceId, long revision) {
        Risk risk = risk(id, true);
        requirePublished(risk);
        RiskOccurrence occurrence = occurrenceStore.find(id, occurrenceId).orElseThrow(ApiProblem::notFound);
        if (!occurrence.author().id().equals(member.id()) && !member.reviewer() && !member.admin()) {
            throw ApiProblem.forbidden();
        }
        requireActiveSnapshot(risk, risk.publishedVersionId());
        requireTransition(occurrence.revision() == revision);
    }

    OccurrenceSet proposalOccurrences(Member member, UUID id, UUID versionId) {
        Risk risk = risk(id, false);
        requireEditableFirst(member, risk, versionId);
        return new OccurrenceSet(risk.occurrenceSetRevision(), occurrenceStore.all(id));
    }

    @Transactional
    OccurrenceWrite createProposalOccurrence(Member member, UUID id, UUID versionId, Content content) {
        requireEditableFirst(member, risk(id, true), versionId);
        RiskOccurrence occurrence = occurrenceStore.insert(id, member.id(), content);
        return new OccurrenceWrite(store.incrementOccurrenceSetRevision(id), occurrence);
    }

    @Transactional
    OccurrenceWrite updateProposalOccurrence(Member member, UUID id, UUID versionId, UUID occurrenceId,
                                             long revision, Content content) {
        requireEditableFirst(member, risk(id, true), versionId);
        checkOccurrenceRevision(id, occurrenceId, revision);
        RiskOccurrence occurrence = occurrenceStore.update(id, occurrenceId, content);
        return new OccurrenceWrite(store.incrementOccurrenceSetRevision(id), occurrence);
    }

    @Transactional
    OccurrenceSetVersion deleteProposalOccurrence(Member member, UUID id, UUID versionId, UUID occurrenceId,
                                                   long revision) {
        requireEditableFirst(member, risk(id, true), versionId);
        checkOccurrenceRevision(id, occurrenceId, revision);
        occurrenceStore.delete(id, occurrenceId);
        return new OccurrenceSetVersion(store.incrementOccurrenceSetRevision(id));
    }

    private void requireEditableFirst(Member member, Risk risk, UUID versionId) {
        RiskVersion version = version(risk, versionId);
        if (!version.ownedBy(member)) {
            throw ApiProblem.notFound();
        }
        requireTransition(version.editable() && !risk.published());
    }

    private void checkOccurrenceRevision(UUID id, UUID occurrenceId, long revision) {
        RiskOccurrence occurrence = occurrenceStore.find(id, occurrenceId).orElseThrow(ApiProblem::notFound);
        if (occurrence.revision() != revision) {
            throw new ApiProblem(409, "OCCURRENCE_REVISION_CONFLICT", "Случай изменился. Обновите список.");
        }
    }

    Proposal draft(Member member, UUID id) {
        RiskVersion draft = store.draft(id).filter(version -> version.visibleTo(member))
                .orElseThrow(ApiProblem::notFound);
        boolean published = risk(id, false).published();
        if (draft.status() != Status.RETURNED || draft.ownedBy(member)) {
            return proposal(draft, published);
        }
        var lastSubmit = store.events(id).stream()
                .filter(event -> event.versionId().equals(draft.id()) && event.action() == EventAction.SUBMIT)
                .reduce((previous, current) -> current).orElseThrow(ApiProblem::notFound);
        var snapshot = reviewStore.snapshot(lastSubmit.id()).orElseThrow(ApiProblem::notFound);
        DraftFields fields = published ? draft.fields().mergeCompletion(snapshot.fields())
                : DraftFields.initial().merge(snapshot.fields());
        ProposalFields visibleFields = published ? fields
                : new FirstProposalFields(fields, snapshot.group() == null ? null : snapshot.group().id());
        return new Proposal(id, draft.id(), draft.revision(), draft.status(),
                published ? ProposalKind.EDIT : ProposalKind.FIRST, participant(draft.authorId()), visibleFields);
    }

    Details proposalDetails(Member member, UUID id, UUID versionId) {
        Risk risk = risk(id, false);
        RiskVersion version = version(risk, versionId);
        if (!version.visibleTo(member)) {
            throw ApiProblem.notFound();
        }
        var allEvents = store.events(id);
        var events = allEvents.stream().filter(event -> event.versionId().equals(versionId))
                .filter(event -> event.action().isProposalAction()).toList();
        if (version.status() == Status.APPROVED && events.stream().noneMatch(event -> event.action() == EventAction.APPROVE)) {
            throw ApiProblem.notFound();
        }
        boolean first = !risk.published() || allEvents.stream().filter(event -> event.action() == EventAction.APPROVE)
                .findFirst().orElseThrow().versionId().equals(versionId);
        boolean editable = version.ownedBy(member) && version.editable();
        var editableFields = editable ? proposal(version, !first).fields() : null;
        JsonNode responseDraft = editable && version.status() == Status.RETURNED
                ? reviewStore.responseDraft(versionId).<JsonNode>map(draft -> StringNode.valueOf(draft.text()))
                        .orElse(NullNode.getInstance())
                : null;
        var replies = reviewStore.replies(versionId).stream().collect(Collectors.toMap(
                RiskProposalReviewStore.SubmittedReply::eventId, RiskProposalReviewStore.SubmittedReply::reply));
        var submissions = events.stream().filter(event -> event.action() == EventAction.SUBMIT).toList();
        var latest = submissions.isEmpty() ? null : reviewStore.snapshot(submissions.getLast().id()).orElse(null);
        var reviewFields = first && version.status() == Status.IN_REVIEW && latest == null && member.reviewer()
                ? new ReviewFields(version.fields()) : null;
        var previous = submissions.size() < 2 ? null
                : reviewStore.snapshot(submissions.get(submissions.size() - 2).id()).orElse(null);
        return new Details(new Identity(version), first ? ProposalKind.FIRST : ProposalKind.EDIT,
                participant(version.authorId()), editableFields, reviewFields, responseDraft, events.stream()
                        .map(event -> new ReviewEvent(Long.toString(event.id()), participant(event.actorId()),
                                event.action(), event.occurredAt(), event.comment(), replies.get(event.id())))
                        .toList(), latest, RiskProposalReview.compare(previous, latest));
    }

    History history(Member member, UUID id) {
        Risk risk = risk(id, false);
        var versions = store.versions(id).stream().collect(Collectors.toMap(RiskVersion::id, Function.identity()));
        if (!risk.published() && versions.values().stream().noneMatch(version -> version.visibleTo(member))) {
            throw ApiProblem.notFound();
        }
        var events = store.events(id);
        var snapshots = events.stream()
                .filter(event -> event.action() == EventAction.APPROVE || event.action() == EventAction.FIELDS_UPDATED)
                .map(event -> versions.get(event.versionId()))
                .map(version -> new HistoricalSnapshot(snapshot(version), account(version.historicalOwnerId())))
                .toList();
        var visibleEvents = events.stream()
                .filter(event -> event.action() == EventAction.APPROVE || event.action() == EventAction.CONFIRM_ASSESSMENT
                        || event.action().isAssignment() || event.action() == EventAction.GROUP_CHANGED
                        || event.action() == EventAction.FIELDS_UPDATED
                        || versions.get(event.versionId()).visibleTo(member))
                .toList();
        var closedProposals = visibleEvents.stream()
                .filter(event -> event.action() == EventAction.EDIT_CLOSED_BY_MIGRATION)
                .map(event -> proposal(versions.get(event.versionId()), risk.published()))
                .toList();
        return new History(id, snapshots, visibleEvents.stream().map(event -> historyEvent(event, versions)).toList(),
                closedProposals);
    }

    @Transactional
    Proposal create(Member member, JsonNode input) {
        DraftFields fields = DraftFields.initial().merge(input);
        UUID groupId = proposalGroup(input, null);
        return proposal(insertFirstDraft(member, fields, groupId), false);
    }

    @Transactional
    public CreatedDraft createFirstDraft(Member member, FirstDraftInput input) {
        requireGroup(input.groupId());
        RiskVersion version = insertFirstDraft(member, input.fields(), input.groupId());
        return new CreatedDraft(version.riskId(), version.id(), version.revision(),
                risk(version.riskId(), false).occurrenceSetRevision(), version.status().name());
    }

    private RiskVersion insertFirstDraft(Member member, DraftFields fields, UUID groupId) {
        UUID riskId = UUID.randomUUID();
        store.insertRisk(riskId);
        return store.insertDraft(riskId, member.id(), fields, groupId);
    }

    @Transactional
    Proposal open(Member member, UUID id, UUID expectedSnapshot, DraftFields completion) {
        Risk risk = risk(id, true);
        RiskVersion current = requireActiveSnapshot(risk, expectedSnapshot);
        if (store.draft(id).isPresent()) {
            throw conflict();
        }
        DraftFields fields = current.fields().withCompletion(completion.riskState(), completion.closureReason());
        return proposal(store.insertDraft(id, member.id(), fields, null), risk.published());
    }

    @Transactional
    Proposal save(Member member, UUID id, UUID versionId, long revision, JsonNode input, JsonNode responseInput) {
        Risk risk = risk(id, true);
        RiskVersion version = version(risk, versionId);
        requireAuthor(version, member);
        checkRevision(version, revision);
        if (!version.editable()) {
            throw conflict();
        }
        DraftFields fields = risk.published() ? version.fields().mergeCompletion(input) : version.fields().merge(input);
        UUID groupId = risk.published() ? version.proposedGroupId() : proposalGroup(input, version.proposedGroupId());
        ResponseDraft current = reviewStore.responseDraft(versionId).orElse(null);
        ResponseDraft response = proposalResponse(version, responseInput, current);
        boolean responseChanged = !Objects.equals(current, response);
        if (responseChanged) {
            reviewStore.saveResponse(versionId, response);
        }
        boolean unchanged = fields.equals(version.fields()) && Objects.equals(groupId, version.proposedGroupId())
                && !responseChanged;
        return proposal(unchanged ? version : store.save(version, fields, groupId), risk.published());
    }

    private ResponseDraft proposalResponse(RiskVersion version, JsonNode input, ResponseDraft current) {
        if (input == null) {
            return current;
        }
        if (version.status() != Status.RETURNED) {
            throw ApiProblem.invalidRequest();
        }
        if (input.isNull()) {
            return null;
        }
        if (!input.isTextual() || input.asText().matches("(?U)[\\s\\uFEFF]*")
                || input.asText().indexOf(0) >= 0) {
            throw ApiProblem.invalidRequest();
        }
        return new ResponseDraft(reviewStore.latestReturn(version.id()), input.asText());
    }

    @Transactional
    Submission submit(Member member, UUID id, UUID versionId, UUID operationId, long revision,
                      Long occurrenceSetRevision, JsonNode body) {
        return submit(member, id, versionId, operationId, revision, occurrenceSetRevision, body, false);
    }

    @Transactional
    public Submission submitFirstDraft(Member member, UUID id, UUID versionId, UUID operationId, long revision,
                                       long occurrenceSetRevision) {
        var body = json.createObjectNode()
                .put("expectedRevision", revision)
                .put("expectedOccurrenceSetRevision", occurrenceSetRevision);
        body.putObject("fields");
        return submit(member, id, versionId, operationId, revision, occurrenceSetRevision, body, true);
    }

    private Submission submit(Member member, UUID id, UUID versionId, UUID operationId, long revision,
                              Long occurrenceSetRevision, JsonNode body, boolean firstDraftOnly) {
        Risk risk = risk(id, true);
        RiskVersion version = version(risk, versionId);
        requireAuthor(version, member);
        byte[] fingerprint = submissionFingerprint(body);
        var accepted = reviewStore.operation(id, versionId, member.id(), operationId);
        if (accepted.isPresent()) {
            var operation = accepted.orElseThrow();
            if (!Arrays.equals(fingerprint, operation.fingerprint())) {
                throw new ApiProblem(409, "OPERATION_CONFLICT", "Идентификатор уже использован для другой отправки.");
            }
            return operation.result();
        }
        requireTransition(firstDraftOnly ? !risk.published() && version.status() == Status.DRAFT : version.editable());
        if (version.revision() != revision) {
            throw new ApiProblem(409, "PROPOSAL_REVISION_CONFLICT", "Предложение изменилось. Обновите карточку.");
        }
        if (risk.published() == (occurrenceSetRevision != null)) {
            throw ApiProblem.invalidRequest();
        }
        if (occurrenceSetRevision != null && occurrenceSetRevision != risk.occurrenceSetRevision()) {
            throw new ApiProblem(409, "OCCURRENCE_SET_REVISION_CONFLICT", "Случаи изменились. Сверьте актуальный список.");
        }
        JsonNode input = body.get("fields");
        DraftFields fields = risk.published() ? version.fields().mergeCompletion(input) : version.fields().merge(input);
        UUID groupId = risk.published() ? null : proposalGroup(input, version.proposedGroupId());
        ResponseDraft response = proposalResponse(version, body.get("responseDraft"),
                reviewStore.responseDraft(versionId).orElse(null));
        long eventId = submitVersion(risk, version, fields, groupId, response, calendar.now(), null);
        RiskVersion submitted = version(risk, versionId);
        reviewStore.insertOperation(submitted, operationId, fingerprint, eventId);
        return submission(member, id, versionId, operationId);
    }

    Submission submission(Member member, UUID id, UUID versionId, UUID operationId) {
        return reviewStore.operation(id, versionId, member.id(), operationId)
                .orElseThrow(ApiProblem::notFound).result();
    }

    private byte[] submissionFingerprint(JsonNode body) {
        // An object with reordered keys represents the same request.
        var ordered = new TreeMap<String, Object>();
        for (String name : body.propertyNames()) {
            if (!name.equals("operationId") && !name.equals("fields")) {
                ordered.put(name, body.get(name));
            }
        }
        var fields = new TreeMap<String, JsonNode>();
        for (String name : body.get("fields").propertyNames()) {
            fields.put(name, body.get("fields").get(name));
        }
        ordered.put("fields", fields);
        try {
            return MessageDigest.getInstance("SHA-256").digest(json.writeValueAsBytes(ordered));
        } catch (NoSuchAlgorithmException exception) {
            throw new IllegalStateException(exception);
        }
    }

    private long submitVersion(Risk risk, RiskVersion version, DraftFields fields, UUID groupId,
                               ResponseDraft response, OffsetDateTime now, String comment) {
        if (risk.published() || fields.riskState() != RiskState.ACTIVE) {
            fields.requireCompletion();
        }
        if (!risk.published()) {
            fields.requireComplete();
        }
        Object snapshotFields = risk.published() ? new CompletionSnapshot(fields.riskState(), fields.closureReason())
                : new FirstProposalFields(fields, groupId);
        RiskGroup group = groupId == null ? null : groups.find(groupId).orElseThrow(ApiProblem::invalidRequest);
        var occurrences = risk.published() ? List.<RiskOccurrence>of() : occurrenceStore.all(risk.id());
        store.transition(version, Status.IN_REVIEW, fields, groupId);
        long eventId = store.append(risk.id(), version.id(), version.authorId(), EventAction.SUBMIT, now, comment);
        reviewStore.insertSnapshot(eventId,
                new RiskProposalReview.Snapshot(Long.toString(eventId), json.valueToTree(snapshotFields), group, occurrences),
                response);
        if (version.status() == Status.RETURNED) {
            reviewStore.saveResponse(version.id(), null);
        }
        return eventId;
    }

    private record CompletionSnapshot(RiskState riskState, String closureReason) {}

    private UUID proposalGroup(JsonNode input, UUID previous) {
        if (!input.has("groupId")) {
            return previous;
        }
        UUID groupId = RiskController.nullableRequestId(input, "groupId");
        requireGroup(groupId);
        return groupId;
    }

    private void requireGroup(UUID groupId) {
        if (groupId != null && groups.find(groupId).isEmpty()) {
            throw ApiProblem.invalidRequest();
        }
    }
    @Transactional
    Identity act(Member member, UUID id, UUID versionId, long revision, EventAction action, String comment,
                 JsonNode reviewEdits) {
        boolean byAuthor = action == EventAction.SUBMIT || action == EventAction.WITHDRAW;
        if (!byAuthor) {
            requireReviewer(member);
        }
        // Every mutation locks the risk before reading its current version or checking a revision.
        Risk risk = risk(id, true);
        RiskVersion version = version(risk, versionId);
        if (byAuthor) {
            requireAuthor(version, member);
        } else if (!version.visibleTo(member) && !(action == EventAction.UNBLOCK && risk.published())) {
            throw ApiProblem.notFound();
        }
        if (action == EventAction.UNBLOCK) {
            if (!risk.published() && !version.submitted()) {
                throw ApiProblem.notFound();
            }
            if (risk.published() && version.open() && version.ownedBy(member)) {
                throw ApiProblem.forbidden();
            }
        }
        checkRevision(version, revision);
        var now = calendar.now();
        if (action == EventAction.SUBMIT) {
            requireTransition(version.editable());
            submitVersion(risk, version, version.fields(), version.proposedGroupId(),
                    reviewStore.responseDraft(versionId).orElse(null), now, comment);
            return new Identity(version(risk, versionId));
        }
        Status target = switch (action) {
            case RETURN -> {
                requireTransition(version.status() == Status.IN_REVIEW);
                requireComment(comment);
                yield Status.RETURNED;
            }
            case APPROVE -> {
                requireTransition(version.status() == Status.IN_REVIEW);
                yield Status.APPROVED;
            }
            case WITHDRAW -> {
                requireTransition(version.open());
                yield Status.WITHDRAWN;
            }
            case UNBLOCK -> {
                requireTransition(version.open());
                requireComment(comment);
                yield Status.CLOSED;
            }
            case SUBMIT, CONFIRM_ASSESSMENT, ASSIGNMENT_CHANGED, ASSIGNMENT_MIGRATED, GROUP_CHANGED, FIELDS_UPDATED,
                    EDIT_CLOSED_BY_MIGRATION ->
                    throw new IllegalArgumentException("Expected a proposal action");
        };
        DraftFields fields = version.fields();
        if (target == Status.APPROVED) {
            if (reviewEdits != null) {
                if (risk.published()) {
                    throw ApiProblem.invalidRequest();
                }
                fields = fields.mergeReviewEdits(reviewEdits);
            }
            if (risk.published() || fields.riskState() != RiskState.ACTIVE) {
                fields.requireCompletion();
            }
            if (risk.published()) {
                DraftFields latest = requireActiveSnapshot(risk, risk.publishedVersionId()).fields();
                fields = latest.withCompletion(fields.riskState(), fields.closureReason());
            }
        }
        RiskVersion updated = store.transition(version, target, fields);
        if (target == Status.APPROVED) {
            if (!risk.published()) {
                UUID groupId = version.proposedGroupId();
                String groupName = groupId == null ? null : groups.lockForHistory(groupId).get(groupId).name();
                store.publishFirst(version, member.id(), now, comment, groupName);
                return new Identity(updated);
            }
            store.publish(id, updated.id(), risk.assessmentDate(), risk.manualReviewDate());
        }
        if (target == Status.CLOSED || target == Status.WITHDRAWN) {
            reviewStore.saveResponse(versionId, null);
        }
        store.append(id, versionId, member.id(), action, now, comment);
        return new Identity(updated);
    }

    @Transactional
    Published confirm(Member member, UUID id, UUID expectedSnapshot) {
        requireReviewer(member);
        Risk risk = risk(id, true);
        requireActiveSnapshot(risk, expectedSnapshot);
        store.confirmAssessment(risk, member.id(), calendar.now());
        return published(member, risk(id, false));
    }

    @Transactional
    Published assign(Member member, UUID id, UUID assigneeId, long revision) {
        Risk risk = risk(id, true);
        if (!risk.published()) {
            throw ApiProblem.notFound();
        }
        if (!member.reviewer() && !member.admin()) {
            throw ApiProblem.forbidden();
        }
        requireActiveSnapshot(risk, risk.publishedVersionId());
        requireTransition(risk.assignmentRevision() == revision);
        if (assigneeId != null && accounts.lockParticipant(assigneeId).filter(AccountDirectory.Participant::active).isEmpty()) {
            throw new ApiProblem(409, "ASSIGNEE_INACTIVE", "Выберите активного участника.");
        }
        if (Objects.equals(risk.assigneeId(), assigneeId)) {
            return published(member, risk);
        }
        store.changeAssignment(risk, assigneeId, member.id(), calendar.now());
        return published(member, risk(id, false));
    }

    @Transactional
    Published changeGroup(Member member, UUID id, UUID groupId, long revision) {
        Risk risk = risk(id, true);
        requirePublished(risk);
        if (!member.reviewer() && !member.admin()) {
            throw ApiProblem.forbidden();
        }
        requireActiveSnapshot(risk, risk.publishedVersionId());
        requireTransition(risk.groupRevision() == revision);
        if (Objects.equals(risk.groupId(), groupId)) {
            return published(member, risk);
        }
        var lockedGroups = groups.lockForHistory(risk.groupId(), groupId);
        if (groupId != null && !lockedGroups.containsKey(groupId)) {
            throw ApiProblem.invalidRequest();
        }
        String previousName = risk.groupId() == null ? null : lockedGroups.get(risk.groupId()).name();
        String newName = groupId == null ? null : lockedGroups.get(groupId).name();
        store.changeGroup(risk, groupId, member.id(), calendar.now(), previousName, newName);
        return published(member, risk(id, false));
    }

    private RiskVersion requireActiveSnapshot(Risk risk, UUID expected) {
        requirePublished(risk);
        requireTransition(risk.publishedVersionId().equals(expected));
        RiskVersion current = version(risk, expected);
        requireTransition(current.fields().riskState() == RiskState.ACTIVE);
        return current;
    }

    private static void requirePublished(Risk risk) {
        if (!risk.published()) {
            throw ApiProblem.notFound();
        }
    }

    private List<Summary> summaries(boolean archive, String query, UUID assigneeId, boolean needsAssignment,
                                    Category category, UUID groupId, boolean ungrouped, boolean reviewRequired) {
        String search = query == null ? "" : query.strip().toLowerCase(Locale.ROOT);
        LocalDate today = calendar.today();
        Collator titles = Collator.getInstance(Locale.forLanguageTag("ru"));
        return store.published(archive, groupId, ungrouped).stream()
                .filter(row -> matches(row.version().fields(), search))
                .filter(row -> assigneeId == null || row.assignee() != null && assigneeId.equals(row.assignee().id()))
                .filter(row -> !needsAssignment || row.assignee() == null || !row.assignee().active())
                .filter(row -> category == null || category == Priority.from(row.version().fields()).category())
                .map(row -> {
                    var version = row.version();
                    var fields = version.fields();
                    return new Summary(version.riskId(), version.id(), fields.title(), row.assignee(), row.group(),
                            fields.likelihood(), fields.impact(), Priority.from(fields), fields.riskState(),
                            Assessment.from(row.assessmentDate(), row.manualReviewDate(), fields.riskState(), today),
                            row.hasOpenDraft());
                })
                .filter(item -> !reviewRequired || item.assessment().reviewRequired())
                .sorted(Comparator.<Summary>comparingInt(item -> item.priority().score()).reversed()
                        .thenComparing(Summary::title, titles).thenComparing(Summary::riskId))
                .toList();
    }

    private static boolean matches(DraftFields fields, String search) {
        return Stream.of(fields.title(), fields.trigger(), fields.immediateEffect(), fields.userOrProductImpact(), fields.loss())
                .filter(Objects::nonNull)
                .anyMatch(value -> value.toLowerCase(Locale.ROOT).contains(search));
    }

    private List<Proposal> proposals(UUID authorId) {
        return store.proposals(authorId).stream()
                .map(version -> proposal(version, risk(version.riskId(), false).published()))
                .toList();
    }

    private Proposal proposal(RiskVersion version, boolean published) {
        return new Proposal(version.riskId(), version.id(), version.revision(), version.status(),
                published ? ProposalKind.EDIT : ProposalKind.FIRST,
                participant(version.authorId()), published ? version.fields()
                        : new FirstProposalFields(version.fields(), version.proposedGroupId()));
    }

    private Published published(Member member, Risk risk) {
        if (!risk.published()) {
            throw ApiProblem.notFound();
        }
        Snapshot snapshot = snapshot(version(risk, risk.publishedVersionId()));
        var draft = store.draft(risk.id());
        var unblock = draft.filter(version -> member.reviewer() && !version.ownedBy(member))
                .map(version -> new Unblock(version.id(), version.revision(), account(version.authorId()).displayName()));
        return new Published(risk.id(), snapshot, participant(store.firstApprovedAuthor(risk.id())),
                account(risk.assigneeId()), risk.assignmentRevision(),
                risk.groupId() == null ? null : groups.find(risk.groupId()).orElseThrow(), risk.groupRevision(),
                Assessment.from(risk.assessmentDate(), risk.manualReviewDate(), snapshot.riskState(), calendar.today()),
                draft.isPresent(), unblock.orElse(null));
    }

    private Snapshot snapshot(RiskVersion version) {
        DraftFields fields = version.fields();
        return new Snapshot(version.id(), fields.title(), fields.trigger(), fields.immediateEffect(),
                fields.userOrProductImpact(), fields.loss(), fields.likelihood(), fields.impact(),
                Priority.from(fields), fields.decisionNote(), fields.trackerUrl(), fields.riskState(), fields.closureReason());
    }

    private AccountDirectory.Participant account(UUID id) {
        return id == null ? null : accounts.findParticipant(id).orElseThrow();
    }

    private Participant participant(UUID id) {
        return id == null ? null : new Participant(id, account(id).displayName());
    }

    private Event historyEvent(RiskStore.Event event, Map<UUID, RiskVersion> versions) {
        Participant actor = participant(event.actorId());
        if (event.action() == EventAction.FIELDS_UPDATED) {
            DraftFields previous = versions.get(event.previousVersionId()).fields();
            DraftFields current = versions.get(event.versionId()).fields();
            var changes = current.changesFrom(previous);
            if (!Objects.equals(event.previousManualReviewDate(), event.newManualReviewDate())) {
                changes = Stream.concat(changes.stream(), Stream.of(new FieldChange(
                        "manualReviewDate", event.previousManualReviewDate(), event.newManualReviewDate()))).toList();
            }
            return new FieldsUpdatedEvent(event.versionId(), actor, event.action(),
                    event.occurredAt().withOffsetSameInstant(ZoneOffset.UTC), changes);
        }
        if (event.action().isAssignment()) {
            return new AssignmentEvent(event.versionId(), actor, event.action(), event.occurredAt(),
                    participant(event.previousAssigneeId()), participant(event.newAssigneeId()));
        }
        if (event.action() == EventAction.GROUP_CHANGED) {
            return new GroupEvent(event.versionId(), actor, event.action(), event.occurredAt(),
                    event.previousGroupName(), event.newGroupName());
        }
        var workflow = new WorkflowEvent(event.versionId(), actor, event.action(), event.occurredAt(), event.comment());
        if (event.action() == EventAction.CONFIRM_ASSESSMENT && event.previousManualReviewDate() != null) {
            return new AssessmentConfirmedEvent(workflow, event.previousManualReviewDate());
        }
        return event.firstPublicationWithGroupHistory() ? new FirstPublicationEvent(workflow, event.initialGroupName()) : workflow;
    }

    private Risk risk(UUID id, boolean lock) {
        return store.risk(id, lock).orElseThrow(ApiProblem::notFound);
    }

    private RiskVersion version(Risk risk, UUID id) {
        return store.version(risk.id(), id).orElseThrow(ApiProblem::notFound);
    }

    private static void requireAuthor(RiskVersion version, Member member) {
        if (!version.ownedBy(member)) {
            throw version.visibleTo(member) ? ApiProblem.forbidden() : ApiProblem.notFound();
        }
    }

    private static void requireReviewer(Member member) {
        if (!member.reviewer()) {
            throw ApiProblem.forbidden();
        }
    }

    private static void requireComment(String comment) {
        if (DraftFields.blank(comment)) {
            throw new ApiProblem(400, "INVALID_REQUEST", "Укажите пояснение.");
        }
    }

    private static void checkRevision(RiskVersion version, long revision) {
        requireTransition(version.revision() == revision);
    }

    private static void requireTransition(boolean allowed) {
        if (!allowed) {
            throw conflict();
        }
    }

    private static ApiProblem conflict() {
        return new ApiProblem(409, "RISK_CONFLICT", "Обновите карточку и повторите действие.");
    }
}
