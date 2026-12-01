import { useEffect, useState } from "react";
import { errorMessage, type Account, type Api, type Assignee, type Participant, type Proposal, type RiskGroup, type RiskList, type RiskSummary } from "./api";
import { RiskCard } from "./risk-card";
import type { Card, Selection } from "./read-card";
import { cardTab, registerUrl, type CardTab, type RegisterView } from "./navigation";
import { AssigneeName, categories, dateLabel, PriorityBadge, proposalStatuses, riskStates } from "./risk-fields";
import { byGroupName, GroupOptions, noGroup } from "./risk-groups";
import { useConfirmDiscard } from "./unsaved-changes";

const actionableProposalStatuses = ["RETURNED", "DRAFT", "IN_REVIEW"] as const;
const personalProposalStatuses = [...actionableProposalStatuses, "WITHDRAWN", "CLOSED"] as const;
const proposalTitleOrder = new Intl.Collator("ru");
const proposalTitle = (proposal: Proposal) => proposal.fields.title || "Без названия";

function listedAssignees(list: RiskList) {
  return list.view === "active" || list.view === "archive"
    ? list.items.flatMap(({ assignee }) => assignee ? [[assignee.id, assignee] as const] : [])
    : [];
}

export type InitialRegister = {
  list: RiskList;
  participants: Participant[];
  groups: RiskGroup[];
  filters: Record<string, string>;
  selection?: Selection;
  card?: Card;
  tab?: CardTab;
  focusProposal?: string;
};

