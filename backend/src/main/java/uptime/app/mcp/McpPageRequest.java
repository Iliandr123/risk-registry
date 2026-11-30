package uptime.app.mcp;

import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.UUID;
import uptime.app.http.ApiProblem;

record McpPageRequest(String tool, UUID member, String filter, String position) {
    String encode(String nextPosition) {
        if (nextPosition == null) {
            return null;
        }
        return Base64.getUrlEncoder().withoutPadding()
                .encodeToString((scope() + nextPosition).getBytes(StandardCharsets.US_ASCII));
    }

    McpPageRequest next(String cursor) {
        if (cursor.length() <= 400) {
            try {
                var decoded = new String(Base64.getUrlDecoder().decode(cursor), StandardCharsets.US_ASCII);
                var prefix = scope();
                if (decoded.startsWith(prefix) && decoded.length() > prefix.length()) {
                    var nextPosition = decoded.substring(prefix.length());
                    if (cursor.equals(encode(nextPosition))) {
                        return new McpPageRequest(tool, member, filter, nextPosition);
                    }
                }
            } catch (IllegalArgumentException exception) {
                throw ApiProblem.invalidRequest();
            }
        }
        throw ApiProblem.invalidRequest();
    }

    private String scope() {
        return tool + "|" + member + "|" + filter + "|";
    }
}
