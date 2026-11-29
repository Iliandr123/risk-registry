import { useEffect, useId, useRef, useState, type ReactNode } from "react";

export type FieldErrors = Record<string, string>;

type ControlProps = {
  name: string;
  "data-required"?: boolean;
  "aria-labelledby": string;
  "aria-describedby"?: string;
  "aria-invalid"?: true;
};

export function RiskFormField({ name, label, required, error, description, children }: {
  name: string; label: string; required?: boolean; error?: string; description?: string;
  children: (props: ControlProps) => ReactNode;
}) {
  const id = useId();
  return <label>
    <span id={id}>{label}{required && <> <strong className="required-mark">*</strong></>}</span>
    {children({
      name,
      "data-required": required,
      "aria-labelledby": id,
      "aria-describedby": [description, error ? id + "-error" : undefined].filter(Boolean).join(" ") || undefined,
      "aria-invalid": error ? true : undefined,
    })}
    {error && <small id={id + "-error"} className="field-error">{error}</small>}
  </label>;
}

export function useRiskFormErrors(locked: boolean) {
  const form = useRef<HTMLFormElement>(null);
  const [errors, setErrors] = useState<FieldErrors>({});

  useEffect(() => {
    if (!locked) form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [errors, locked]);

  function validate(requireComplete: boolean) {
    const errors: FieldErrors = {};
    for (const field of form.current?.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
      "input[name], textarea[name], select[name]",
    ) ?? []) {
      const { badInput, rangeOverflow, rangeUnderflow, stepMismatch, typeMismatch } = field.validity;
      if (field.type === "number" && (badInput || rangeOverflow || rangeUnderflow || stepMismatch)) {
        errors[field.name] = "Введите целое число от 1 до 10.";
      } else if (requireComplete && field.dataset.required === "true" && !field.value.trim()) {
        errors[field.name] = "Заполните это поле.";
      } else if (typeMismatch) {
        errors[field.name] = "Введите абсолютную ссылку.";
      } else if (badInput) {
        errors[field.name] = "Проверьте формат значения.";
      }
    }
    setErrors(errors);
    return Object.keys(errors).length === 0;
  }

  return { form, errors, setErrors, validate };
}
