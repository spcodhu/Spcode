import { type ControlAccountUser, ControlApiError, type ControlClient } from "@spcode/shared/control-client";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Icon } from "./Icon";

export function AccountAccess({ client, onAuthenticated }: { client: ControlClient; onAuthenticated: () => void }) {
  const { t } = useTranslation("superagent");
  const [username, setUsername] = useState("admin");
  const [password, setPassword] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [nextPassword, setNextPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [user, setUser] = useState<ControlAccountUser | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const authenticated = useRef(onAuthenticated);
  authenticated.current = onAuthenticated;

  useEffect(() => {
    void client
      .me()
      .then(({ user: current }) => {
        if (current.mustChangePassword) setUser(current);
        else authenticated.current();
      })
      .catch(() => {});
  }, [client]);

  const login = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const result = await client.loginAccount(username.trim(), password);
      setPassword("");
      if (result.user.mustChangePassword) setUser(result.user);
      else onAuthenticated();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const changePassword = async (event: FormEvent) => {
    event.preventDefault();
    if (nextPassword !== confirmation) {
      setError(t("account.passwordMismatch"));
      return;
    }
    setBusy(true);
    setError("");
    try {
      await client.changeAccountPassword(currentPassword, nextPassword);
      onAuthenticated();
    } catch (cause) {
      if (cause instanceof ControlApiError && cause.status === 401) setPassword("");
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="h-full overflow-y-auto bg-bg-main" data-testid="account-access">
      <div className="mx-auto flex min-h-full max-w-[440px] items-center px-6 py-10">
        <section className="w-full rounded-2xl border border-border bg-bg-elevated p-6 shadow-sm">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-accent text-on-accent">
            <Icon name={user ? "shieldCheck" : "cpu"} size={20} />
          </div>
          <h1 className="mt-4 text-[22px] font-semibold text-text-primary">
            {user ? t("account.forceChangeTitle") : t("account.loginTitle")}
          </h1>
          <p className="mt-2 text-[12px] leading-5 text-text-secondary">
            {user ? t("account.forceChangeDescription") : t("account.loginDescription")}
          </p>

          {user ? (
            <form className="mt-5 space-y-4" onSubmit={(event) => void changePassword(event)}>
              <div className="rounded-lg bg-bg-main px-3 py-2 text-[12px] text-text-secondary">
                {t("account.currentAccount", { username: user.username })}
              </div>
              <AccountInput
                label={t("account.currentPassword")}
                value={currentPassword}
                onChange={setCurrentPassword}
                autoComplete="current-password"
                testId="current-password"
              />
              <AccountInput
                label={t("account.newPassword")}
                value={nextPassword}
                onChange={setNextPassword}
                autoComplete="new-password"
                testId="new-password"
              />
              <AccountInput
                label={t("account.confirmPassword")}
                value={confirmation}
                onChange={setConfirmation}
                autoComplete="new-password"
                testId="confirm-password"
              />
              <AccountError error={error} />
              <button
                type="submit"
                disabled={busy || !currentPassword || nextPassword.length < 12 || nextPassword !== confirmation}
                className="w-full rounded-lg bg-accent px-4 py-2.5 text-[13px] text-on-accent disabled:opacity-40"
                data-testid="change-password-submit"
              >
                {t("account.changeAndContinue")}
              </button>
            </form>
          ) : (
            <form className="mt-5 space-y-4" onSubmit={(event) => void login(event)}>
              <label className="block text-[12px] text-text-secondary">
                {t("account.username")}
                <input
                  value={username}
                  onChange={(event) => setUsername(event.target.value)}
                  autoComplete="username"
                  className="form-control mt-1.5 w-full rounded-lg border border-border bg-bg-main px-3 py-2.5"
                  data-testid="account-username"
                />
              </label>
              <AccountInput
                label={t("account.password")}
                value={password}
                onChange={setPassword}
                autoComplete="current-password"
                testId="account-password"
              />
              <AccountError error={error} />
              <button
                type="submit"
                disabled={busy || !username.trim() || !password}
                className="w-full rounded-lg bg-accent px-4 py-2.5 text-[13px] text-on-accent disabled:opacity-40"
                data-testid="account-login-submit"
              >
                {t("account.login")}
              </button>
            </form>
          )}
        </section>
      </div>
    </main>
  );
}

function AccountInput({
  label,
  value,
  onChange,
  autoComplete,
  testId,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  autoComplete: string;
  testId: string;
}) {
  return (
    <label className="block text-[12px] text-text-secondary">
      {label}
      <input
        type="password"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        autoComplete={autoComplete}
        className="form-control mt-1.5 w-full rounded-lg border border-border bg-bg-main px-3 py-2.5"
        data-testid={testId}
      />
    </label>
  );
}

function AccountError({ error }: { error: string }) {
  if (!error) return null;
  return (
    <div className="rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-[12px] text-danger" role="alert">
      {error}
    </div>
  );
}
