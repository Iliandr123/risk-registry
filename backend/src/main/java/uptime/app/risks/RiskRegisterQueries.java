package uptime.app.risks;

import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.function.Function;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;
import uptime.app.accounts.AccountDirectory.Member;
import uptime.app.http.ApiProblem;
import uptime.app.risks.RiskResponses.Priority;

@Service
@Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
public class RiskRegisterQueries {
    public static final String UNGROUPED = "ungrouped";
    private static final int PAGE_SIZE = 20;

    public record Group(String groupId, String name) {}

    public record Fields(String title, String trigger, String immediateEffect, String userOrProductImpact,
                         String loss, Integer likelihood, Integer impact, String decisionNote, String trackerUrl) {
        static Fields from(DraftFields fields) {
            return new Fields(fields.title(), fields.trigger(), fields.immediateEffect(), fields.userOrProductImpact(),
                    fields.loss(), fields.likelihood(), fields.impact(), fields.decisionNote(), fields.trackerUrl());
        }
    }

    public record ActiveRisk(UUID riskId, UUID publishedVersionId, Fields fields, Priority priority) {}

    public record OpenProposal(UUID riskId, UUID versionId, long revision, long occurrenceSetRevision,
                               String status, String groupId, Fields fields) {}

    public record Occurrence(UUID id, OffsetDateTime createdAt, String text, String url) {}

    public record Page<T>(List<T> items, String nextCursor) {}

    private final RiskGroupStore groups;
    private final RiskStore risks;
    private final RiskService service;

    RiskRegisterQueries(RiskGroupStore groups, RiskStore risks, RiskService service) {
        this.groups = groups;
        this.risks = risks;
        this.service = service;
    }

    public List<Group> groups() {
        var items = new ArrayList<Group>();
        items.add(new Group(UNGROUPED, "Без группы"));
        groups.list().forEach(group -> items.add(new Group(group.id().toString(), group.name())));
        return items;
    }

    public Page<ActiveRisk> activeRisks(UUID groupId, UUID after) {
        requireGroup(groupId);
        var rows = risks.activeSnapshotsPage(groupId, after, PAGE_SIZE + 1).stream()
                .map(version -> new ActiveRisk(version.riskId(), version.id(), Fields.from(version.fields()),
                        Priority.from(version.fields())))
                .toList();
        return page(rows, ActiveRisk::riskId);
    }

    public Page<OpenProposal> ownFirstProposals(Member member, UUID groupId, UUID after) {
        requireGroup(groupId);
        var rows = risks.firstProposalsPage(member.id(), groupId, after, PAGE_SIZE + 1).stream()
                .map(row -> {
                    var version = row.version();
                    return new OpenProposal(version.riskId(), version.id(), version.revision(),
                            row.occurrenceSetRevision(), version.status().name(),
                            groupId == null ? UNGROUPED : groupId.toString(), Fields.from(version.fields()));
                })
                .toList();
        return page(rows, OpenProposal::riskId);
    }

    public Page<Occurrence> activeOccurrences(UUID riskId, String cursor) {
        var page = service.occurrences(riskId, cursor, true);
        return new Page<>(page.items().stream()
                .map(item -> new Occurrence(item.id(), item.createdAt(), item.text(), item.url()))
                .toList(), page.nextCursor());
    }

    private void requireGroup(UUID groupId) {
        if (groupId != null && groups.find(groupId).isEmpty()) {
            throw ApiProblem.invalidRequest();
        }
    }

    private static <T> Page<T> page(List<T> rows, Function<T, UUID> riskId) {
        if (rows.size() <= PAGE_SIZE) {
            return new Page<>(rows, null);
        }
        var items = rows.subList(0, PAGE_SIZE);
        return new Page<>(items, riskId.apply(items.getLast()).toString());
    }
}
