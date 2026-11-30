import type { WorkItemKind, WorkItemState } from "@spcode/shared/superagent";
import type { ButtonHTMLAttributes, ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Icon } from "./Icon";

export function SAButton({
  children,
  icon,
  variant = "secondary",
  className = "",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  icon?: string;
  variant?: "primary" | "secondary" | "ghost" | "danger";
}) {
  return (
    <button {...props} className={`sa-button sa-button-${variant} ${className}`}>
      {icon && <Icon name={icon} size={14} />}
      {children}
    </button>
  );
}

export function SACard({
  children,
  className = "",
  testId,
}: {
  children: ReactNode;
  className?: string;
  testId?: string;
}) {
  return (
    <section className={`sa-card ${className}`} data-testid={testId}>
      {children}
    </section>
  );
}

export function SASectionHeader({
  title,
  description,
  action,
  icon,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
  icon?: string;
}) {
  return (
    <div className="sa-section-header">
      <div className="flex min-w-0 items-start gap-3">
        {icon && (
          <span className="sa-section-icon">
            <Icon name={icon} size={17} />
          </span>
        )}
        <div className="min-w-0">
          <h2 className="sa-section-title">{title}</h2>
          {description && <p className="sa-section-description">{description}</p>}
        </div>
      </div>
      {action && <div className="flex shrink-0 flex-wrap items-center gap-2">{action}</div>}
    </div>
  );
}

export function SAMetric({
  label,
  value,
  icon,
  tone = "neutral",
  hint,
}: {
  label: string;
  value: string | number;
  icon: string;
  tone?: "neutral" | "accent" | "warning" | "success";
  hint?: string;
}) {
  return (
    <div className={`sa-metric sa-metric-${tone}`}>
      <div className="flex items-center justify-between gap-3">
        <span className="sa-metric-label">{label}</span>
        <span className="sa-metric-icon">
          <Icon name={icon} size={17} />
        </span>
      </div>
      <div className="sa-metric-value">{value}</div>
      {hint && <div className="sa-metric-hint">{hint}</div>}
    </div>
  );
}

export function SAStatusBadge({ state }: { state: WorkItemState }) {
  const { t } = useTranslation("superagent");
  const attention = ["AWAITING_PLAN_APPROVAL", "AWAITING_RECONCILIATION", "BLOCKED", "FAILED"].includes(state);
  const tone = attention ? "warning" : state === "COMPLETED" ? "success" : state === "CANCELLED" ? "muted" : "accent";
  return <span className={`sa-badge sa-badge-${tone}`}>{t(`state.${state}`)}</span>;
}

export function SAKindBadge({ kind }: { kind?: WorkItemKind }) {
  const { t } = useTranslation("superagent");
  return <span className="sa-badge sa-badge-muted">{t(`kind.${kind ?? "TASK"}`)}</span>;
}

export function SAField({
  label,
  value,
  onChange,
  placeholder,
  mono = false,
  type = "text",
  min,
  max,
  testId,
}: {
  label: string;
  value: string | number;
  onChange: (value: string) => void;
  placeholder?: string;
  mono?: boolean;
  type?: "text" | "number" | "password";
  min?: string;
  max?: string;
  testId?: string;
}) {
  return (
    <label className="sa-field">
      <span className="sa-field-label">{label}</span>
      <input
        type={type}
        value={value}
        min={min}
        max={max}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        className={`form-control sa-input ${mono ? "font-mono" : ""}`}
        data-testid={testId}
      />
    </label>
  );
}

export function SAEmpty({ title, description }: { title: string; description?: string }) {
  return (
    <div className="sa-empty">
      <span className="sa-empty-icon">
        <Icon name="inbox" size={25} />
      </span>
      <p className="sa-empty-title">{title}</p>
      {description && <p className="sa-empty-description">{description}</p>}
    </div>
  );
}
