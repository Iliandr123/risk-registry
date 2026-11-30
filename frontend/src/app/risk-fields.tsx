import { useId } from "react";
import type { Assignee, Category, CompletionFields, Fields, Priority, ProposalStatus, PublishedRisk, ReviewEdits, RiskState } from "./api";
import { RiskFormField, type FieldErrors } from "./risk-form";

export const categories: Record<Category, string> = { LOW: "Низкий", MEDIUM: "Средний", HIGH: "Высокий" };
export const riskStates: Record<RiskState, string> = { ACTIVE: "Активен", REMOVED: "Снят", MATERIALIZED: "Реализовался" };
export const proposalStatuses: Record<ProposalStatus, string> = {
  DRAFT: "Черновик", IN_REVIEW: "На ревью", RETURNED: "Возвращено",
  APPROVED: "Утверждено", WITHDRAWN: "Отозвано", CLOSED: "Закрыто",
};

const calendar = new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium", timeZone: "UTC" });
export const dateLabel = (value: string) => calendar.format(new Date(value + "T00:00:00Z"));

export function AssigneeName({ assignee }: { assignee: Assignee | null }) {
  return assignee ? <>{assignee.displayName}{!assignee.active && <small className="overdue">Требуется замена</small>}</>
    : <>Не назначен</>;
}

export function PriorityBadge({ priority }: { priority: Priority }) {
  return <><span className={`badge ${priority.category.toLowerCase()}`}>{priority.score} · {categories[priority.category]}</span>
    {priority.criticalImpact && <small className="overdue">Критические последствия</small>}</>;
}

function previewPriority({ likelihood, impact }: Pick<Fields, "likelihood" | "impact">): Priority | null {
  if (likelihood === null || impact === null || ![likelihood, impact].every((score) =>
    Number.isInteger(score) && score >= 1 && score <= 10)) return null;
  const score = likelihood * impact;
  return { score, category: score < 20 ? "LOW" : score < 40 ? "MEDIUM" : "HIGH", criticalImpact: impact >= 9 };
}

export const descriptionLabels = {
  trigger: "Если…",
  immediateEffect: "То…",
  userOrProductImpact: "В результате…",
  loss: "Тогда…",
};

const descriptionFields = [
  { key: "trigger", required: true,
    placeholder: "Что может произойти и при каких условиях? Какой части продукта это касается?" },
  { key: "immediateEffect", required: false,
    placeholder: "Что сразу нарушится в работе системы или процесса, если это произойдёт?" },
  { key: "userOrProductImpact", required: true,
    placeholder: "Что изменится для пользователей или продукта? Какое действие станет недоступно, усложнится или даст результат позже?" },
  { key: "loss", required: false,
    placeholder: "Кто и что потеряет? Опишите потери словами и добавьте масштаб, если он известен." },
] as const satisfies readonly { key: keyof typeof descriptionLabels; required: boolean; placeholder: string }[];

function Tracker({ value }: { value: string }) {
  return /^https?:\/\//i.test(value)
    ? <a href={value} target="_blank" rel="noreferrer">{value}</a>
    : <>{value}</>;
}

export function FieldDetails({ fields, owner, priority }: {
  fields: Fields | PublishedRisk["snapshot"]; owner?: Assignee | null; priority?: Priority;
}) {
  const score = priority ?? previewPriority(fields);
  return <div className="details">
    <dl className="details description-chain">
      {descriptionFields.map(({ key, placeholder }) => <div key={key}>
        <dt>{descriptionLabels[key]}</dt>
        <dd>{fields[key]?.trim() ? fields[key] : <span className="muted">{placeholder}</span>}</dd>
      </div>)}
    </dl>
    <dl className="detail-metrics">
      {owner && <div><dt>Прежний владелец</dt><dd>{owner.displayName}{!owner.active && <small className="overdue">Отключён</small>}</dd></div>}
      <div><dt>Вероятность</dt><dd>{fields.likelihood ?? "—"}</dd></div>
      <div><dt>Влияние</dt><dd>{fields.impact ?? "—"}</dd></div>
      <div><dt>Приоритет</dt><dd>{score ? <PriorityBadge priority={score} /> : "—"}</dd></div>
    </dl>
    <dl className="details">
      <div><dt>Решение и меры</dt><dd>{fields.decisionNote || "—"}</dd></div>
      {fields.trackerUrl && <div><dt>Ссылка на трекер</dt><dd><Tracker value={fields.trackerUrl} /></dd></div>}
      <div><dt>Состояние риска</dt><dd>{riskStates[fields.riskState]}</dd></div>
      {fields.closureReason && <div><dt>Причина завершения</dt><dd>{fields.closureReason}</dd></div>}
    </dl>
  </div>;
}

