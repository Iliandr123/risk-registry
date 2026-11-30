export function CommentAction({ label, disabled, onSubmit }: {
  label: string; disabled: boolean; onSubmit: (comment: string) => void;
}) {
  const [comment, setComment] = useState("");
  useUnsavedChanges(comment !== "");
  return <details className="disclosure">
    <summary>{label}</summary>
    <form className="stack" onSubmit={(event) => { event.preventDefault(); onSubmit(comment.trim()); }}>
      <label>Пояснение<textarea rows={2} value={comment} required disabled={disabled}
        onChange={(event) => setComment(event.target.value)} /></label>
      <button disabled={disabled || !comment.trim()}>{label}</button>
    </form>
  </details>;
}

import { useState, type FormEvent } from "react";
import {
  ApiError, errorMessage, type Account, type Api, type CompletionFields, type DraftAction, type Fields,
  type ProposalDetails, type ProposalOccurrenceSet, type ProposalSubmission, type ReviewEdits, type RiskGroup, type RiskOccurrence,
} from "./api";
import type { Selection } from "./read-card";
import {
  CompletionEditor, FieldDetails, FieldEditor, proposalStatuses, ReviewableFieldsEditor, riskStates, type ReviewableFields,
} from "./risk-fields";
import { publishedFieldLabels, publishedValue } from "./published-editor";
import { GroupSelect, noGroup } from "./risk-groups";
import { useRiskFormErrors } from "./risk-form";
import { useUnsavedChanges } from "./unsaved-changes";

const actionMessages = {
  return: "Предложение возвращено автору.",
  approve: "Версия утверждена.",
  withdraw: "Предложение отозвано.",
  unblock: "Предложение закрыто.",
};
const submissionMessage = "Предложение отправлено на ревью.";
const eventLabels: Record<ProposalDetails["events"][number]["action"], string> = {
  SUBMIT: "Отправлено на ревью", RETURN: "Возвращено автору", APPROVE: "Утверждено",
  WITHDRAW: "Отозвано", UNBLOCK: "Предложение закрыто",
  EDIT_CLOSED_BY_MIGRATION: "Правка закрыта при переходе на прямое редактирование",
};
const fieldLabels = { ...publishedFieldLabels, group: "Группа", riskState: "Состояние риска", closureReason: "Причина завершения" };
const eventDate = new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium", timeStyle: "long", timeZone: "UTC" });

