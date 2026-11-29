import { useEffect, useRef, useState } from "react";
import {
  ApiError, errorMessage, type Account, type Api, type CompletionFields, type Participant,
  type Proposal, type ProposalOccurrenceSet, type PublishedRisk, type RiskGroup, type RiskHistory,
} from "./api";
import { AssigneeName, CompletionEditor, dateLabel, FieldDetails, riskStates } from "./risk-fields";
import {
  canEditPublished, manualReviewDateLabel, PublishedEditor, publishedFieldLabels, publishedValue, reviewDateValue,
} from "./published-editor";
import { RiskOccurrences } from "./risk-occurrences";
import { GroupSelect, noGroup } from "./risk-groups";
import { useRiskFormErrors } from "./risk-form";
import type { CardTab } from "./navigation";
import { readCard, type Card, type Selection } from "./read-card";
import { useUnsavedChanges } from "./unsaved-changes";
import { CommentAction, ProposalCard, ProposalDiscussion } from "./proposal-card";

type Update = (selection: Selection, message: string, refreshCard?: boolean) => void;
type Notice = (message: string, refreshList?: boolean) => void;

const events: Record<RiskHistory["events"][number]["action"], string> = {
  SUBMIT: "Отправлено на ревью", RETURN: "Возвращено автору", APPROVE: "Утверждено",
  WITHDRAW: "Отозвано", UNBLOCK: "Предложение закрыто", CONFIRM_ASSESSMENT: "Оценка подтверждена",
  ASSIGNMENT_CHANGED: "Назначение изменено", ASSIGNMENT_MIGRATED: "Перенесено из прежнего реестра",
  GROUP_CHANGED: "Группа изменена", FIELDS_UPDATED: "Поля изменены",
  EDIT_CLOSED_BY_MIGRATION: "Правка закрыта при переходе на прямое редактирование",
};
const eventDate = new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium", timeStyle: "long", timeZone: "UTC" });
const initialCompletion: CompletionFields = { riskState: "REMOVED", closureReason: null };

