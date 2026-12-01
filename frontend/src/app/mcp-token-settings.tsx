"use client";

import { useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { errorMessage, type Api, type McpTokenStatus } from "./api";

const expiryDate = new Intl.DateTimeFormat("ru-RU", {
  dateStyle: "medium", timeStyle: "medium", timeZone: "UTC",
});
const statusLabels: Record<McpTokenStatus["status"], string> = {
  ABSENT: "Токена нет",
  ACTIVE: "Токен действует",
  EXPIRED: "Срок действия истёк",
};

export function McpTokenSettings({ api, initial }: { api: Api; initial: McpTokenStatus }) {
  const [tokenStatus, setTokenStatus] = useState(initial);
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const active = tokenStatus.status === "ACTIVE";

  useEffect(() => {
    // A page restored from browser history may retain both the DOM and component state.
    function clearSecret() {
      flushSync(() => setSecret(""));
    }
    function refreshStatus(event: PageTransitionEvent) {
      if (event.persisted) window.location.reload();
    }
    window.addEventListener("pagehide", clearSecret);
    window.addEventListener("pageshow", refreshStatus);
    return () => {
      window.removeEventListener("pagehide", clearSecret);
      window.removeEventListener("pageshow", refreshStatus);
    };
  }, []);

  async function changeToken(action: "issue" | "revoke") {
    if (action === "revoke" && !window.confirm("Отозвать токен? Подключения с этим токеном потеряют доступ.")) return;
    if (action === "issue" && active && !window.confirm("Перевыпустить токен? Текущий токен сразу перестанет действовать.")) return;
    setBusy(true);
    setError("");
    setSecret("");
    try {
      if (action === "issue") {
        const issued = await api.issueMcpToken();
        setTokenStatus({ status: "ACTIVE", expiresAt: issued.expiresAt });
        setSecret(issued.token);
      } else {
        await api.revokeMcpToken();
        setTokenStatus({ status: "ABSENT", expiresAt: null });
      }
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  return <section className="panel form-panel stack" aria-labelledby="mcp-token-heading">
    <h2 id="mcp-token-heading">Персональный MCP-токен</h2>
    <p className="muted">Для подключения ИИ-агентов к реестру через MCP. Токен выдаётся на 30 дней.</p>
    <dl className="details" aria-live="polite">
      <div><dt>Статус</dt><dd>{statusLabels[tokenStatus.status]}</dd></div>
      {tokenStatus.expiresAt && <div>
        <dt>Срок действия</dt>
        <dd><time dateTime={tokenStatus.expiresAt}>{expiryDate.format(new Date(tokenStatus.expiresAt))} UTC</time></dd>
      </div>}
    </dl>
    {secret && <div className="notice stack" role="region" aria-label="Секрет нового токена">
      <p>Скопируйте секрет сейчас. При повторном открытии профиля он будет скрыт.</p>
      <code>{secret}</code>
      <button type="button" onClick={() => setSecret("")}>Скрыть секрет</button>
    </div>}
    {error && <p className="error" role="alert">{error}</p>}
    <div className="actions">
      <button type="button" className="primary" disabled={busy} onClick={() => void changeToken("issue")}>
        {active ? "Перевыпустить токен" : "Выпустить токен"}
      </button>
      {tokenStatus.status !== "ABSENT" && <button type="button" disabled={busy} onClick={() => void changeToken("revoke")}>
        Отозвать токен
      </button>}
    </div>
  </section>;
}
