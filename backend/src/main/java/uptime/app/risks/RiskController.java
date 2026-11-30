package uptime.app.risks;

import java.time.LocalDate;
import java.time.format.DateTimeParseException;
import java.util.Set;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestAttribute;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.ResponseStatus;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;
import uptime.app.accounts.AccountDirectory.Member;
import uptime.app.http.ApiProblem;
import uptime.app.risks.RiskOccurrence.Content;
import uptime.app.risks.RiskResponses.Category;
import uptime.app.risks.RiskResponses.History;
import uptime.app.risks.RiskResponses.Identity;
import uptime.app.risks.RiskResponses.Listing;
import uptime.app.risks.RiskResponses.Proposal;
import uptime.app.risks.RiskResponses.Published;
import uptime.app.risks.RiskStore.EventAction;

@RestController
@RequestMapping("/api/risks")
class RiskController {
    private static final String MEMBER = RiskAccess.MEMBER_ATTRIBUTE;
    private static final String PROPOSAL = "/{id}/proposals/{versionId}";
    private static final String PROPOSAL_OCCURRENCES = PROPOSAL + "/occurrences";
    private final RiskService risks;

    RiskController(RiskService risks) {
        this.risks = risks;
    }

    @GetMapping
    Listing<?> list(@RequestAttribute(MEMBER) Member member,
                    @RequestParam(name = "view", required = false) String view,
                    @RequestParam(name = "q", required = false) String query,
                    @RequestParam(name = "assignee", required = false) String assignee,
                    @RequestParam(name = "category", required = false) String category,
                    @RequestParam(name = "group", required = false) String group,
                    @RequestParam(name = "reviewRequired", required = false) String reviewRequired) {
        try {
            boolean needsAssignment = "needs-assignment".equals(assignee);
            boolean ungrouped = "ungrouped".equals(group);
            String selectedView = view == null ? "active" : view;
            if (needsAssignment && !selectedView.equals("active")) {
                throw ApiProblem.invalidRequest();
            }
            if (reviewRequired != null && (!"true".equals(reviewRequired) || !selectedView.equals("active"))) {
                throw ApiProblem.invalidRequest();
            }
            return risks.list(member, selectedView, query, assignee == null || needsAssignment ? null : uuid(assignee),
                    needsAssignment, category == null ? null : Category.valueOf(category),
                    group == null || ungrouped ? null : uuid(group), ungrouped, reviewRequired != null);
        } catch (IllegalArgumentException exception) {
            throw ApiProblem.invalidRequest();
        }
    }

    @PostMapping
    @ResponseStatus(HttpStatus.CREATED)
    Proposal create(@RequestAttribute(MEMBER) Member member, @RequestBody JsonNode body) {
        return risks.create(member, body);
    }

    @GetMapping("/{id}")
    Published get(@RequestAttribute(MEMBER) Member member, @PathVariable("id") String id) {
        return risks.published(member, pathId(id));
    }

    @PatchMapping("/{id}")
    Published updatePublished(@RequestAttribute(MEMBER) Member member, @PathVariable("id") String id,
                              @RequestBody JsonNode body) {
        requireObject(body, Set.of("expectedPublishedVersionId", "fields", "manualReviewDate",
                "expectedManualReviewDate"));
        boolean changesDate = body.has("manualReviewDate");
        if (changesDate != body.has("expectedManualReviewDate")) {
            throw ApiProblem.invalidRequest();
        }
        var reviewDate = changesDate ? new RiskService.ManualReviewDateEdit(
                nullableDate(body.get("expectedManualReviewDate")), nullableDate(body.get("manualReviewDate"))) : null;
        return risks.updatePublished(member, pathId(id), requestId(body, "expectedPublishedVersionId"),
                body.get("fields"), reviewDate);
    }

    @GetMapping("/{id}/occurrences")
    RiskOccurrence.Page occurrences(@PathVariable("id") String id,
                                    @RequestParam(name = "cursor", required = false) String cursor) {
        return risks.occurrences(pathId(id), cursor);
    }

    @PostMapping("/{id}/occurrences")
    @ResponseStatus(HttpStatus.CREATED)
    RiskOccurrence createOccurrence(@RequestAttribute(MEMBER) Member member, @PathVariable("id") String id,
                                    @RequestBody JsonNode body) {
        requireObject(body, Set.of("text", "url"));
        return risks.createOccurrence(member, pathId(id), Content.from(body));
    }

    @PatchMapping("/{id}/occurrences/{occurrenceId}")
    RiskOccurrence updateOccurrence(@RequestAttribute(MEMBER) Member member, @PathVariable("id") String id,
                                    @PathVariable("occurrenceId") String occurrenceId, @RequestBody JsonNode body) {
        requireObject(body, Set.of("text", "url", "expectedRevision"));
        return risks.updateOccurrence(member, pathId(id), pathId(occurrenceId),
                revision(body, "expectedRevision"), Content.from(body));
    }