export function CompletionEditor({ fields, onChange, errors = {} }: {
  fields: CompletionFields; onChange: (fields: CompletionFields) => void;
  errors?: FieldErrors;
}) {
  return <>
    <p className="muted">{draftRequirements}</p>
    <RiskFormField name="riskState" label="Состояние риска" error={errors.riskState}>{(control) =>
      <select {...control} value={fields.riskState} onChange={(event) => onChange({
        ...fields, riskState: event.target.value === "REMOVED" ? "REMOVED" : "MATERIALIZED",
      })}>
        <option value="REMOVED">{riskStates.REMOVED}</option>
        <option value="MATERIALIZED">{riskStates.MATERIALIZED}</option>
      </select>}
    </RiskFormField>
    <RiskFormField name="closureReason" label="Причина завершения" required error={errors.closureReason}>{(control) =>
      <textarea {...control} rows={2} value={fields.closureReason ?? ""} onChange={(event) => onChange({
        ...fields, closureReason: event.target.value || null,
      })} />}
    </RiskFormField>
  </>;
}

const requiredFields = "Поля со звёздочкой обязательны.";
const draftRequirements = "Поля со звёздочкой нужны для отправки на ревью. Черновик можно сохранить частично.";

export type ReviewableFields = Pick<Fields, keyof ReviewEdits>;

export function ReviewableFieldsEditor({ fields, setFields, requireComplete, errors = {} }: {
  fields: ReviewableFields;
  setFields: (fields: ReviewableFields) => void;
  requireComplete: boolean;
  errors?: FieldErrors;
}) {
  const id = useId();
  const [likelihood, impact] = [fields.likelihood, fields.impact];
  const priority = previewPriority({ likelihood, impact });

  function textInput(key: keyof typeof descriptionLabels | "title") {
    return { value: fields[key] ?? "", onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      setFields({ ...fields, [key]: event.target.value || null }) };
  }

  function scoreInput(key: "likelihood" | "impact", label: string) {
    return <RiskFormField name={key} label={label} required error={errors[key]} description={id + "-" + key + "-guide"}>{(control) =>
      <input {...control} type="number" min={1} max={10} step={1} value={fields[key] ?? ""}
        onChange={(event) => setFields({ ...fields, [key]: event.target.value === "" ? null : event.target.valueAsNumber })} />}
    </RiskFormField>;
  }

  return <>
    <p className="muted">{requireComplete ? requiredFields : draftRequirements}</p>
    <RiskFormField name="title" label="Название" required error={errors.title}>{(control) =>
      <input {...control} {...textInput("title")} />}
    </RiskFormField>
    <div className="stack description-chain">
      {descriptionFields.map(({ key, required, placeholder }) => <RiskFormField key={key} name={key}
        label={descriptionLabels[key]} required={required} error={errors[key]}>{(control) =>
        <textarea {...control} rows={3} placeholder={placeholder} {...textInput(key)} />}
      </RiskFormField>)}
    </div>
    <div className="form-grid">
      <div className="stack">
        {scoreInput("likelihood", "Вероятность")}
        <small id={id + "-likelihood-guide"}>На ближайшие три месяца. 1 ≈ 10%, 5 ≈ 50%, 10 ≈ 100%.</small>
      </div>
      <div className="stack">
        {scoreInput("impact", "Влияние")}
        <small id={id + "-impact-guide"}>1 — единичное неудобство, 3 — ограниченное ухудшение, 5 — существенное ухудшение ключевого сценария,
          7 — недоступность ключевого сценария для многих, 10 — угроза жизнеспособности продукта.</small>
      </div>
    </div>
    <p className="muted">Учитывайте действующие меры. Запланированные меры учитываются после внедрения.</p>
    {priority && <p><PriorityBadge priority={priority} /></p>}
  </>;
}

export function FieldEditor({ fields, setFields, published = false, errors = {} }: {
  fields: Fields;
  setFields: (fields: Fields) => void;
  published?: boolean;
  errors?: FieldErrors;
}) {
  function textInput(key: "decisionNote" | "trackerUrl" | "closureReason") {
    return { value: fields[key] ?? "", onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      setFields({ ...fields, [key]: event.target.value || null }) };
  }

  return <>
    <ReviewableFieldsEditor fields={fields} setFields={(values) => setFields({ ...fields, ...values })}
      requireComplete={published} errors={errors} />
    <RiskFormField name="decisionNote" label="Решение и меры" error={errors.decisionNote}>{(control) =>
      <textarea {...control} rows={3} {...textInput("decisionNote")} />}
    </RiskFormField>
    <RiskFormField name="trackerUrl" label="Ссылка на трекер" error={errors.trackerUrl}>{(control) =>
      <input {...control} type="url" {...textInput("trackerUrl")} />}
    </RiskFormField>
    {!published && <>
      <RiskFormField name="riskState" label="Состояние риска" error={errors.riskState}>{(control) =>
        <select {...control} value={fields.riskState} onChange={(event) => {
        const riskState = event.target.value as RiskState;
        setFields({ ...fields, riskState, closureReason: riskState === "ACTIVE" ? null : fields.closureReason });
      }}>
        {Object.entries(riskStates).filter(([value]) => value === "ACTIVE" || value === fields.riskState)
          .map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>}
      </RiskFormField>
      {fields.riskState !== "ACTIVE" && <RiskFormField name="closureReason" label="Причина завершения" required error={errors.closureReason}>{(control) =>
        <textarea {...control} rows={2} {...textInput("closureReason")} />}
      </RiskFormField>}
    </>}
  </>;
}
