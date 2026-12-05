/**
 * Super Agent 共享类型。
 *
 * V2 会话协议（Conversation/Run/Confirmation 等 wire 类型）在 WP2 落入本文件；
 * 当前仅保留 agent-runtime Worker 角色所需的结构化报告类型（运行时兼容）。
 * 本文件不依赖 Node / DOM 运行时。
 */

export type WorkerRole = "plan" | "execute" | "respond";

export interface WorkerTestEvidence {
  command: string;
  status: "passed" | "failed" | "skipped";
  exitCode?: number;
  durationMs?: number;
  output?: string;
}

export interface WorkerWorkReport {
  status: "waiting" | "ready" | "blocked" | "failed";
  summary: string;
  tests: WorkerTestEvidence[];
  commitMessage?: string;
  artifacts?: string[];
}