    @DeleteMapping("/{id}/occurrences/{occurrenceId}")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void deleteOccurrence(@RequestAttribute(MEMBER) Member member, @PathVariable("id") String id,
                          @PathVariable("occurrenceId") String occurrenceId,
                          @RequestParam(name = "expectedRevision", required = false) String expectedRevision) {
        risks.deleteOccurrence(member, pathId(id), pathId(occurrenceId), queryRevision(expectedRevision));
    }

    @PatchMapping("/{id}/assignment")
    Published assign(@RequestAttribute(MEMBER) Member member, @PathVariable("id") String id,
                     @RequestBody JsonNode body) {
        requireObject(body, Set.of("assigneeId", "expectedAssignmentRevision"));
        return risks.assign(member, pathId(id), nullableRequestId(body, "assigneeId"),
                revision(body, "expectedAssignmentRevision"));
    }

    @PatchMapping("/{id}/group")
    Published changeGroup(@RequestAttribute(MEMBER) Member member, @PathVariable("id") String id,
                          @RequestBody JsonNode body) {
        requireObject(body, Set.of("groupId", "expectedGroupRevision"));
        return risks.changeGroup(member, pathId(id), nullableRequestId(body, "groupId"),
                revision(body, "expectedGroupRevision"));
    }

    @GetMapping("/{id}/history")
    History history(@RequestAttribute(MEMBER) Member member, @PathVariable("id") String id) {
        return risks.history(member, pathId(id));
    }

    @GetMapping("/{id}/draft")
    Proposal draft(@RequestAttribute(MEMBER) Member member, @PathVariable("id") String id) {
        return risks.draft(member, pathId(id));
    }

    @PostMapping("/{id}/draft")
    @ResponseStatus(HttpStatus.CREATED)
    Proposal open(@RequestAttribute(MEMBER) Member member, @PathVariable("id") String id,
                  @RequestBody JsonNode body) {
        requireObject(body, Set.of("expectedPublishedVersionId", "riskState", "closureReason"));
        DraftFields completion = DraftFields.initial().withCompletionFields(body);
        return risks.open(member, pathId(id), requestId(body, "expectedPublishedVersionId"), completion);
    }

    @PatchMapping("/{id}/draft")
    Proposal save(@RequestAttribute(MEMBER) Member member, @PathVariable("id") String id,
                  @RequestBody JsonNode body) {
        requireObject(body, Set.of("versionId", "expectedRevision", "fields", "responseDraft"));
        return risks.save(member, pathId(id), requestId(body, "versionId"),
                revision(body, "expectedRevision"), body.get("fields"), body.get("responseDraft"));
    }

    @GetMapping(PROPOSAL)
    RiskProposalReview.Details proposal(@RequestAttribute(MEMBER) Member member, @PathVariable("id") String id,
                                        @PathVariable("versionId") String versionId) {
        return risks.proposalDetails(member, pathId(id), pathId(versionId));
    }

    @PostMapping(PROPOSAL + "/submissions")
    RiskProposalReview.Submission submit(@RequestAttribute(MEMBER) Member member, @PathVariable("id") String id,
                                          @PathVariable("versionId") String versionId, @RequestBody JsonNode body) {
        requireObject(body, Set.of("operationId", "expectedRevision", "expectedOccurrenceSetRevision", "fields",
                "responseDraft"));
        if (!body.has("fields") || !body.get("fields").isObject()) {
            throw ApiProblem.invalidRequest();
        }
        Long setRevision = body.has("expectedOccurrenceSetRevision")
                ? revision(body, "expectedOccurrenceSetRevision") : null;
        return risks.submit(member, pathId(id), pathId(versionId), requestId(body, "operationId"),
                revision(body, "expectedRevision"), setRevision, body);
    }

    @GetMapping(PROPOSAL + "/submissions/{operationId}")
    RiskProposalReview.Submission submission(@RequestAttribute(MEMBER) Member member, @PathVariable("id") String id,
                                              @PathVariable("versionId") String versionId,
                                              @PathVariable("operationId") String operationId) {
        return risks.submission(member, pathId(id), pathId(versionId), pathId(operationId));
    }

    @GetMapping(PROPOSAL_OCCURRENCES)
    RiskProposalReview.OccurrenceSet proposalOccurrences(@RequestAttribute(MEMBER) Member member,
                                                        @PathVariable("id") String id,
                                                        @PathVariable("versionId") String versionId) {
        return risks.proposalOccurrences(member, pathId(id), pathId(versionId));
    }

    @PostMapping(PROPOSAL_OCCURRENCES)
    @ResponseStatus(HttpStatus.CREATED)
    RiskProposalReview.OccurrenceWrite createProposalOccurrence(@RequestAttribute(MEMBER) Member member,
            @PathVariable("id") String id, @PathVariable("versionId") String versionId, @RequestBody JsonNode body) {
        requireObject(body, Set.of("text", "url"));
        return risks.createProposalOccurrence(member, pathId(id), pathId(versionId), Content.from(body));
    }