export function ProposalCard({ api, account, proposal, publishedTitle, disabled, groups, occurrenceSet, onOccurrenceSet,
  onCheckOccurrences, onUpdate, onNotice, onReload, canUnblock }: {
  api: Api; account: Account; proposal: ProposalDetails; publishedTitle?: string; disabled: boolean;
  groups: RiskGroup[]; occurrenceSet: ProposalOccurrenceSet | null;
  onOccurrenceSet: (set: ProposalOccurrenceSet) => void; onCheckOccurrences: () => void;
  onUpdate: (selection: Selection, message: string, refreshCard?: boolean) => void;
  onNotice: (message: string, refreshList?: boolean) => void;
  onReload: () => void; canUnblock: boolean;
}) {
  const [fields, setFields] = useState(proposal.editableFields);
  const [reviewInput, setReviewInput] = useState<ReviewableFields | null>(null);
  const [reply, setReply] = useState(proposal.responseDraft ?? "");
  const [pending, setPending] = useState<ProposalSubmission | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const [approvalUncertain, setApprovalUncertain] = useState(false);
  const [needsCases, setNeedsCases] = useState(false);
  const { riskId, versionId, status, kind, author, latestSubmission, events } = proposal;
  const isAuthor = author.id === account.id;
  const editable = isAuthor && (status === "DRAFT" || status === "RETURNED");
  const reviewable = account.isReviewer && status === "IN_REVIEW";
  const open = status === "DRAFT" || status === "RETURNED" || status === "IN_REVIEW";
  const first = kind === "FIRST";
  const sentFields = latestSubmission?.fields;
  const reviewSource = account.active && reviewable && first
    ? (sentFields && "title" in sentFields ? sentFields : proposal.reviewFields) : undefined;
  const reviewChanged = reviewInput && Object.entries(reviewInput)
    .some(([key, value]) => value !== reviewSource?.[key as keyof ReviewableFields]);
  const locked = disabled || busy || conflict || confirmed;
  const { form, errors, setErrors, validate } = useRiskFormErrors(locked || !!pending);
  const visibleFields = fields ?? latestSubmission?.fields;
  const state = visibleFields?.riskState;
  const completion: CompletionFields | null = !first && (state === "REMOVED" || state === "MATERIALIZED")
    ? { riskState: state, closureReason: visibleFields?.closureReason ?? null } : null;
  const lastReturn = events.findLast((event) => event.action === "RETURN");
  const lastComment = events.at(-1);
  const replyDraft = status === "RETURNED" ? (reply.trim() ? reply : null) : undefined;
  const changed = fields && Object.entries(fields).some(([key, value]) => value !== proposal.editableFields?.[key as keyof Fields]);
  const replyChanged = status === "RETURNED" && reply !== (proposal.responseDraft ?? "");
  useUnsavedChanges(!confirmed && (
    (editable && (!!changed || replyChanged || !!pending)) || !!reviewChanged
  ));

  async function run(operation: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await operation();
    } catch (error) {
      if (reviewInput && (!(error instanceof ApiError) || error.status >= 500)) {
        setApprovalUncertain(true);
        setError("Результат утверждения неизвестен. Обновите карточку, чтобы проверить статус предложения.");
      } else {
        setError(errorMessage(error));
      }
      if (error instanceof ApiError) {
        setErrors(error.fieldErrors);
        if (error.status === 404 || (reviewInput && error.status === 409) ||
          error.code === "RISK_CONFLICT" || error.code === "PROPOSAL_REVISION_CONFLICT") {
          setConflict(true);
        }
      }
    } finally {
      setBusy(false);
    }
  }

  async function act(action: Exclude<DraftAction, "submit">, comment?: string, reviewEdits?: ReviewEdits) {
    await api.act(riskId, proposal, action, comment, reviewEdits);
    setConfirmed(true);
    onUpdate(action === "approve" ? { riskId } : { riskId, versionId }, actionMessages[action]);
  }

  function approveWithEdits(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked || !reviewInput || !reviewSource) return;
    setError("");
    onNotice("");
    if (!validate(true)) return;
    const { title, trigger, immediateEffect, userOrProductImpact, loss, likelihood, impact } = reviewInput;
    const reviewEdits: ReviewEdits = {
      title: title !== reviewSource.title ? title ?? undefined : undefined,
      trigger: trigger !== reviewSource.trigger ? trigger ?? undefined : undefined,
      immediateEffect: immediateEffect !== reviewSource.immediateEffect ? immediateEffect : undefined,
      userOrProductImpact: userOrProductImpact !== reviewSource.userOrProductImpact ? userOrProductImpact ?? undefined : undefined,
      loss: loss !== reviewSource.loss ? loss : undefined,
      likelihood: likelihood !== reviewSource.likelihood ? likelihood ?? undefined : undefined,
      impact: impact !== reviewSource.impact ? impact ?? undefined : undefined,
    };
    void run(() => act("approve", undefined, reviewEdits));
  }

  async function refreshCases() {
    try {
      onOccurrenceSet(await api.proposalOccurrences(proposal));
      setNeedsCases(false);
      onNotice("Список случаев обновлён. Сверьте записи перед отправкой.");
      onCheckOccurrences();
    } catch (error) {
      if (error instanceof ApiError && (error.code === "RISK_CONFLICT" || error.status === 404)) throw error;
      setError("Не удалось загрузить актуальные случаи. Повторите загрузку.");
    }
  }

  async function submit(attempt: ProposalSubmission) {
    try {
      await api.submitProposal(proposal, attempt);
    } catch (error) {
      if (error instanceof ApiError && error.status < 500) {
        setPending(null);
        if (error.code !== "OCCURRENCE_SET_REVISION_CONFLICT") throw error;
        setNeedsCases(true);
        await refreshCases();
        return;
      }
      setPending(attempt);
      const receipt = await api.submission(proposal, attempt.operationId).catch(() => null);
      if (!receipt) {
        setError("Результат отправки пока неизвестен. Повторите ту же отправку.");
        return;
      }
    }
    setPending(null);
    setConfirmed(true);
    onUpdate({ riskId, versionId }, submissionMessage);
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked || pending || !fields) return;
    const send = (event.nativeEvent as SubmitEvent).submitter?.getAttribute("value") === "submit";
    if (send && (needsCases || (first && !occurrenceSet))) return;
    setError("");
    onNotice("");
    if (!validate(send)) return;
    const input = completion ?? fields;
    if (send) {
      const attempt = { operationId: crypto.randomUUID(), expectedRevision: proposal.revision,
        expectedOccurrenceSetRevision: occurrenceSet?.occurrenceSetRevision, fields: input, responseDraft: replyDraft };
      void run(() => submit(attempt));
    } else if (changed || replyChanged) {
      void run(async () => {
        await api.saveDraft(proposal, input, replyDraft);
        setConfirmed(true);
        onUpdate({ riskId, versionId }, "Черновик сохранён.");
      });
    } else {
      onNotice("Черновик уже сохранён.");
    }
  }

  const sentTitle = latestSubmission && "title" in latestSubmission.fields ? latestSubmission.fields.title : null;
  const title = proposal.editableFields?.title ?? sentTitle ?? (!first ? publishedTitle : undefined);
  return <section className="panel risk-panel stack">
    <header className="proposal-heading">
      <div><div className="section-label">{first ? "Предложение нового риска" : "Предложение о завершении"}</div>
        <h2>{title || (editable ? "Без названия" : "Предложение")}</h2><small>Автор · {author.displayName}</small></div>
      <span className="badge card-status">Статус · {proposalStatuses[status]}</span>
    </header>
    {lastReturn && <div className="notice"><ReturnComment proposal={proposal} event={lastReturn} /></div>}
    {lastComment?.comment && lastComment !== lastReturn && <p className="notice">
      <strong>{eventLabels[lastComment.action]}</strong><br />{lastComment.comment}
    </p>}
    {reviewInput ? <form ref={form} noValidate onSubmit={approveWithEdits}>
      <fieldset className="stack" disabled={locked}>
        <ReviewableFieldsEditor fields={reviewInput} setFields={setReviewInput} requireComplete errors={errors} />
        <div className="actions">
          <button className="primary">Утвердить с правками</button>
          <button type="button" onClick={() => {
            setReviewInput(null);
            setErrors({});
            setError("");
            setApprovalUncertain(false);
          }}>Отмена</button>
        </div>
      </fieldset>
    </form> : editable && fields ? <form ref={form} noValidate onSubmit={save}>
      <fieldset className="stack" disabled={locked || !!pending}>
        {status === "RETURNED" && <label>Ответ на замечание<textarea rows={3} value={reply}
          onChange={(event) => setReply(event.target.value)} aria-describedby="proposal-reply-help" />
          <small id="proposal-reply-help" className="muted">До отправки ответ виден только вам.</small></label>}
        {first && <GroupSelect groups={groups} value={fields.groupId ?? null}
          onChange={(groupId) => setFields({ ...fields, groupId })} error={errors.groupId} />}
        {completion
          ? <CompletionEditor fields={completion} onChange={(values) => setFields({ ...fields, ...values })} errors={errors} />
          : <FieldEditor fields={fields} setFields={setFields} errors={errors} />}
        <div className="actions">
          <button className="primary" value="submit" disabled={needsCases || (first && !occurrenceSet)}>Отправить на ревью</button>
          <button value="save">Сохранить черновик</button>
        </div>
      </fieldset>
    </form> : visibleFields ? <>
      {first && <dl className="detail-metrics"><div><dt>Группа</dt><dd>{latestSubmission?.group?.name ?? noGroup}</dd></div></dl>}
      {completion ? <dl className="details">
        <div><dt>Состояние риска</dt><dd>{riskStates[completion.riskState]}</dd></div>
        <div><dt>Причина завершения</dt><dd>{completion.closureReason || "—"}</dd></div>
      </dl> : "likelihood" in visibleFields && <FieldDetails fields={visibleFields} />}
    </> : events.some(({ action }) => action === "SUBMIT") &&
      <p className="notice">Снимок последней отправки недоступен. События доступны во вкладке «История».</p>}
    {!editable && <ProposalComparison proposal={proposal} />}
    {error && <p className="error" role="alert">{error}</p>}
    {pending && <button className="primary" disabled={locked} onClick={() => run(() => submit(pending))}>
      Повторить отправку
    </button>}
    {needsCases && !conflict && <button disabled={locked} onClick={() => run(refreshCases)}>Загрузить актуальные случаи</button>}
    {(conflict || approvalUncertain) && <button disabled={busy || confirmed} onClick={onReload}>Обновить карточку</button>}
    {!reviewInput && <>
      <div className="actions">
        {reviewable && <button className="primary" disabled={locked} onClick={() => run(() => act("approve"))}>Утвердить</button>}
        {reviewSource && <button disabled={locked} onClick={() => setReviewInput(reviewSource)}>Внести правки</button>}
        {isAuthor && open && <button disabled={locked || !!pending} onClick={() => {
          if (window.confirm("Отозвать предложение?")) void run(() => act("withdraw"));
        }}>Отозвать предложение</button>}
      </div>
      {reviewable && <CommentAction label="Вернуть автору" disabled={locked} onSubmit={(comment) => run(() => act("return", comment))} />}
      {canUnblock && open && <CommentAction label="Снять блокировку правки" disabled={locked}
        onSubmit={(comment) => run(() => act("unblock", comment))} />}
      {account.isReviewer && first && (status === "IN_REVIEW" || status === "RETURNED") &&
        <CommentAction label="Закрыть предложение" disabled={locked || !!pending} onSubmit={(comment) => run(() => act("unblock", comment))} />}
    </>}
  </section>;
}

