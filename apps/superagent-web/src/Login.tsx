import { Alert, Button, Card, Form, Input, Message, Typography } from "@arco-design/web-react";
import { useState } from "react";
import { useStore } from "./store";
import { ThemeToggle } from "./theme";

type LoginErrors = Partial<Record<"username" | "password" | "nextPassword" | "token", string>>;

export function Login({ forceChange = false }: { forceChange?: boolean }) {
  const { health, login, bootstrap, changePassword, user } = useStore();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [nextPassword, setNextPassword] = useState("");
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  const [errors, setErrors] = useState<LoginErrors>({});
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    const nextErrors: LoginErrors = {};
    if (forceChange) {
      if (!password) nextErrors.password = "请输入当前密码";
      if (nextPassword.length < 12) nextErrors.nextPassword = "新密码至少 12 位";
      if (password && nextPassword === password) nextErrors.nextPassword = "新密码不能与当前密码相同";
    } else if (health?.authMode === "account") {
      if (!username.trim()) nextErrors.username = "请输入用户名";
      if (!password) nextErrors.password = "请输入密码";
    } else if (!token.trim()) {
      nextErrors.token = "请输入引导令牌";
    }
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length) return;

    setBusy(true);
    setError("");
    try {
      if (forceChange) {
        await changePassword(password, nextPassword);
      } else if (health?.authMode === "account") {
        await login(username.trim(), password);
      } else {
        await bootstrap(token.trim());
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      Message.error(message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login-page">
      <div className="login-theme-toggle">
        <ThemeToggle />
      </div>
      <Card className="login-card">
        <div className="login-brand">
          <span className="brand-mark">S</span>
          <h1>Super Agent</h1>
          <p>
            {forceChange ? "首次登录必须修改初始密码" : health?.authMode === "account" ? "登录控制台" : "本机引导认证"}
          </p>
        </div>
        {error && <Alert data-testid="login-error" className="mb-4" type="error" content={error} />}
        <Form layout="vertical" onSubmit={() => void submit()}>
          {forceChange ? (
            <>
              <Typography.Paragraph type="secondary">账号：{user?.username}</Typography.Paragraph>
              <Form.Item
                label="当前密码"
                required
                validateStatus={errors.password ? "error" : undefined}
                help={errors.password}
              >
                <Input.Password
                  data-testid="current-password"
                  placeholder="当前密码"
                  value={password}
                  onChange={setPassword}
                  onPressEnter={() => void submit()}
                />
              </Form.Item>
              <Form.Item
                label="新密码"
                required
                validateStatus={errors.nextPassword ? "error" : undefined}
                help={errors.nextPassword}
              >
                <Input.Password
                  data-testid="new-password"
                  placeholder="新密码（至少 12 位）"
                  value={nextPassword}
                  onChange={setNextPassword}
                  onPressEnter={() => void submit()}
                />
              </Form.Item>
            </>
          ) : health?.authMode === "account" ? (
            <>
              <Form.Item
                label="用户名"
                required
                validateStatus={errors.username ? "error" : undefined}
                help={errors.username}
              >
                <Input
                  data-testid="login-username"
                  placeholder="用户名"
                  autoComplete="username"
                  value={username}
                  onChange={setUsername}
                  onPressEnter={() => void submit()}
                />
              </Form.Item>
              <Form.Item
                label="密码"
                required
                validateStatus={errors.password ? "error" : undefined}
                help={errors.password}
              >
                <Input.Password
                  data-testid="login-password"
                  placeholder="密码"
                  autoComplete="current-password"
                  value={password}
                  onChange={setPassword}
                  onPressEnter={() => void submit()}
                />
              </Form.Item>
            </>
          ) : (
            <Form.Item
              label="引导令牌"
              required
              validateStatus={errors.token ? "error" : undefined}
              help={errors.token ?? "粘贴服务启动日志中 #bootstrap= 后的值"}
            >
              <Input.Password
                data-testid="bootstrap-token"
                placeholder="引导令牌"
                value={token}
                onChange={setToken}
                onPressEnter={() => void submit()}
              />
            </Form.Item>
          )}
          <Button data-testid="login-submit" htmlType="submit" type="primary" long size="large" loading={busy}>
            {busy ? "处理中…" : forceChange ? "修改密码" : "进入"}
          </Button>
        </Form>
      </Card>
    </div>
  );
}