    @PatchMapping(PROPOSAL_OCCURRENCES + "/{occurrenceId}")
    RiskProposalReview.OccurrenceWrite updateProposalOccurrence(@RequestAttribute(MEMBER) Member member,
            @PathVariable("id") String id, @PathVariable("versionId") String versionId,
            @PathVariable("occurrenceId") String occurrenceId, @RequestBody JsonNode body) {
        requireObject(body, Set.of("text", "url", "expectedRevision"));
        return risks.updateProposalOccurrence(member, pathId(id), pathId(versionId), pathId(occurrenceId),
                revision(body, "expectedRevision"), Content.from(body));
    }

    @DeleteMapping(PROPOSAL_OCCURRENCES + "/{occurrenceId}")
    RiskProposalReview.OccurrenceSetVersion deleteProposalOccurrence(@RequestAttribute(MEMBER) Member member,
            @PathVariable("id") String id, @PathVariable("versionId") String versionId,
            @PathVariable("occurrenceId") String occurrenceId,
            @RequestParam(name = "expectedRevision", required = false) String expectedRevision) {
        return risks.deleteProposalOccurrence(member, pathId(id), pathId(versionId), pathId(occurrenceId),
                queryRevision(expectedRevision));
    }

    @PostMapping("/{id}/draft/{action}")
    Identity act(@RequestAttribute(MEMBER) Member member, @PathVariable("id") String id,
                 @PathVariable("action") String action, @RequestBody JsonNode body) {
        EventAction event = switch (action) {
            case "submit" -> EventAction.SUBMIT;
            case "return" -> EventAction.RETURN;
            case "approve" -> EventAction.APPROVE;
            case "withdraw" -> EventAction.WITHDRAW;
            case "unblock" -> EventAction.UNBLOCK;
            default -> throw ApiProblem.notFound();
        };
        requireObject(body, Set.of("versionId", "expectedRevision", "comment", "reviewEdits"));
        JsonNode reviewEdits = body.get("reviewEdits");
        if (reviewEdits != null && event != EventAction.APPROVE) {
            throw ApiProblem.invalidRequest();
        }
        JsonNode comment = body.get("comment");
        if (comment != null && (!comment.isTextual() || comment.asText().isBlank()
                || comment.asText().indexOf('\0') >= 0)) {
            throw ApiProblem.invalidRequest();
        }
        return risks.act(member, pathId(id), requestId(body, "versionId"), revision(body, "expectedRevision"), event,
                comment == null ? null : comment.asText(), reviewEdits);
    }

    @PostMapping("/{id}/assessment/confirm")
    Published confirm(@RequestAttribute(MEMBER) Member member, @PathVariable("id") String id,
                      @RequestBody JsonNode body) {
        return risks.confirm(member, pathId(id), expectedSnapshot(body));
    }

    private static UUID expectedSnapshot(JsonNode body) {
        requireObject(body, Set.of("expectedPublishedVersionId"));
        return requestId(body, "expectedPublishedVersionId");
    }

    private static LocalDate nullableDate(JsonNode value) {
        if (value.isNull()) {
            return null;
        }
        if (!value.isTextual() || !value.asText().matches("[0-9]{4}-[0-9]{2}-[0-9]{2}")) {
            throw ApiProblem.invalidRequest();
        }
        try {
            LocalDate date = LocalDate.parse(value.asText());
            if (date.getYear() < 1) {
                throw ApiProblem.invalidRequest();
            }
            return date;
        } catch (DateTimeParseException exception) {
            throw ApiProblem.invalidRequest();
        }
    }

    private static void requireObject(JsonNode body, Set<String> allowed) {
        if (!body.isObject() || !allowed.containsAll(body.propertyNames())) {
            throw ApiProblem.invalidRequest();
        }
    }

    private static long queryRevision(String value) {
        try {
            long revision = Long.parseLong(value);
            if (revision >= 1) {
                return revision;
            }
        } catch (NumberFormatException exception) {
            throw ApiProblem.invalidRequest();
        }
        throw ApiProblem.invalidRequest();
    }

    private static long revision(JsonNode body, String field) {
        JsonNode revision = body.get(field);
        if (revision == null || !revision.isIntegralNumber() || !revision.canConvertToLong()
                || revision.asLong() < 1) {
            throw ApiProblem.invalidRequest();
        }
        return revision.asLong();
    }

    private static UUID requestId(JsonNode body, String field) {
        JsonNode value = body.get(field);
        if (value == null || !value.isTextual()) {
            throw ApiProblem.invalidRequest();
        }
        try {
            return uuid(value.asText());
        } catch (IllegalArgumentException exception) {
            throw ApiProblem.invalidRequest();
        }
    }

    static UUID nullableRequestId(JsonNode body, String field) {
        JsonNode value = body.get(field);
        return value != null && value.isNull() ? null : requestId(body, field);
    }

    static UUID pathId(String id) {
        try {
            return uuid(id);
        } catch (IllegalArgumentException exception) {
            throw ApiProblem.notFound();
        }
    }

    private static UUID uuid(String text) {
        UUID id = UUID.fromString(text);
        if (!id.toString().equalsIgnoreCase(text)) {
            throw new IllegalArgumentException("Invalid UUID");
        }
        return id;
    }
}