function ReturnComment({ proposal, event }: { proposal: ProposalDetails; event: ProposalDetails["events"][number] }) {
  const reply = proposal.events.find(({ reply }) => reply?.returnEventId === event.id)?.reply;
  return <>
    <p><strong>Замечание при возврате</strong><br /><span>{event.comment}</span></p>
    {reply && <p><strong>Ответ автора</strong><br /><span>{reply.text}</span></p>}
  </>;
}

export function ProposalDiscussion({ proposal }: { proposal: ProposalDetails }) {
  return <section className="panel risk-panel stack">
    <h2>История</h2>
    {proposal.events.length === 0 ? <p className="muted">Событий пока нет.</p> :
      <ol className="timeline">{proposal.events.slice().reverse().map((event) => <li key={event.id}>
        <strong>{eventLabels[event.action]}</strong>
        <small>{event.actor?.displayName ?? "Система"} · {eventDate.format(new Date(event.occurredAt))}</small>
        {event.action === "RETURN" ? <ReturnComment proposal={proposal} event={event} /> : event.comment && <p>{event.comment}</p>}
      </li>)}</ol>}
  </section>;
}

function comparisonValue(field: keyof typeof fieldLabels, value: NonNullable<ProposalDetails["comparison"]>["fields"][number]["before"]) {
  if (field === "group") return typeof value === "object" && value ? value.name : noGroup;
  if (value === "ACTIVE" || value === "REMOVED" || value === "MATERIALIZED") {
    if (field === "riskState") return riskStates[value];
  }
  return typeof value === "object" ? publishedValue(null) : publishedValue(value);
}

