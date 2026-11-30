package uptime.app.http;

import java.util.Map;

public final class ApiProblem extends RuntimeException {
    private final int status;
    private final String code;
    private final long retryAfter;
    private final Map<String, String> fieldErrors;

    public ApiProblem(int status, String code, String message) {
        this(status, code, message, 0);
    }

    public ApiProblem(int status, String code, String message, long retryAfter) {
        this(status, code, message, retryAfter, Map.of());
    }

    private ApiProblem(int status, String code, String message, long retryAfter, Map<String, String> fieldErrors) {
        super(message);
        this.status = status;
        this.code = code;
        this.retryAfter = retryAfter;
        this.fieldErrors = Map.copyOf(fieldErrors);
    }

    public static ApiProblem unauthorized() {
        return new ApiProblem(401, "AUTHENTICATION_REQUIRED", "Войдите в приложение.");
    }

    public static ApiProblem forbidden() {
        return new ApiProblem(403, "FORBIDDEN", "У вас нет прав на это действие.");
    }

    public static ApiProblem passwordChangeRequired() {
        return new ApiProblem(403, "PASSWORD_CHANGE_REQUIRED", "Смените временный пароль.");
    }

    public static ApiProblem invalidRequest() {
        return new ApiProblem(400, "INVALID_REQUEST", "Проверьте поля запроса.");
    }

    public static ApiProblem invalidFields(Map<String, String> fieldErrors) {
        return new ApiProblem(400, "INVALID_REQUEST", "Заполните обязательные поля риска.", 0, fieldErrors);
    }

    public static ApiProblem notFound() {
        return new ApiProblem(404, "NOT_FOUND", "Запись не найдена.");
    }

    int status() {
        return status;
    }

    public String code() {
        return code;
    }

    long retryAfter() {
        return retryAfter;
    }

    public Map<String, String> fieldErrors() {
        return fieldErrors;
    }
}
