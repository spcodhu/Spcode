import { Skeleton } from "@arco-design/web-react";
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

/** 首载骨架屏：无缓存数据时占位，避免整页空白；有缓存时直接渲染缓存内容。 */
export function SettingsSkeleton({ panels = 2 }: { panels?: number }) {
  return (
    <div data-testid="settings-skeleton" aria-busy="true">
      {Array.from({ length: panels }, (_, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: 静态骨架占位无状态，index 作 key 稳定且无副作用
        <section className="settings-panel" key={index}>
          <header className="settings-panel-header">
            <div className="min-w-0" style={{ width: "40%" }}>
              <Skeleton text={{ rows: 1, width: "100%" }} animation />
            </div>
          </header>
          <div className="settings-panel-body">
            <Skeleton text={{ rows: 3, width: ["100%", "82%", "64%"] }} animation />
          </div>
        </section>
      ))}
    </div>
  );
}
