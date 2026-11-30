package uptime.app.mcp;

import com.fasterxml.jackson.annotation.JsonInclude;
import io.modelcontextprotocol.common.McpTransportContext;
import io.modelcontextprotocol.json.McpJsonMapper;
import io.modelcontextprotocol.json.jackson3.JacksonMcpJsonMapper;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.util.Map;
import org.springframework.ai.mcp.customizer.McpSyncServerCustomizer;
import org.springframework.ai.mcp.server.common.autoconfigure.properties.McpServerStreamableHttpProperties;
import org.springframework.ai.mcp.server.webmvc.transport.WebMvcStreamableServerTransportProvider;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.web.servlet.FilterRegistrationBean;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Primary;
import org.springframework.http.HttpHeaders;
import org.springframework.web.filter.OncePerRequestFilter;
import tools.jackson.databind.json.JsonMapper;
import uptime.app.accounts.AccountDirectory;

@Configuration(proxyBeanMethods = false)
class McpTransportConfiguration {
    static final String MEMBER = McpTransportConfiguration.class.getName() + ".member";
    private static final String BEARER = "Bearer ";

    @Bean
    FilterRegistrationBean<OncePerRequestFilter> mcpAccessFilter(
            McpServerStreamableHttpProperties properties, AccountDirectory accounts) {
        OncePerRequestFilter filter = new OncePerRequestFilter() {
            @Override
            protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response,
                    FilterChain chain) throws ServletException, IOException {
                response.setHeader(HttpHeaders.CACHE_CONTROL, "no-store");
                if (request.getHeader(HttpHeaders.ORIGIN) != null) {
                    response.setStatus(HttpServletResponse.SC_FORBIDDEN);
                    return;
                }
                var authorization = request.getHeaders(HttpHeaders.AUTHORIZATION);
                var header = authorization.hasMoreElements() ? authorization.nextElement() : "";
                var member = !authorization.hasMoreElements()
                        && header.regionMatches(true, 0, BEARER, 0, BEARER.length())
                        ? accounts.findMcpMember(header.substring(BEARER.length())).orElse(null)
                        : null;
                if (member == null) {
                    response.setHeader(HttpHeaders.WWW_AUTHENTICATE, "Bearer");
                    response.setStatus(HttpServletResponse.SC_UNAUTHORIZED);
                    return;
                }
                request.setAttribute(MEMBER, member);
                chain.doFilter(request, response);
            }
        };
        var registration = new FilterRegistrationBean<>(filter);
        registration.addUrlPatterns(properties.getMcpEndpoint());
        return registration;
    }

    @Bean
    McpJsonMapper registryMcpJsonMapper(@Qualifier("mcpServerJsonMapper") JsonMapper jsonMapper) {
        // Preserve explicit null entries when the SDK converts argument maps.
        return new JacksonMcpJsonMapper(jsonMapper.rebuild()
                .changeDefaultPropertyInclusion(value -> value.withContentInclusion(JsonInclude.Include.ALWAYS))
                .build());
    }

    @Bean
    @Primary
    McpSyncServerCustomizer registryMcpServer(McpJsonMapper registryMcpJsonMapper) {
        // Keep WebMVC synchronous and let handlers use the registry's error shape for invalid arguments.
        return server -> server.immediateExecution(true).jsonMapper(registryMcpJsonMapper).validateToolInputs(false);
    }

    @Bean
    WebMvcStreamableServerTransportProvider webMvcStreamableServerTransportProvider(McpJsonMapper registryMcpJsonMapper,
            McpServerStreamableHttpProperties properties) {
        return WebMvcStreamableServerTransportProvider.builder()
                .jsonMapper(registryMcpJsonMapper)
                .mcpEndpoint(properties.getMcpEndpoint())
                .keepAliveInterval(properties.getKeepAliveInterval())
                .disallowDelete(properties.isDisallowDelete())
                .contextExtractor(request -> McpTransportContext.create(
                        Map.of(MEMBER, request.attribute(MEMBER).orElseThrow())))
                .build();
    }
}
