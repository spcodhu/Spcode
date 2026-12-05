import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";

/** 骨架占位；WP6 落入 chat-first 控制台（会话列表 + 聊天区 + 系统设置）。 */
function App() {
  return (
    <div className="flex h-screen items-center justify-center bg-neutral-950 text-neutral-200">
      <p>Super Agent V2 · 控制台骨架（WP6 实现）</p>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