export function RiskCard({ api, selection, account, participants, groups, refreshParticipants, onUpdate, onNotice,
  initial, refresh, onReload: reload, tab, tabLink, onTabChange, publishedLink, proposalLink }: {
  api: Api; selection: Selection; account: Account; participants: Participant[]; onUpdate: Update; initial?: Card;
  onNotice: Notice;
  refresh: number;
  onReload: () => void;
  tab: CardTab;
  tabLink: (tab: CardTab) => string;
  onTabChange: (tab: CardTab) => void;
  publishedLink: string;
  proposalLink: (draft: Proposal) => string;
  groups: RiskGroup[];
  refreshParticipants: () => Promise<void>;
}) {
  const [card, setCard] = useState<Card | null>(initial ?? null);
  const [loadedRefresh, setLoadedRefresh] = useState(refresh);
  const [error, setError] = useState("");
  const [loadingError, setLoadingError] = useState("");
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [editingPublished, setEditingPublished] = useState(false);
  const [completion, setCompletion] = useState<CompletionFields | null>(null);
  const [editingAssignment, setEditingAssignment] = useState(false);
  const [candidate, setCandidate] = useState<string | null>(null);
  const [editingGroup, setEditingGroup] = useState(false);
  const [groupId, setGroupId] = useState<string | null>(null);
  const { form: completionForm, errors: completionErrors, setErrors: setCompletionErrors } = useRiskFormErrors(busy || conflict);
  const [completionError, setCompletionError] = useState("");
  const confirmDialog = useRef<HTMLDialogElement>(null);
  const { riskId, versionId } = selection;

  useEffect(() => {
    if (initial) return;
    let cancelled = false;
    readCard(api, selection)
      .then((data) => {
        if (cancelled) return;
        setCard(data);
        setLoadedRefresh(refresh);
        setLoadingError("");
      })
      .catch((error) => { if (!cancelled) setLoadingError(errorMessage(error)); });
    return () => { cancelled = true; };
  }, [api, selection, initial, refresh]);

  function setProposalOccurrences(proposalOccurrences: ProposalOccurrenceSet) {
    setCard((current) => {
      if (current?.proposal?.versionId !== versionId || !current?.proposalOccurrences ||
          current.proposalOccurrences.occurrenceSetRevision > proposalOccurrences.occurrenceSetRevision) return current;
      return { ...current, proposalOccurrences };
    });
  }

  const published = card?.published;
  const assignmentAtOpen = participants.some(({ id }) => id === published?.assignee?.id) && published?.assignee?.active
    ? published.assignee.id : null;
  useUnsavedChanges(
    (editingGroup && groupId !== (published?.group?.id ?? null)) ||
    (editingAssignment && (candidate || null) !== assignmentAtOpen) ||
    (completion !== null && (completion.riskState !== initialCompletion.riskState || !!completion.closureReason)),
  );

  async function run(operation: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await operation();
    } catch (error) {
      setError(errorMessage(error));
      if (error instanceof ApiError && (error.code === "RISK_CONFLICT" || error.status === 404)) setConflict(true);
    } finally {
      setBusy(false);
    }
  }

  function saveAssignment(published: PublishedRisk, assigneeId: string | null) {
    return run(async () => {
      let updated: PublishedRisk;
      try {
        updated = await api.assign(riskId, { assigneeId, expectedAssignmentRevision: published.assignmentRevision });
      } catch (error) {
        if (!(error instanceof ApiError) || error.code !== "ASSIGNEE_INACTIVE") throw error;
        setCandidate(null);
        const message = "Выбранный участник больше недоступен. Выберите активного участника или снимите назначение.";
        try {
          await refreshParticipants();
          setError(message);
        } catch {
          setError(message + " Не удалось обновить список участников.");
          setConflict(true);
        }
        return;
      }
      setCard((current) => current?.published ? { ...current, published: updated } : current);
      setEditingAssignment(false);
      onUpdate(selection, "Назначение сохранено.", false);
      try {
        const history = await api.history(riskId);
        setCard((current) => current && { ...current, history });
      } catch (error) {
        setError(errorMessage(error));
        setConflict(true);
      }
    });
  }

  function saveGroup(published: PublishedRisk) {
    return run(async () => {
      const updated = await api.changeGroup(riskId, { groupId, expectedGroupRevision: published.groupRevision });
      setCard((current) => current?.published ? { ...current, published: updated } : current);
      setEditingGroup(false);
      onUpdate(selection, "Группа сохранена.", false);
      try {
        const history = await api.history(riskId);
        setCard((current) => current && { ...current, history });
      } catch (error) {
        setError(errorMessage(error));
        setConflict(true);
      }
    });
  }

  async function publishedSaved(updated: PublishedRisk, changed: boolean) {
    setEditingPublished(false);
    setCard((current) => current?.published ? { ...current, published: updated } : current);
    onUpdate(selection, changed ? "Изменения опубликованы." : "Опубликованные поля уже актуальны.", false);
    await run(async () => {
      const history = await api.history(riskId);
      setCard((current) => current && { ...current, history });
    });
  }

  function confirmAssessment(versionId: string) {
    return run(async () => {
      const confirmed = await api.confirm(riskId, versionId);
      setCard((current) => current?.published ? { ...current, published: confirmed } : current);
      onUpdate(selection, "Оценка подтверждена.", false);
      const history = await api.history(riskId);
      setCard((current) => current && { ...current, history });
    });
  }

  if (loadingError) return <div role="alert" className="error">{loadingError} <button onClick={reload}>Повторить</button></div>;
  if (!card) return <p role="status">Загружаем карточку…</p>;
  const { currentDraft, history, occurrences, proposalOccurrences } = card;
  const proposal = card.proposal?.versionId === versionId ? card.proposal : null;
  const first = proposal?.kind === "FIRST";
  const proposalItems = proposalOccurrences?.items ?? proposal?.latestSubmission?.occurrences;
  const snapshot = published?.snapshot;
  const manualReviewDate = published?.assessment.manualReviewDate;
  const unblock = published?.unblock;
  const candidates = participants.filter(({ id }) => id !== published?.assignee?.id || published.assignee.active);
  const selectedCandidate = candidate === "" || candidates.some(({ id }) => id === candidate) ? candidate : null;
  const canManage = snapshot?.riskState === "ACTIVE" && (account.isReviewer || account.isAdmin);
  const tabs: { id: CardTab; label: string }[] = [{ id: "card", label: "Карточка" }];
  if ((first && proposalItems) || (published && occurrences)) tabs.push({ id: "occurrences", label: "Случаи проявления" });
  if (versionId ? proposal : history) tabs.push({ id: "history", label: "История" });
  const visibleTab = tabs.some(({ id }) => id === tab) ? tab : "card";

  return <div className="stack">
    <div className="card-id">ID риска <code>{riskId}</code></div>
    {published && versionId && <a className="context-link" href={publishedLink}>Открыть опубликованный риск</a>}
    {published && !versionId && currentDraft &&
      <a className="context-link" href={proposalLink(currentDraft)}>Открыть предложение</a>}
    <nav className="card-tabs" aria-label="Разделы карточки">
      {tabs.map(({ id, label }) => <a key={id} id={`risk-tab-${id}`} href={tabLink(id)}
        aria-current={id === visibleTab ? "page" : undefined} onClick={(event) => {
          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          onTabChange(id);
        }}>{label}</a>)}
    </nav>
    {error && <p className="error" role="alert">{error}</p>}
    {conflict && <button onClick={reload}>Обновить карточку</button>}
    <div role="tabpanel" aria-labelledby="risk-tab-card" hidden={visibleTab !== "card"}>
    {(versionId ? !proposal : !published) && <p className="notice" role="status">Карточка недоступна.</p>}
    {!versionId && published && snapshot && <section className="panel risk-panel stack">
      <header className="proposal-heading">
        <div><div className="section-label">Опубликованная версия</div>
          <h2>{editingPublished ? "Редактирование риска" : snapshot.title}</h2></div>
        <span className="badge card-status">Статус · {riskStates[snapshot.riskState]}</span>
      </header>
      <dl className="detail-metrics">
        <div><dt>Группа</dt><dd>{published.group?.name ?? noGroup}</dd></div>
        <div><dt>Ответственный</dt><dd><AssigneeName assignee={published.assignee} /></dd></div>
        <div><dt>Предложил</dt><dd>{published.author.displayName}</dd></div>
      </dl>
      {canManage && (editingGroup ? <form onSubmit={(event) => {
        event.preventDefault();
        void saveGroup(published);
      }}>
        <fieldset className="stack" disabled={busy || conflict || editingPublished}>
          <GroupSelect groups={groups} value={groupId} onChange={setGroupId} />
          <div className="actions">
            <button className="primary">Сохранить группу</button>
            <button type="button" onClick={() => { setEditingGroup(false); setError(""); }}>Отмена</button>
          </div>
        </fieldset>
      </form> : <div className="actions"><button disabled={busy || conflict || editingPublished} onClick={() => {
        setGroupId(published.group?.id ?? null);
        setEditingGroup(true);
      }}>Изменить группу</button></div>)}
      {canManage && (
        editingAssignment ? <form className="stack" onSubmit={(event) => {
          event.preventDefault();
          if (selectedCandidate !== null) void saveAssignment(published, selectedCandidate || null);
        }}>
          <fieldset className="stack" disabled={busy || conflict || editingPublished}>
            <label>Выбор ответственного
              <select value={selectedCandidate ?? "choose"} onChange={(event) => setCandidate(event.target.value)}>
                <option value="choose" disabled>Выберите участника</option>
                <option value="">Снять назначение</option>
                {candidates.map(({ id, displayName }) => <option key={id} value={id}>{displayName}</option>)}
              </select>
            </label>
            <div className="actions">
              <button className="primary" disabled={selectedCandidate === null}>Сохранить назначение</button>
              <button type="button" onClick={() => { setEditingAssignment(false); setError(""); }}>Отмена</button>
            </div>
          </fieldset>
        </form> : <div className="actions"><button disabled={busy || conflict || editingPublished} onClick={() => {
          const current = candidates.find(({ id }) => id === published.assignee?.id);
          setCandidate(current?.id ?? null);
          setEditingAssignment(true);
        }}>{published.assignee ? "Изменить назначение" : "Назначить ответственного"}</button></div>
      )}
      {editingPublished ? <PublishedEditor api={api} risk={published} account={account}
        onSaved={publishedSaved} onCancel={(refresh) => {
          setEditingPublished(false);
          if (refresh) onUpdate(selection, "");
        }} /> : <FieldDetails fields={snapshot} priority={snapshot.priority} />}
      <div className="assessment">
        <span>Дата оценки <strong>{dateLabel(published.assessment.date)}</strong></span>
        {snapshot.riskState === "ACTIVE" && <span>
          Следующий пересмотр <strong>{dateLabel(published.assessment.reviewDueDate)}</strong>
          {manualReviewDate && " · Назначен вручную"}
        </span>}
        {published.assessment.reviewRequired && <strong className="overdue">Требует пересмотра</strong>}
      </div>
      {published.hasOpenDraft && <p className="notice">Предложение о завершении в работе{unblock && ` · ${unblock.authorDisplayName}`}</p>}
      <div className="actions">
        {!editingPublished && canEditPublished(account, published) && <button className="primary"
          disabled={busy || conflict || editingGroup || editingAssignment || !!completion}
          onClick={() => { setError(""); setEditingPublished(true); }}>Редактировать</button>}
        {!editingPublished && snapshot.riskState === "ACTIVE" && !published.hasOpenDraft && !completion &&
          <button disabled={busy || conflict || editingGroup || editingAssignment} onClick={() => {
            setCompletionError("");
            setCompletionErrors({});
            setCompletion(initialCompletion);
          }}>
            Завершить риск
          </button>}
        {!editingPublished && snapshot.riskState === "ACTIVE" && account.isReviewer &&
          <button disabled={busy || conflict} onClick={() => {
            if (manualReviewDate) confirmDialog.current?.showModal();
            else void confirmAssessment(snapshot.versionId);
          }}>Подтвердить оценку</button>}
      </div>
      {!editingPublished && snapshot.riskState === "ACTIVE" && account.isReviewer && manualReviewDate &&
        <dialog ref={confirmDialog} className="confirmation" aria-labelledby="confirm-assessment-title"
          aria-describedby="confirm-assessment-message">
          <div className="stack">
            <h3 id="confirm-assessment-title">Снять ручную дату пересмотра?</h3>
            <p id="confirm-assessment-message">При подтверждении оценки дата {dateLabel(manualReviewDate)} будет снята.
              Новый срок наступит через три месяца от даты подтверждения.</p>
            <div className="actions">
              <button onClick={() => confirmDialog.current?.close()}>Отмена</button>
              <button className="primary" onClick={() => {
                confirmDialog.current?.close();
                void confirmAssessment(snapshot.versionId);
              }}>Подтвердить оценку и снять дату</button>
            </div>
          </div>
        </dialog>}
      {completion && !editingPublished && snapshot.riskState === "ACTIVE" && !published.hasOpenDraft &&
        <form ref={completionForm} onSubmit={(event) => {
          event.preventDefault();
          if (busy || conflict) return;
          setCompletionErrors({});
          setCompletionError("");
          onNotice("");
          void run(async () => {
            try {
              const draft = await api.openCompletion(riskId, { expectedPublishedVersionId: snapshot.versionId, ...completion });
              setCompletion(null);
              onUpdate({ riskId, versionId: draft.versionId }, "Черновик завершения создан.");
            } catch (error) {
              setCompletionError(errorMessage(error));
              if (error instanceof ApiError) {
                setCompletionErrors(error.fieldErrors);
                if (error.code === "RISK_CONFLICT" || error.status === 404) setConflict(true);
              }
            }
          });
        }}>
          <fieldset className="stack" disabled={busy || conflict}>
            <legend>Завершить риск</legend>
            <CompletionEditor fields={completion} onChange={setCompletion} errors={completionErrors} />
            {completionError && <p className="error" role="alert">{completionError}</p>}
            <div className="actions">
              <button className="primary">Создать черновик завершения</button>
              <button type="button" onClick={() => setCompletion(null)}>Отмена</button>
            </div>
          </fieldset>
        </form>}
      {unblock && !editingPublished && <CommentAction label="Снять блокировку правки" disabled={busy || conflict} onSubmit={(comment) =>
        run(async () => {
          await api.act(riskId, unblock, "unblock", comment);
          onUpdate({ riskId }, "Блокировка правки снята.");
        })} />}
    </section>}
    {proposal && <ProposalCard key={`${proposal.versionId}/${loadedRefresh}`} api={api}
      account={account} proposal={proposal} publishedTitle={snapshot?.title}
      disabled={busy || conflict || editingPublished} groups={groups}
      occurrenceSet={proposalOccurrences} onOccurrenceSet={setProposalOccurrences}
      onCheckOccurrences={() => onTabChange("occurrences")}
      onUpdate={onUpdate} onNotice={onNotice} onReload={reload} canUnblock={unblock?.versionId === proposal.versionId} />}
    </div>
    {first && proposalItems && <div role="tabpanel" aria-labelledby="risk-tab-occurrences" hidden={visibleTab !== "occurrences"}>
      <RiskOccurrences key={`${proposal.versionId}/${proposal.status}`} api={api} riskId={riskId} account={account}
        active={!!proposalOccurrences} initial={{ items: proposalItems, nextCursor: null }} onReload={reload}
        proposal={{ address: proposal, current: proposalOccurrences, onChange: setProposalOccurrences }} />
    </div>}
    {!first && published && occurrences && <div role="tabpanel" aria-labelledby="risk-tab-occurrences" hidden={visibleTab !== "occurrences"}>
      <RiskOccurrences api={api} riskId={riskId} account={account}
        active={published.snapshot.riskState === "ACTIVE"} initial={occurrences} onReload={reload} />
    </div>}
    {(versionId ? proposal : history) && <div role="tabpanel" aria-labelledby="risk-tab-history" hidden={visibleTab !== "history"}>
      {proposal ? <ProposalDiscussion proposal={proposal} /> : history && <History history={history} />}
    </div>}
  </div>;
}

