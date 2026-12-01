# Развёртывание MCP реестра рисков

## Внутренний HTTPS-маршрут

1. Сохраните резервную копию PostgreSQL, версии образов бэкенда и фронтенда и конфигурацию прокси. Оставьте `/mcp` закрытым на время обновления.
2. Задайте `RISK_REGISTER_PUBLIC_URL=https://risks.example.internal/` в окружении бэкенда или в корневом `.env` для Compose. Используйте фактический HTTPS-адрес веб-реестра. От него строятся ссылки на карточки.
3. Запустите совместимые версии Spring Boot и Next.js. Убедитесь по журналу Spring Boot, что Liquibase применил миграции, и проверьте вход в веб-реестр. Для Compose используйте основной `compose.yaml`, который оставляет порты API и PostgreSQL внутри сети проекта.
4. Откройте точный маршрут `/mcp` на внутреннем HTTPS-прокси с сертификатом, которому доверяют клиенты. Ограничьте доступ сетью команды. Сохраняйте методы HTTP, заголовки `Authorization`, `Accept`, `Mcp-Session-Id`, `MCP-Protocol-Version` и `Origin`. Бэкенд отклоняет запросы с `Origin`. Пропускайте потоковые ответы без буферизации, сохраняйте `Cache-Control: no-store` и исключите заголовок `Authorization` из журналов.

Пример Nginx внутри сети Compose. Подставьте имя хоста и пути к сертификату и ключу. Здесь страницы и `/api/*` обслуживает Next.js, а `/mcp` принимает Spring Boot напрямую.

```nginx
server {
    listen 443 ssl;
    server_name risks.example.internal;
    ssl_certificate /etc/nginx/tls/fullchain.pem;
    ssl_certificate_key /etc/nginx/tls/privkey.pem;

    location = /mcp {
        proxy_pass http://backend:8080;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Authorization $http_authorization;
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 300s;
    }

    location / {
        proxy_pass http://frontend:3000;
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache off;
    }
}
```

Проверьте конфигурацию командой `nginx -t` и примените её через `nginx -s reload`. Повторите после замены контейнеров, если изменились адреса upstream.

## Подключение ИИ-агента и проверка доступа

1. Войдите в веб-реестр под активным аккаунтом участника. В профиле выпустите персональный MCP-токен. Секрет показывается один раз и действует 30 дней. При перевыпуске предыдущий токен сразу теряет силу.
2. Добавьте в MCP-клиент внутренний HTTPS-адрес реестра с путём `/mcp`. Выберите транспорт Streamable HTTP. Настройте заголовок `Authorization: Bearer <токен>` через хранилище секретов клиента или переменную окружения. Хост клиента должен иметь доступ к внутреннему маршруту.
3. Запустите сессию ИИ-агента и попросите вызвать `list_risk_groups`. Успешный ответ содержит группы реестра, включая «Без группы», даже если других групп пока нет.

### Пример настройки Codex

Передайте токен в переменную окружения `RISK_REGISTER_MCP_TOKEN` процесса, из которого запускаете Codex. В Bash используйте скрытый ввод `read -rs RISK_REGISTER_MCP_TOKEN; export RISK_REGISTER_MCP_TOKEN`. В PowerShell 7 используйте `$env:RISK_REGISTER_MCP_TOKEN = Read-Host "MCP-токен" -MaskInput`. Храните секрет вне репозитория, файлов конфигурации и истории команд.

Добавьте сервер командой ниже или внесите эквивалентный блок в пользовательский `config.toml`. Подставьте внутренний HTTPS-адрес стенда. [Настройки Streamable HTTP в Codex](https://learn.chatgpt.com/docs/extend/mcp?surface=cli#streamable-http-servers)

```sh
codex mcp add risk_register --url https://risks.example.internal/mcp --bearer-token-env-var RISK_REGISTER_MCP_TOKEN
```

```toml
[mcp_servers.risk_register]
url = "https://risks.example.internal/mcp"
bearer_token_env_var = "RISK_REGISTER_MCP_TOKEN"
```

### Другие MCP-клиенты

- В Claude Code используйте транспорт `http` и Bearer-заголовок. [Настройка MCP в Claude Code](https://code.claude.com/docs/en/mcp)
- В DeepSeek Harness используйте транспорт `streamable-http` и ссылку на секрет в заголовке `Authorization: Bearer ${credential:RISK_REGISTER_MCP_TOKEN}`. [Настройка MCP Manager в DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/mcp/mcp-manager/README.md#minimal-configuration)

## Откат

Закройте `/mcp` на прокси, например временно верните `503` для этого маршрута. Перед запуском предыдущих образов проверьте их совместимость с текущей схемой. При совместимой схеме верните образы бэкенда и фронтенда и конфигурацию прокси, оставив `/mcp` закрытым. Сохраните текущую базу вместе с карточками и добавленными миграциями таблицами. Если образы требуют восстановления совместимой копии, сначала закройте весь стенд и выполните процедуру ниже. После отката проверьте вход в веб-реестр и чтение карточек.

## Восстановление базы и отзыв токенов

1. Закройте доступ участников ко всему стенду на прокси, включая `/mcp` и веб-вход. Остановите экземпляры бэкенда, которые пишут в базу. Восстановите PostgreSQL из нужной копии. Если копия предшествует миграции `011-mcp-tokens`, запустите совместимый бэкенд в закрытом контуре, дождитесь Liquibase и снова остановите его.
2. Убедитесь, что команда подключится к восстановленной базе нужного Compose-проекта. Из корня репозитория замените `risk-register-stage` его именем и выполните удаление всех восстановленных токенов и веб-сессий одной транзакцией. Последний запрос должен вернуть два нуля.

```sh
docker compose -p risk-register-stage -f compose.yaml exec -T db psql -X -v ON_ERROR_STOP=1 -U risk_register -d risk_register -c 'BEGIN; DELETE FROM public.mcp_tokens; DELETE FROM public.sessions; COMMIT; SELECT (SELECT count(*) FROM public.mcp_tokens) AS mcp_tokens, (SELECT count(*) FROM public.sessions) AS web_sessions;'
```

3. Запустите совместимое приложение. Пока доступ участников закрыт, разрешите доступ к HTTPS-маршруту с операторской машины. На отдельном стенде для репетиции выпустите токен до создания резервной копии, подтвердите вызов `list_risk_groups` и после восстановления и отзыва проверьте тот же токен. Запрос `initialize` должен получить `401 Unauthorized` и `WWW-Authenticate: Bearer`. Следующая команда передаёт старый токен из окружения через stdin, оставляя его вне аргументов процесса. Подставьте адрес проверяемого стенда.

```sh
printf 'header = "Authorization: Bearer %s"\n' "$RISK_REGISTER_MCP_TOKEN" |
  curl --config - --silent --show-error --dump-header - --output /dev/null \
    --header 'Content-Type: application/json' \
    --header 'Accept: application/json, text/event-stream' \
    --data-binary '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"restore-check","version":"1"}}}' \
    https://risks.example.internal/mcp
```

4. После проверок откройте доступ команде. Участники входят в веб-реестр заново, выпускают новые токены и обновляют секрет в своих MCP-клиентах. Повторите вызов `list_risk_groups` с новым токеном.
