import { i18n } from "@spcode/shared/i18n";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { ChatApp } from "./Chat";
import { Login } from "./Login";
import { SettingsApp } from "./Settings";
import { useStore } from "./store";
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
  const toast = useStore((s) => s.toast);

  useEffect(() => {
    void init();
  }, [init]);

  if (!authReady || !health) {
    return (
      <div className="flex h-screen items-center justify-center bg-neutral-950 text-neutral-400" data-testid="loading">
        加载中…
      </div>
    );
  }

  const authenticated = health.authMode === "device" ? roles.length > 0 : !!user;
  if (!authenticated) return <Login />;
  if (mustChangePassword) return <Login forceChange />;

  return (
    <>
      {route.startsWith("#/settings") ? <SettingsApp route={route} /> : <ChatApp />}
      {toast && (
        <div
          data-testid="toast"
          className="fixed bottom-6 left-1/2 z-50 -translate-x-1/2 rounded-lg bg-neutral-800 px-4 py-2 text-sm text-neutral-100 shadow-lg"
        >
          {toast}
        </div>
      )}
    </>
  );
}

createRoot(document.getElementById("root")!).render(
  <I18nextProvider i18n={i18n}>
    <App />
  </I18nextProvider>,
);
