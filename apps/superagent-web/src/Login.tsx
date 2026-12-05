import { useState } from "react";
import { useStore } from "./store";

export function Login({ forceChange = false }: { forceChange?: boolean }) {
  const { health, login, bootstrap, changePassword, user } = useStore();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [nextPassword, setNextPassword] = useState("");
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      if (forceChange) {
        await changePassword(password, nextPassword);
      } else if (health?.authMode === "account") {
        await login(username, password);
      } else {
        await bootstrap(token);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex h-screen items-center justify-center bg-neutral-950 px-4">
      <div className="w-full max-w-sm rounded-2xl border border-neutral-800 bg-neutral-900 p-8">
        <h1 className="mb-1 text-xl font-semibold text-neutral-100">Super Agent</h1>
        <p className="mb-6 text-sm text-neutral-500">
          {forceChange ? "首次登录必须修改初始密码" : health?.authMode === "account" ? "登录控制台" : "本机引导认证"}
        </p>
        {forceChange ? (
          <div className="space-y-3">
            <p className="text-xs text-neutral-500">账号：{user?.username}</p>
            <input
              data-testid="current-password"
              type="password"
              className="w-full rounded-lg border border-neutral-700 bg-neutral-800 px-3 py-2 text-sm text-neutral-100"
              placeholder="当前密码"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
            <input
              data-testid="new-password"
              type="password"
              className="w-full rounded-lg border border-neutral-700 bg-neutral-800 px-3 py-2 text-sm text-neutral-100"
              placeholder="新密码（至少 12 位）"
              value={nextPassword}
              onChange={(event) => setNextPassword(event.target.value)}
            />
          </div>
        ) : health?.authMode === "account" ? (
          <div className="space-y-3">
            <input
              data-testid="login-username"
              className="w-full rounded-lg border border-neutral-700 bg-neutral-800 px-3 py-2 text-sm text-neutral-100"
              placeholder="用户名"
              value={username}
              onChange={(event) => setUsername(event.target.value)}
            />
            <input
              data-testid="login-password"
              type="password"
              className="w-full rounded-lg border border-neutral-700 bg-neutral-800 px-3 py-2 text-sm text-neutral-100"
              placeholder="密码"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              onKeyDown={(event) => event.key === "Enter" && void submit()}
            />
          </div>
        ) : (
          <div className="space-y-3">
            <p className="text-xs text-neutral-500">粘贴服务启动日志中的引导令牌（#bootstrap= 后的值）</p>
            <input
              data-testid="bootstrap-token"
              className="w-full rounded-lg border border-neutral-700 bg-neutral-800 px-3 py-2 text-sm text-neutral-100"
              placeholder="引导令牌"
              value={token}
              onChange={(event) => setToken(event.target.value)}
              onKeyDown={(event) => event.key === "Enter" && void submit()}
            />
          </div>
        )}
        {error && (
          <p data-testid="login-error" className="mt-3 text-sm text-red-400">
            {error}
          </p>
        )}
        <button
          type="button"
          data-testid="login-submit"
          disabled={busy}
          onClick={() => void submit()}
          className="mt-5 w-full rounded-lg bg-blue-600 py-2 text-sm font-medium text-white hover:bg-blue-500 disabled:opacity-50"
        >
          {busy ? "处理中…" : forceChange ? "修改密码" : "进入"}
        </button>
      </div>
    </div>
  );
}
