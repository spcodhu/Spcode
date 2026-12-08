import { ConfigProvider, Spin } from "@arco-design/web-react";
import zhCN from "@arco-design/web-react/es/locale/zh-CN";
import "@arco-design/web-react/es/_util/react-19-adapter.js";
import "@arco-design/web-react/dist/css/arco.css";
import { i18n } from "@spcode/shared/i18n";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { ChatApp } from "./Chat";
import { Login } from "./Login";
import { SettingsApp } from "./Settings";
import { useStore } from "./store";
import { ThemeProvider } from "./theme";
import "./arco-dark.css";
import "./styles.css";

function useHashRoute(): string {
  const [route, setRoute] = useState(location.hash || "#/");
  useEffect(() => {
    const onChange = () => setRoute(location.hash || "#/");
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return route;
}

function App() {
  const route = useHashRoute();
  const health = useStore((s) => s.health);
  const user = useStore((s) => s.user);
  const roles = useStore((s) => s.roles);
  const mustChangePassword = useStore((s) => s.mustChangePassword);
  const authReady = useStore((s) => s.authReady);
  const init = useStore((s) => s.init);

  useEffect(() => {
    void init();
  }, [init]);

  if (!authReady || !health) {
    return (
      <div className="flex h-screen items-center justify-center bg-bg-root text-text-secondary" data-testid="loading">
        <Spin tip="加载中…" />
      </div>
    );
  }

  const authenticated = health.authMode === "device" ? roles.length > 0 : !!user;
  if (!authenticated) return <Login />;
  if (mustChangePassword) return <Login forceChange />;

  return route.startsWith("#/settings") ? <SettingsApp route={route} /> : <ChatApp />;
}

createRoot(document.getElementById("root")!).render(
  <I18nextProvider i18n={i18n}>
    <ThemeProvider>
      <ConfigProvider locale={zhCN}>
        <App />
      </ConfigProvider>
    </ThemeProvider>
  </I18nextProvider>,
);
