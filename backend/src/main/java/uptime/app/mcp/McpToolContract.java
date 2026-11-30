package uptime.app.mcp;

import io.modelcontextprotocol.spec.McpSchema.Tool;
import java.io.IOException;
import java.util.Map;
import org.springframework.core.io.ClassPathResource;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ObjectNode;
import tools.jackson.dataformat.yaml.YAMLMapper;

final class McpToolContract {
    private static final String DEFINITION_PREFIX = "#/$defs/";
    private static final TypeReference<Map<String, Object>> SCHEMA = new TypeReference<>() {};
    private final ObjectMapper json;
    private final JsonNode contract;

    McpToolContract(ObjectMapper json) {
        this.json = json;
        try (var resource = new ClassPathResource("mcp/mcp-tools.yml").getInputStream()) {
            contract = new YAMLMapper().readTree(resource);
        } catch (IOException exception) {
            throw new IllegalStateException("Could not load the MCP tools contract", exception);
        }
    }

    Tool tool(String name) {
        for (var entry : contract.required("tools")) {
            if (name.equals(entry.required("name").asString())) {
                return Tool.builder(name)
                        .description(entry.required("description").asString().strip())
                        .inputSchema(schema(entry.required("inputSchema")))
                        .outputSchema(schema(entry.required("outputSchema")))
                        .build();
            }
        }
        throw new IllegalStateException("Tool missing from MCP contract: " + name);
    }

    private Map<String, Object> schema(JsonNode source) {
        if (!(source instanceof ObjectNode object)) {
            throw new IllegalStateException("Expected an object in the MCP tool contract");
        }
        ObjectNode schema = object.deepCopy();
        // The MCP schema at the root must declare an object, including when its constraints use a reference.
        schema.put("type", "object");
        schema.set("$schema", contract.required("schemaDialect"));
        ObjectNode definitions = json.createObjectNode();
        collectDefinitions(schema, definitions);
        if (!definitions.isEmpty()) {
            schema.set("$defs", definitions);
        }
        return json.convertValue(schema, SCHEMA);
    }

    private void collectDefinitions(JsonNode node, ObjectNode definitions) {
        var reference = node.get("$ref");
        if (reference != null) {
            var path = reference.asString();
            if (!path.startsWith(DEFINITION_PREFIX)) {
                throw new IllegalStateException("Unsupported MCP schema reference: " + path);
            }
            var name = path.substring(DEFINITION_PREFIX.length());
            if (!definitions.has(name)) {
                var definition = contract.required("$defs").required(name);
                definitions.set(name, definition);
                collectDefinitions(definition, definitions);
            }
        }
        node.forEach(child -> collectDefinitions(child, definitions));
    }
}
