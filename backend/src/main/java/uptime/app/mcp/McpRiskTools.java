package uptime.app.mcp;

import static uptime.app.risks.RiskRegisterQueries.UNGROUPED;

import io.modelcontextprotocol.server.McpServerFeatures.SyncToolSpecification;
import io.modelcontextprotocol.spec.McpSchema.CallToolResult;
import io.modelcontextprotocol.spec.McpSchema.Tool;
import java.net.URI;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.function.BiFunction;
import java.util.function.Function;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.web.util.UriComponentsBuilder;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ObjectNode;
import uptime.app.accounts.AccountDirectory.Member;
import uptime.app.http.ApiProblem;
import uptime.app.risks.RiskRegisterQueries;
import uptime.app.risks.RiskRegisterQueries.Page;
import uptime.app.risks.RiskService;
import uptime.app.risks.RiskService.FirstDraftInput;

@Configuration(proxyBeanMethods = false)
class McpRiskTools {
    private final RiskRegisterQueries risks;
    private final McpDraftOperations drafts;
    private final RiskService riskService;
    private final ObjectMapper json;
    private final URI publicUrl;

    McpRiskTools(RiskRegisterQueries risks, McpDraftOperations drafts, RiskService riskService, ObjectMapper json,
                 @Value("${risk.register.public-url:https://localhost:3000/}") URI publicUrl) {
        if (!"https".equals(publicUrl.getScheme()) || publicUrl.getHost() == null
                || publicUrl.getRawUserInfo() != null || publicUrl.getRawQuery() != null
                || publicUrl.getRawFragment() != null) {
            throw new IllegalArgumentException("risk.register.public-url must be an absolute HTTPS URL without credentials, query or fragment");
        }
        this.risks = risks;
        this.drafts = drafts;
        this.riskService = riskService;
        this.json = json;
        this.publicUrl = publicUrl;
    }

    @Bean
    List<SyncToolSpecification> riskTools() {
        var contract = new McpToolContract(json);
        return List.of(
                tool(contract.tool("list_risk_groups"), (member, args) -> {
                    if (!args.isEmpty()) {
                        throw ApiProblem.invalidRequest();
                    }
                    return json.valueToTree(Map.of("items", risks.groups()));
                }),
                tool(contract.tool("list_active_risks"), this::activeRisks),
                tool(contract.tool("list_my_risk_proposals"), this::ownProposals),
                tool(contract.tool("list_risk_occurrences"), this::occurrences),
                tool(contract.tool("create_risk_draft"), this::createDraft),
                tool(contract.tool("submit_risk_draft"), this::submitDraft));
    }

    private JsonNode createDraft(Member member, Map<String, Object> args) {
        if (args.size() != 3 || !(args.get("operationId") instanceof String operation)
                || !(args.get("groupId") instanceof String group) || !(args.get("fields") instanceof Map<?, ?> fields)) {
            throw ApiProblem.invalidRequest();
        }
        var input = FirstDraftInput.parse(groupId(group), json.valueToTree(fields));
        return drafts.create(member, uuid(operation), input, publicUrl);
    }

    private JsonNode submitDraft(Member member, Map<String, Object> args) {
        if (args.size() != 5 || !(args.get("riskId") instanceof String risk)
                || !(args.get("versionId") instanceof String version)
                || !(args.get("operationId") instanceof String operation)) {
            throw ApiProblem.invalidRequest();
        }
        UUID riskId = uuid(risk);
        UUID versionId = uuid(version);
        var submitted = riskService.submitFirstDraft(member, riskId, versionId, uuid(operation),
                revision(args.get("expectedRevision")), revision(args.get("expectedOccurrenceSetRevision")));
        ObjectNode result = json.valueToTree(submitted);
        return result.put("url", cardUrl(publicUrl, riskId, versionId));
    }

    private long revision(Object input) {
        JsonNode value = json.valueToTree(input);
        if (!value.isIntegralNumber() || !value.canConvertToLong() || value.asLong() < 1) {
            throw ApiProblem.invalidRequest();
        }
        return value.asLong();
    }