export function Register({ api, account, view, onViewChange, label, initial }: {
  api: Api; account: Account; view: RegisterView; onViewChange: (view: RegisterView) => void; label: string;
  initial: InitialRegister;
}) {
  const filters = initial.filters;
  const groups = initial.groups;
  const [selection, setSelection] = useState<Selection | null>(initial.selection ?? null);
  const [tab, setTab] = useState<CardTab>(initial.tab ?? "card");
  const [participants, setParticipants] = useState(initial.participants);
  const [list, setList] = useState(initial.list);
  const [knownAssignees, setKnownAssignees] = useState(() => new Map<string, Assignee>(listedAssignees(initial.list)));
  const [error, setError] = useState("");
  const [listError, setListError] = useState("");
  const [message, setMessage] = useState("");
  const [period, setPeriod] = useState(0);
  const [cardPeriod, setCardPeriod] = useState(0);
  const [reloadPeriod, setReloadPeriod] = useState(0);
  const [creating, setCreating] = useState(false);
  const publishedView = view === "active" || view === "archive";
  const confirmDiscard = useConfirmDiscard();

  useEffect(() => {
    if (!selection) return;
    const restoreTab = () => {
      const url = new URL(window.location.href);
      if (url.searchParams.get("risk") !== selection.riskId) return;
      const versionId = selection.versionId ?? null;
      if (url.searchParams.get("version") !== versionId) {
        if (versionId) url.searchParams.set("version", versionId);
        else url.searchParams.delete("version");
        window.history.replaceState(null, "", url);
      }
      setTab(cardTab(url.searchParams.get("tab")));
    };
    window.addEventListener("popstate", restoreTab);
    return () => window.removeEventListener("popstate", restoreTab);
  }, [selection]);

  useEffect(() => {
    if (period === 0) return;
    let cancelled = false;
    api.participants().then((items) => { if (!cancelled) setParticipants(items); })
      .catch((error) => { if (!cancelled) setError(errorMessage(error)); });
    return () => { cancelled = true; };
  }, [api, period]);

  useEffect(() => {
    if (period === 0 || (view === "review" && !account.isReviewer)) return;
    const controller = new AbortController();
    const query = registerUrl(view, filters);
    api.risks(query, controller.signal).then((data) => {
      if (!controller.signal.aborted) {
        setList(data);
        setListError("");
        setKnownAssignees((previous) => new Map([...previous, ...listedAssignees(data)]));
      }
    }).catch((error) => {
      if (!controller.signal.aborted) setListError(errorMessage(error));
    });
    return () => controller.abort();
  }, [api, view, account.isReviewer, filters, period]);

  async function createRisk() {
    setError("");
    setMessage("");
    setCreating(true);
    try {
      const proposal = await api.createRisk();
      window.history.replaceState(null, "", riskLink(proposal.riskId, proposal.versionId, "card", "mine"));
      onViewChange("mine");
      setSelection({ riskId: proposal.riskId, versionId: proposal.versionId });
      setTab("card");
      showNotice("Черновик создан.", true);
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setCreating(false);
    }
  }

  function showNotice(message: string, refreshList = false) {
    setMessage(message);
    if (refreshList) setPeriod((previous) => previous + 1);
  }

  function update(next: Selection, message: string, refreshCard = true) {
    if (selection?.versionId !== next.versionId) {
      window.history.replaceState(null, "", riskLink(next.riskId, next.versionId, tab));
    }
    setSelection(next);
    showNotice(message, true);
    if (refreshCard) setCardPeriod((previous) => previous + 1);
  }

  function riskLink(riskId?: string, versionId?: string, section: CardTab = "card", targetView = view) {
    const query = registerUrl(targetView, filters);
    if (riskId) query.set("risk", riskId);
    if (versionId) query.set("version", versionId);
    if (section !== "card") query.set("tab", section);
    return `/?${query}`;
  }

  const currentList = list.view === view ? list : null;
  const backLink = view === "mine" && selection?.versionId
    ? `${riskLink()}&focusProposal=${encodeURIComponent(selection.versionId)}`
    : riskLink();

  function proposalLink(draft: Proposal) {
    return riskLink(draft.riskId, draft.versionId);
  }

  function reloadCard() {
    if (!confirmDiscard()) return;
    setReloadPeriod((previous) => previous + 1);
    setCardPeriod((previous) => previous + 1);
    showNotice("", true);
  }
  const assignees = new Map(Array.from(knownAssignees, ([id, assignee]) => [
    id, assignee.displayName + (assignee.active ? "" : " (Требуется замена)"),
  ]));
  for (const { id, displayName } of participants) assignees.set(id, displayName);
  if (filters.assignee && filters.assignee !== "needs-assignment" && !assignees.has(filters.assignee)) {
    assignees.set(filters.assignee, "Выбранный ответственный");
  }

  return <>
    <header className="page-header">
      <h1>{label}</h1>
      {!selection && <button className="primary" onClick={createRisk} disabled={creating}>＋ Предложить риск</button>}
    </header>
    {error && <p role="alert" className="error">{error}</p>}
    <p role="status" className="notice register-notice">{message}</p>
    {selection ? <>
      <a className="quiet back" href={backLink}>← К списку</a>
      <RiskCard key={`${selection.riskId}/${reloadPeriod}`}
        initial={cardPeriod === 0 && selection === initial.selection ? initial.card : undefined}
        refresh={cardPeriod} onReload={reloadCard} tab={tab}
        tabLink={(section) => riskLink(selection.riskId, selection.versionId, section)}
        onTabChange={(section) => {
          if (section === tab) return;
          window.history.pushState(null, "", riskLink(selection.riskId, selection.versionId, section));
          setTab(section);
        }}
        publishedLink={riskLink(selection.riskId, undefined, "card", view === "review" && !account.isReviewer ? "active" : view)}
        proposalLink={proposalLink}
        api={api} selection={selection} account={account} participants={participants} groups={groups} onUpdate={update} onNotice={showNotice}
        refreshParticipants={async () => setParticipants(await api.participants())} />
    </> : <>
      {publishedView && <form className={`panel filters ${view === "active" ? "active-filters" : ""}`} method="get" action="/" key={view}>
        <input type="hidden" name="view" value={view} />
        <label>Поиск<input name="q" type="search" placeholder="Название или описание" defaultValue={filters.q} /></label>
        <label><span id="filter-assignee">Ответственный</span><select aria-labelledby="filter-assignee" name="assignee" defaultValue={filters.assignee}>
          <option value="">Все ответственные</option>
          {view === "active" && <option value="needs-assignment">Требует назначения</option>}
          {Array.from(assignees, ([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select></label>
        <label><span id="filter-category">Категория</span><select aria-labelledby="filter-category" name="category" defaultValue={filters.category}>
          <option value="">Все категории</option>
          {Object.entries(categories).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select></label>
        <label><span id="filter-group">Группа</span><select aria-labelledby="filter-group" name="group" defaultValue={filters.group}>
          <option value="">Все группы</option>
          <option value="ungrouped">{noGroup}</option>
          {filters.group && filters.group !== "ungrouped" && !groups.some(({ id }) => id === filters.group) &&
            <option value={filters.group}>Выбранная группа</option>}
          <GroupOptions groups={groups} />
        </select></label>
        {view === "active" && <label className="check review-filter">
          <input type="checkbox" name="reviewRequired" value="true" defaultChecked={filters.reviewRequired === "true"} />
          Только требующие пересмотра
        </label>}
        <button className="primary">Найти</button>
      </form>}
      {listError && <div className="error" role="alert">{listError}{" "}
        <button onClick={() => { setListError(""); setPeriod(period + 1); }}>Повторить</button>
      </div>}
      {!currentList && !listError && <p role="status">Загружаем список…</p>}
      {currentList?.items.length === 0 && <div className="panel empty">
        <h2>{view === "review" ? "Очередь пуста" : "Записей пока нет"}</h2>
        {publishedView && ["q", "assignee", "category", "group", "reviewRequired"].some((key) => filters[key]) && <p className="muted">Попробуйте изменить поиск или фильтры.</p>}
      </div>}
      {currentList?.view === "active" && currentList.items.length > 0 &&
        <div className="stack">{groupSections(currentList.items).map(({ group, items }) =>
          <section key={group?.id ?? "ungrouped"} className="risk-group-section">
            <h2>{group?.name ?? noGroup}</h2>
            <RiskTable items={items} label={group?.name ?? noGroup} riskLink={riskLink} />
          </section>)}</div>}
      {currentList?.view === "archive" && currentList.items.length > 0 &&
        <RiskTable items={currentList.items} label={label} riskLink={riskLink} archived />}
      {currentList?.view === "mine" && currentList.items.length > 0 &&
        <PersonalProposals items={currentList.items} focusProposal={initial.focusProposal} riskLink={riskLink} />}
      {currentList?.view === "review" && currentList.items.length > 0 &&
        <div className="stack">{groupSections(currentList.items).map(({ group, items }) =>
          <section key={group?.id ?? "ungrouped"} className="risk-group-section">
            <h2>{group?.name ?? noGroup}</h2>
            <ProposalTable items={items} label={group?.name ?? noGroup} riskLink={riskLink} />
          </section>)}</div>}
    </>}
  </>;
}

function groupSections<T extends { group: RiskGroup | null }>(items: T[]) {
  const grouped = new Map<string, { group: RiskGroup; items: T[] }>();
  const ungrouped: T[] = [];
  for (const item of items) {
    if (item.group) {
      const section = grouped.get(item.group.id) ?? { group: item.group, items: [] };
      section.items.push(item);
      grouped.set(item.group.id, section);
    } else {
      ungrouped.push(item);
    }
  }
  const sections: { group: RiskGroup | null; items: T[] }[] =
    Array.from(grouped.values()).sort((left, right) => byGroupName(left.group, right.group));
  if (ungrouped.length > 0) sections.push({ group: null, items: ungrouped });
  return sections;
}

function RiskTable({ items, label, riskLink, archived = false }: {
  items: RiskSummary[]; label: string; riskLink: (id: string) => string; archived?: boolean;
}) {
  return <div className="panel table-wrap" tabIndex={archived ? undefined : 0} role={archived ? undefined : "region"}
    aria-label={archived ? undefined : label}>
    <table aria-label={label} className={archived ? undefined : "active-risk-table"}>
      {!archived && <colgroup>
        <col className="risk-title-column" /><col className="risk-assignee-column" /><col className="risk-likelihood-column" />
        <col className="risk-impact-column" /><col className="risk-priority-column" /><col className="risk-assessed-column" />
        <col className="risk-review-column" />
      </colgroup>}
      <thead><tr><th>Риск</th>{archived && <th>Группа</th>}<th>Ответственный</th><th>Вероятность</th><th>Влияние</th>
        <th>Приоритет</th><th>Дата оценки</th><th>{archived ? "Состояние" : "Пересмотр"}</th></tr></thead>
      <tbody>{items.map((item) => <tr key={item.riskId}>
        <th scope="row"><a className="text-button" href={riskLink(item.riskId)}>{item.title}</a>
          {item.hasOpenDraft && <small>Правка в работе</small>}</th>
        {archived && <td>{item.group?.name ?? noGroup}</td>}
        <td><AssigneeName assignee={item.assignee} /></td>
        <td>{item.likelihood}</td><td>{item.impact}</td>
        <td><PriorityBadge priority={item.priority} /></td>
        <td>{dateLabel(item.assessment.date)}</td>
        <td>{archived ? riskStates[item.riskState] : <>
          {dateLabel(item.assessment.reviewDueDate)}
          {item.assessment.reviewRequired && <span className="badge review-required">Требует пересмотра</span>}
        </>}</td>
      </tr>)}</tbody>
    </table>
  </div>;
}

function PersonalProposals({ items, focusProposal, riskLink }: {
  items: Proposal[];
  focusProposal?: string;
  riskLink: (riskId: string, versionId: string) => string;
}) {
  const focused = items.find((proposal) => proposal.versionId === focusProposal && proposal.status !== "APPROVED");
  const openStatus = focused?.status ??
    actionableProposalStatuses.find((status) => items.some((proposal) => proposal.status === status));
  return <div className="stack">
    {personalProposalStatuses.map((status) => {
      const proposals = items.filter((proposal) => proposal.status === status);
      if (!proposals.length) return null;
      proposals.sort((left, right) => proposalTitleOrder.compare(proposalTitle(left), proposalTitle(right)));
      return <details key={status} className="panel personal-proposals" open={status === openStatus}>
        <summary>{proposalStatuses[status]} <span className="badge">{proposals.length}</span></summary>
        <ul>
          {proposals.map((proposal) => {
            const state = proposal.fields.riskState;
            return <li key={proposal.versionId}>
              <a href={riskLink(proposal.riskId, proposal.versionId)}>{proposalTitle(proposal)}</a>
              {proposal.kind === "EDIT" && <small>
                {state === "REMOVED" || state === "MATERIALIZED" ? "Завершение риска" : "Правка"}
              </small>}
            </li>;
          })}
        </ul>
      </details>;
    })}
  </div>;
}

function ProposalTable({ items, label, riskLink }: {
  items: Proposal[];
  label: string;
  riskLink: (riskId: string, versionId: string) => string;
}) {
  return <div className="panel table-wrap" tabIndex={0} role="region" aria-label={label}>
    <table aria-label={label} className="review-proposal-table">
      <colgroup>
        <col className="proposal-title-column" /><col className="proposal-kind-column" />
        <col className="proposal-author-column" /><col className="proposal-status-column" />
      </colgroup>
      <thead><tr><th>Предложение</th><th>Вид</th><th>Автор</th><th>Статус</th></tr></thead>
      <tbody>{items.map((proposal) => <tr key={proposal.versionId}>
        <th scope="row"><a className="text-button" href={riskLink(proposal.riskId, proposal.versionId)}>
          {proposalTitle(proposal)}</a></th>
        <td>{proposal.kind === "FIRST" ? "Новый риск" : "Правка"}</td>
        <td>{proposal.author.displayName}</td><td><span className="badge">{proposalStatuses[proposal.status]}</span></td>
      </tr>)}</tbody>
    </table>
  </div>;
}
