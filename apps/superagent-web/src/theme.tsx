import { Button } from "@arco-design/web-react";
import { IconMoon, IconSun } from "@arco-design/web-react/icon";
import { createContext, type ReactNode, useCallback, useContext, useLayoutEffect, useState } from "react";

export type ThemeMode = "light" | "dark";
const STORAGE_KEY = "spcode.superagent.theme";

function initialTheme(): ThemeMode {
  try {
    return localStorage.getItem(STORAGE_KEY) === "dark" ? "dark" : "light";
  } catch {
    return "light";
  }
}

function applyTheme(mode: ThemeMode): void {
  document.body.dataset.theme = mode;
  if (mode === "dark") document.body.setAttribute("arco-theme", "dark");
  else document.body.removeAttribute("arco-theme");
  document.documentElement.style.colorScheme = mode;
}

interface ThemeContextValue {
  theme: ThemeMode;
  toggleTheme: () => void;
}

const ThemeContext = createContext<ThemeContextValue>({ theme: "light", toggleTheme: () => {} });

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setTheme] = useState<ThemeMode>(initialTheme);
  useLayoutEffect(() => applyTheme(theme), [theme]);
  const toggleTheme = useCallback(() => {
    setTheme((current) => {
      const next = current === "light" ? "dark" : "light";
      try {
        localStorage.setItem(STORAGE_KEY, next);
      } catch {
        // 隐私模式禁止存储时仅保持当前会话内切换。
      }
      return next;
    });
  }, []);
  return <ThemeContext.Provider value={{ theme, toggleTheme }}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  return useContext(ThemeContext);
}

export function ThemeToggle({ label = false }: { label?: boolean }) {
  const { theme, toggleTheme } = useTheme();
  const nextLabel = theme === "light" ? "切换到暗色" : "切换到亮色";
  return (
    <Button
      data-testid="theme-toggle"
      type="text"
      className="theme-toggle"
      icon={theme === "light" ? <IconMoon /> : <IconSun />}
      aria-label={nextLabel}
      title={nextLabel}
      onClick={toggleTheme}
    >
      {label ? nextLabel : undefined}
    </Button>
  );
}