    private JsonNode activeRisks(Member member, Map<String, Object> args) {
        var request = pageRequest("list_active_risks", member, args, "groupId");
        return page(risks.activeRisks(groupId(request.filter()), afterRisk(request)), request, item -> {
            ObjectNode result = json.valueToTree(item.fields());
            result.put("riskId", item.riskId().toString());
            result.put("publishedVersionId", item.publishedVersionId().toString());
            result.put("url", cardUrl(publicUrl, item.riskId(), null));
            result.set("priority", json.valueToTree(item.priority()));
            return result;
        });
    }

    private JsonNode ownProposals(Member member, Map<String, Object> args) {
        var request = pageRequest("list_my_risk_proposals", member, args, "groupId");
        return page(risks.ownFirstProposals(member, groupId(request.filter()), afterRisk(request)), request, item -> {
            ObjectNode result = json.valueToTree(item);
            return result.put("url", cardUrl(publicUrl, item.riskId(), item.versionId()));
        });
    }

    private JsonNode occurrences(Member member, Map<String, Object> args) {
        var request = pageRequest("list_risk_occurrences", member, args, "riskId");
        return page(risks.activeOccurrences(uuid(request.filter()), request.position()), request, json::valueToTree);
    }

    private <T> ObjectNode page(Page<T> page, McpPageRequest request, Function<T, JsonNode> project) {
        var result = json.createObjectNode();
        var items = result.putArray("items");
        page.items().forEach(item -> items.add(project.apply(item)));
        return result.put("nextCursor", request.encode(page.nextCursor()));
    }

    static String cardUrl(URI publicUrl, UUID riskId, UUID versionId) {
        var url = UriComponentsBuilder.fromUri(publicUrl);
        if (versionId != null) {
            url.queryParam("view", "mine");
        }
        url.queryParam("risk", riskId);
        if (versionId != null) {
            url.queryParam("version", versionId);
        }
        return url.build(true).toUriString();
    }

    private SyncToolSpecification tool(Tool definition, BiFunction<Member, Map<String, Object>, JsonNode> call) {
        return new SyncToolSpecification(definition, (exchange, request) -> {
            Member member = (Member) exchange.transportContext().get(McpTransportConfiguration.MEMBER);
            if (member == null) {
                throw new IllegalStateException("MCP request has no authenticated member");
            }
            try {
                var result = call.apply(member, request.arguments() == null ? Map.of() : request.arguments());
                return CallToolResult.builder().isError(false).structuredContent(result)
                        .addTextContent(json.writeValueAsString(result)).build();
            } catch (ApiProblem problem) {
                var error = json.createObjectNode().put("code", problem.code()).put("message", problem.getMessage());
                if (!problem.fieldErrors().isEmpty()) {
                    error.set("fieldErrors", json.valueToTree(problem.fieldErrors()));
                }
                return CallToolResult.builder().isError(true).addTextContent(json.writeValueAsString(error)).build();
            }
        });
    }

    private static McpPageRequest pageRequest(String tool, Member member, Map<String, Object> args, String key) {
        if (args.keySet().stream().anyMatch(name -> !key.equals(name) && !"cursor".equals(name))
                || !(args.get(key) instanceof String filter)) {
            throw ApiProblem.invalidRequest();
        }
        String normalizedFilter = "groupId".equals(key) && UNGROUPED.equals(filter) ? UNGROUPED : uuid(filter).toString();
        var firstPage = new McpPageRequest(tool, member.id(), normalizedFilter, null);
        if (!args.containsKey("cursor")) {
            return firstPage;
        }
        if (!(args.get("cursor") instanceof String cursor)) {
            throw ApiProblem.invalidRequest();
        }
        return firstPage.next(cursor);
    }

    private static UUID groupId(String filter) {
        return UNGROUPED.equals(filter) ? null : uuid(filter);
    }

    private static UUID afterRisk(McpPageRequest request) {
        return request.position() == null ? null : uuid(request.position());
    }

    private static UUID uuid(String value) {
        try {
            var id = UUID.fromString(value);
            if (id.toString().equalsIgnoreCase(value)) {
                return id;
            }
        } catch (IllegalArgumentException exception) {
            throw ApiProblem.invalidRequest();
        }
        throw ApiProblem.invalidRequest();
    }
}
