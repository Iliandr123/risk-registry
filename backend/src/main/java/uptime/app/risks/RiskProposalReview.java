package uptime.app.risks;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.annotation.JsonUnwrapped;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;
import java.util.UUID;
import java.util.function.Function;
import java.util.stream.Collectors;
import tools.jackson.databind.JsonNode;
import uptime.app.risks.RiskResponses.Identity;
import uptime.app.risks.RiskResponses.Participant;
import uptime.app.risks.RiskResponses.ProposalFields;
import uptime.app.risks.RiskResponses.ProposalKind;
import uptime.app.risks.RiskStore.EventAction;

public final class RiskProposalReview {
    private RiskProposalReview() {}

    record OccurrenceSet(long occurrenceSetRevision, List<RiskOccurrence> items) {}
    record OccurrenceWrite(long occurrenceSetRevision, RiskOccurrence occurrence) {}
    record OccurrenceSetVersion(long occurrenceSetRevision) {}

    public record Submission(@JsonUnwrapped Identity identity, UUID operationId, OffsetDateTime submittedAt) {}
    record Details(@JsonUnwrapped Identity identity, ProposalKind kind, Participant author,
                   @JsonInclude(JsonInclude.Include.NON_NULL) ProposalFields editableFields,
                   @JsonInclude(JsonInclude.Include.NON_NULL) ReviewFields reviewFields,
                   @JsonInclude(JsonInclude.Include.NON_NULL) JsonNode responseDraft,
                   List<ReviewEvent> events, Snapshot latestSubmission, Comparison comparison) {}
    record ReviewFields(String title, String trigger, String immediateEffect, String userOrProductImpact,
                        String loss, Integer likelihood, Integer impact) {
        ReviewFields(DraftFields fields) {
            this(fields.title(), fields.trigger(), fields.immediateEffect(), fields.userOrProductImpact(),
                    fields.loss(), fields.likelihood(), fields.impact());
        }
    }
    record ReviewEvent(String id, Participant actor, EventAction action, OffsetDateTime occurredAt, String comment,
                       @JsonInclude(JsonInclude.Include.NON_NULL) Reply reply) {}
    record Reply(String returnEventId, String text) {}
    record Snapshot(String eventId, JsonNode fields, RiskGroup group, List<RiskOccurrence> occurrences) {}
    record FieldChange(String field, Object before, Object after) {}
    record OccurrenceChange(RiskOccurrence before, RiskOccurrence after) {}
    record Comparison(String previousEventId, String currentEventId, List<FieldChange> fields,
                      List<RiskOccurrence> addedOccurrences, List<OccurrenceChange> changedOccurrences,
                      List<RiskOccurrence> removedOccurrences) {}

    static Comparison compare(Snapshot previous, Snapshot current) {
        if (previous == null || current == null) {
            return null;
        }
        var fields = new ArrayList<FieldChange>();
        for (String field : List.of("title", "trigger", "immediateEffect", "userOrProductImpact", "loss", "likelihood", "impact",
                "decisionNote", "trackerUrl", "riskState", "closureReason")) {
            Object before = comparisonValue(previous.fields(), field);
            Object after = comparisonValue(current.fields(), field);
            if (!Objects.equals(before, after)) {
                fields.add(new FieldChange(field, before, after));
            }
        }
        if (!Objects.equals(groupId(previous.group()), groupId(current.group()))) {
            fields.add(new FieldChange("group", previous.group(), current.group()));
        }
        var beforeById = previous.occurrences().stream()
                .collect(Collectors.toMap(RiskOccurrence::id, Function.identity()));
        var added = new ArrayList<RiskOccurrence>();
        var changed = new ArrayList<OccurrenceChange>();
        for (RiskOccurrence after : current.occurrences()) {
            RiskOccurrence before = beforeById.remove(after.id());
            if (before == null) {
                added.add(after);
            } else if (!Objects.equals(before.text(), after.text()) || !Objects.equals(before.url(), after.url())) {
                changed.add(new OccurrenceChange(before, after));
            }
        }
        var removed = previous.occurrences().stream().filter(item -> beforeById.containsKey(item.id())).toList();
        return new Comparison(previous.eventId(), current.eventId(), fields, added, changed, removed);
    }

    private static Object comparisonValue(JsonNode fields, String field) {
        JsonNode value = fields.get(field);
        if ("immediateEffect".equals(field) || "loss".equals(field)) {
            return DraftFields.optionalText(value == null || value.isNull() ? null : value.asText());
        }
        return value;
    }

    private static UUID groupId(RiskGroup group) {
        return group == null ? null : group.id();
    }
}
