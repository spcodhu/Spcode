import type { ControlAccountRole, ControlAccountUser, ControlClient } from "@spcode/shared/control-client";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Icon } from "./Icon";

export function UserManagement({
  client,
  currentUser,
  onChanged,
}: {
  client: ControlClient;
  currentUser: ControlAccountUser | null;
  onChanged: () => void;
}) {
  const { t } = useTranslation("superagent");
  const [users, setUsers] = useState<ControlAccountUser[]>([]);
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [role, setRole] = useState<ControlAccountRole>("viewer");
  const [temporaryPassword, setTemporaryPassword] = useState("");
  const [temporaryUser, setTemporaryUser] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [nextPassword, setNextPassword] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const result = await client.listAccountUsers();
      setUsers(result.users);
      setError("");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [client]);

  useEffect(() => {
    void load();
  }, [load]);

  const showTemporaryPassword = (name: string, password: string) => {
    setTemporaryUser(name);
    setTemporaryPassword(password);
    setNotice("");
  };

  const create = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const result = await client.createAccountUser({
        username: username.trim(),
        displayName: displayName.trim(),
        role,
      });
      showTemporaryPassword(result.user.username, result.temporaryPassword);
      setUsername("");
      setDisplayName("");
      setRole("viewer");
      await load();
      onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const update = async (
    user: ControlAccountUser,
    patch: { role?: ControlAccountRole; status?: "ACTIVE" | "DISABLED" },
  ) => {
    setBusy(true);
    setError("");
    try {
      await client.updateAccountUser(user.id, patch);
      if (user.id === currentUser?.id) onChanged();
      else await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const resetPassword = async (user: ControlAccountUser) => {
    if (!window.confirm(t("users.resetConfirm", { username: user.username }))) return;
    setBusy(true);
    setError("");
    try {
      const result = await client.resetAccountPassword(user.id);
      showTemporaryPassword(user.username, result.temporaryPassword);
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const changePassword = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await client.changeAccountPassword(currentPassword, nextPassword);
      setCurrentPassword("");
      setNextPassword("");
      setNotice(t("users.passwordChanged"));
      onChanged();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-6 space-y-5" data-testid="user-management">
      <section className="rounded-xl border border-border bg-bg-elevated p-5">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h2 className="text-[15px] font-medium text-text-primary">{t("users.title")}</h2>
            <p className="mt-1 text-[11px] text-text-tertiary">{t("users.subtitle")}</p>
          </div>
          <button
            type="button"
            onClick={() => void load()}
            className="flex h-8 items-center gap-2 rounded-lg border border-border px-3 text-[12px] text-text-secondary"
          >
            <Icon name="refresh" size={13} /> {t("refresh")}
          </button>
        </div>

        <form className="mt-4 grid gap-3 md:grid-cols-[1fr_1fr_160px_auto]" onSubmit={(event) => void create(event)}>
          <input
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            placeholder={t("users.username")}
            aria-label={t("users.username")}
            className="form-control rounded-lg border border-border bg-bg-main px-3 py-2 text-[12px]"
            data-testid="new-user-username"
          />
          <input
            value={displayName}
            onChange={(event) => setDisplayName(event.target.value)}
            placeholder={t("users.displayName")}
            aria-label={t("users.displayName")}
            className="form-control rounded-lg border border-border bg-bg-main px-3 py-2 text-[12px]"
          />
          <select
            value={role}
            onChange={(event) => setRole(event.target.value as ControlAccountRole)}
            aria-label={t("users.role")}
            className="form-control rounded-lg border border-border bg-bg-main px-3 py-2 text-[12px]"
            data-testid="new-user-role"
          >
            <option value="viewer">{t("users.roles.viewer")}</option>
            <option value="operator">{t("users.roles.operator")}</option>
            <option value="admin">{t("users.roles.admin")}</option>
          </select>
          <button
            type="submit"
            disabled={busy || !username.trim()}
            className="rounded-lg bg-accent px-4 py-2 text-[12px] text-on-accent disabled:opacity-40"
            data-testid="create-user"
          >
            {t("users.create")}
          </button>
        </form>

        {temporaryPassword && (
          <div className="mt-4 rounded-lg border border-warning/40 bg-warning/5 p-3" data-testid="temporary-password">
            <div className="text-[12px] font-medium text-warning">
              {t("users.temporaryTitle", { username: temporaryUser })}
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <code className="min-w-0 flex-1 break-all rounded bg-bg-main px-3 py-2 text-[12px] text-text-primary">
                {temporaryPassword}
              </code>
              <button
                type="button"
                onClick={() => void navigator.clipboard.writeText(temporaryPassword)}
                className="rounded-lg border border-border px-3 py-2 text-[11px] text-text-secondary"
              >
                {t("users.copy")}
              </button>
              <button
                type="button"
                onClick={() => setTemporaryPassword("")}
                aria-label={t("users.dismissPassword")}
                className="rounded-lg border border-border px-3 py-2 text-[11px] text-text-secondary"
              >
                <Icon name="x" size={13} />
              </button>
            </div>
            <p className="mt-2 text-[11px] text-text-secondary">{t("users.temporaryHint")}</p>
          </div>
        )}

        {error && (
          <div className="mt-4 rounded-lg border border-danger/30 bg-danger/5 p-3 text-[12px] text-danger" role="alert">
            {error}
          </div>
        )}
        {notice && (
          <div
            className="mt-4 rounded-lg border border-success/30 bg-success/5 p-3 text-[12px] text-success"
            role="status"
          >
            {notice}
          </div>
        )}

        <div className="mt-5 overflow-x-auto">
          <table className="w-full min-w-[720px] text-left text-[12px]">
            <thead className="text-[11px] text-text-tertiary">
              <tr className="border-b border-border">
                <th className="pb-2 font-medium">{t("users.username")}</th>
                <th className="pb-2 font-medium">{t("users.role")}</th>
                <th className="pb-2 font-medium">{t("users.status")}</th>
                <th className="pb-2 font-medium">{t("users.lastLogin")}</th>
                <th className="pb-2 text-right font-medium">{t("users.actions")}</th>
              </tr>
            </thead>
            <tbody>
              {users.map((user) => (
                <tr
                  key={user.id}
                  className="border-b border-border/60 last:border-0"
                  data-testid={`user-row-${user.username}`}
                >
                  <td className="py-3">
                    <div className="font-medium text-text-primary">{user.displayName}</div>
                    <div className="mt-0.5 text-[10px] text-text-tertiary">@{user.username}</div>
                  </td>
                  <td className="py-3">
                    <select
                      value={user.roles[0]}
                      disabled={busy}
                      onChange={(event) => void update(user, { role: event.target.value as ControlAccountRole })}
                      aria-label={t("users.roleFor", { username: user.username })}
                      className="form-control rounded-md border border-border bg-bg-main px-2 py-1 text-[11px]"
                    >
                      <option value="viewer">{t("users.roles.viewer")}</option>
                      <option value="operator">{t("users.roles.operator")}</option>
                      <option value="admin">{t("users.roles.admin")}</option>
                    </select>
                  </td>
                  <td className="py-3 text-text-secondary">
                    {user.status === "ACTIVE" ? t("users.active") : t("users.disabled")}
                    {user.mustChangePassword && <span className="ml-2 text-warning">{t("users.mustChange")}</span>}
                  </td>
                  <td className="py-3 text-[11px] text-text-tertiary">
                    {user.lastLoginAt ? new Date(user.lastLoginAt).toLocaleString() : "—"}
                  </td>
                  <td className="py-3 text-right">
                    <button
                      type="button"
                      disabled={busy || user.id === currentUser?.id}
                      onClick={() => void resetPassword(user)}
                      className="mr-2 rounded-md border border-border px-2 py-1 text-[11px] text-text-secondary"
                      data-testid={`reset-password-${user.username}`}
                    >
                      {t("users.resetPassword")}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void update(user, { status: user.status === "ACTIVE" ? "DISABLED" : "ACTIVE" })}
                      className="rounded-md border border-border px-2 py-1 text-[11px] text-text-secondary"
                      data-testid={`toggle-user-${user.username}`}
                    >
                      {user.status === "ACTIVE" ? t("users.disable") : t("users.enable")}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="rounded-xl border border-border bg-bg-elevated p-5">
        <h2 className="text-[13px] font-medium text-text-primary">{t("users.myPassword")}</h2>
        <form className="mt-3 grid gap-3 md:grid-cols-[1fr_1fr_auto]" onSubmit={(event) => void changePassword(event)}>
          <input
            type="password"
            value={currentPassword}
            onChange={(event) => setCurrentPassword(event.target.value)}
            autoComplete="current-password"
            placeholder={t("account.currentPassword")}
            aria-label={t("account.currentPassword")}
            className="form-control rounded-lg border border-border bg-bg-main px-3 py-2 text-[12px]"
          />
          <input
            type="password"
            value={nextPassword}
            onChange={(event) => setNextPassword(event.target.value)}
            autoComplete="new-password"
            placeholder={t("account.newPassword")}
            aria-label={t("account.newPassword")}
            className="form-control rounded-lg border border-border bg-bg-main px-3 py-2 text-[12px]"
          />
          <button
            type="submit"
            disabled={busy || !currentPassword || nextPassword.length < 12}
            className="rounded-lg border border-border px-4 py-2 text-[12px] text-text-secondary disabled:opacity-40"
            data-testid="change-own-password"
          >
            {t("users.changePassword")}
          </button>
        </form>
      </section>
    </div>
  );
}