function History({ history }: { history: RiskHistory }) {
  return <section className="panel risk-panel stack">
    <h2>История</h2>
    {history.events.length === 0 && <p className="muted">Событий пока нет.</p>}
    {history.events.length > 0 && <ol className="timeline">{history.events.slice().reverse().map((event, index) => {
      const closed = event.action === "EDIT_CLOSED_BY_MIGRATION"
        ? history.closedProposals?.find((proposal) => proposal.versionId === event.versionId) : undefined;
      return <li key={`${event.versionId}/${index}`}>
        <strong>{events[event.action]}</strong>
        <small>{event.actor?.displayName ?? "Система"} · {eventDate.format(new Date(event.occurredAt))}</small>
        {(event.action === "ASSIGNMENT_CHANGED" || event.action === "ASSIGNMENT_MIGRATED") &&
          <p>{event.previousAssignee?.displayName ?? "Не назначен"} → {event.newAssignee?.displayName ?? "Не назначен"}</p>}
        {event.action === "APPROVE" && event.initialGroupName !== undefined &&
          <dl><dt>Группа при публикации</dt><dd>{event.initialGroupName ?? noGroup}</dd></dl>}
        {event.action === "GROUP_CHANGED" &&
          <p>{event.previousGroupName ?? noGroup} → {event.newGroupName ?? noGroup}</p>}
        {event.action === "FIELDS_UPDATED" && <dl className="details">
          {event.changes?.map(({ field, previousValue, newValue }) => {
            const formatValue = field === "manualReviewDate" ? reviewDateValue : publishedValue;
            return <div key={field}>
              <dt>{field === "manualReviewDate" ? manualReviewDateLabel : publishedFieldLabels[field]}</dt>
              <dd>{formatValue(previousValue)} → {formatValue(newValue)}</dd>
            </div>;
          })}
        </dl>}
        {event.action === "CONFIRM_ASSESSMENT" && event.removedManualReviewDate &&
          <p>Снята ручная дата пересмотра · {dateLabel(event.removedManualReviewDate)}</p>}
        {event.comment && <p>{event.comment}</p>}
        {closed && <details className="disclosure">
          <summary>Закрытая правка · {closed.fields.title || "Без названия"}</summary>
          <p>Автор · {closed.author.displayName}</p>
          <FieldDetails fields={closed.fields} />
        </details>}
      </li>;
    })}</ol>}
    {history.publishedVersions.length > 0 && <h3>Утверждённые версии</h3>}
    {history.publishedVersions.slice().reverse().map((snapshot, index, versions) =>
      <details key={snapshot.versionId} className="disclosure">
        <summary>Версия {versions.length - index} · {snapshot.title}</summary>
        <FieldDetails fields={snapshot} owner={snapshot.owner} priority={snapshot.priority} />
      </details>)}
  </section>;
}
