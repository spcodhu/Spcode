import type { ReactNode } from "react";

export function SettingsPageHeader({
  title,
  description,
  actions,
}: {
  title: string;
  description: string;
  actions?: ReactNode;
}) {
  return (
    <header className="settings-page-header">
      <div className="min-w-0">
        <h1>{title}</h1>
        <p>{description}</p>
      </div>
      {actions && <div className="settings-page-actions">{actions}</div>}
    </header>
  );
}

export function SettingsPanel({
  title,
  description,
  extra,
  children,
  className = "",
}: {
  title: string;
  description?: string;
  extra?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`settings-panel ${className}`}>
      <header className="settings-panel-header">
        <div className="min-w-0">
          <h2>{title}</h2>
          {description && <p>{description}</p>}
        </div>
        {extra && <div className="settings-panel-extra">{extra}</div>}
      </header>
      <div className="settings-panel-body">{children}</div>
    </section>
  );
}