function OccurrenceValue({ item }: { item: RiskOccurrence }) {
  return <>{item.text && <p>{item.text}</p>}
    {item.url && <p><a href={item.url} target="_blank" rel="noreferrer">{item.url}</a></p>}</>;
}

function ProposalComparison({ proposal }: { proposal: ProposalDetails }) {
  const comparison = proposal.comparison;
  const submitCount = proposal.events.filter(({ action }) => action === "SUBMIT").length;
  if (submitCount < 2 && proposal.latestSubmission) return null;
  if (!comparison && submitCount === 0) return null;
  if (!comparison) return <p className="notice">Сравнение недоступно. Нет снимка одной из двух последних отправок.</p>;
  const { fields, addedOccurrences, changedOccurrences, removedOccurrences } = comparison;
  const occurrencesChanged = addedOccurrences.length || changedOccurrences.length || removedOccurrences.length;
  return <section className="stack" aria-label="Сравнение отправок">
    <h3>Изменения с прошлой отправки</h3>
    {!fields.length && !occurrencesChanged && <p>Поля и случаи не изменились</p>}
    {!fields.length && !!occurrencesChanged && <p>Изменились только случаи проявления.</p>}
    {fields.length > 0 && <dl className="details">
      {fields.map(({ field, before, after }) => <div key={field}>
        <dt>{fieldLabels[field]}</dt><dd>До · {comparisonValue(field, before)}</dd><dd>После · {comparisonValue(field, after)}</dd>
      </div>)}
    </dl>}
    {!!occurrencesChanged && <ul className="occurrences">
      {addedOccurrences.map((item) => <li key={item.id}><strong>Добавлен случай</strong><OccurrenceValue item={item} /></li>)}
      {changedOccurrences.map(({ before, after }) => <li key={after.id}><strong>Изменён случай</strong>
        <dl><dt>До</dt><dd><OccurrenceValue item={before} /></dd><dt>После</dt><dd><OccurrenceValue item={after} /></dd></dl>
      </li>)}
      {removedOccurrences.map((item) => <li key={item.id}><strong>Удалён случай</strong><OccurrenceValue item={item} /></li>)}
    </ul>}
  </section>;
}
