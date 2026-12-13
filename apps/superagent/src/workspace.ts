/**
 * 会话工作区：每会话一个独立目录（agent 的沙盒边界），上传落 uploads/，
 * 交付约定 outbox/（SOUL.md 种入），轮次结束扫描注册产物。
 * 可选 repo 绑定由服务克隆（凭据仅服务持有，克隆后立即剥离 remote URL token）。
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join, relative, resolve } from "node:path";
import type { Artifact, WireAttachment } from "@spcode/shared/superagent";
import { newId } from "@spcode/superagent";

const MIME_BY_EXT: Record<string, string> = {
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".ts": "text/plain",
  ".tsx": "text/plain",
  ".json": "application/json",
  ".csv": "text/csv",
  ".xml": "application/xml",
  ".yaml": "text/yaml",
  ".yml": "text/yaml",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".patch": "text/x-patch",
  ".diff": "text/x-diff",
  ".bundle": "application/octet-stream",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
};

export function mimeOf(name: string): string {
  return MIME_BY_EXT[extname(name).toLowerCase()] ?? "application/octet-stream";
}

export function ensureWorkspace(dataDir: string, conversationId: string): string {
  const path = join(dataDir, "workspaces", conversationId);
  mkdirSync(path, { recursive: true });
  return path;
}

function safeFileName(name: string): string {
  const cleaned = basename(name)
    .replace(/[^\w.\-()\u4e00-\u9fff ]/g, "_")
    .slice(0, 120);
  return cleaned || "file";
}

/** 上传附件落 uploads/；返回 wire 附件（含服务端下载路径）。 */
export function saveUploads(
  workspacePath: string,
  conversationId: string,
  attachments: Array<{ name: string; mimeType: string; data: string }>,
): WireAttachment[] {
  const dir = join(workspacePath, "uploads");
  mkdirSync(dir, { recursive: true });
  return attachments.map((attachment, index) => {
    const buffer = Buffer.from(attachment.data, "base64");
    const name = `${Date.now()}_${index}_${safeFileName(attachment.name)}`;
    writeFileSync(join(dir, name), buffer);
    return {
      name: attachment.name,
      mimeType: attachment.mimeType,
      size: buffer.length,
      url: `/api/v1/conversations/${conversationId}/files/uploads/${encodeURIComponent(name)}`,
    };
  });
}

/** IM 背景上下文附件确定性文件名前缀：实时累积与历史回补同消息同序号一致，供存在性去重。 */
export function contextUploadPrefix(messageId: string, index: number): string {
  return `im_${safeFileName(messageId)}_${index}_`;
}

/** IM 背景上下文附件落 uploads/：确定性命名（messageId+序号），两路径幂等覆盖同文件。 */
export function saveContextUploads(
  workspacePath: string,
  conversationId: string,
  messageId: string,
  attachments: Array<{ name: string; mimeType: string; data: string }>,
  startIndex = 0,
): WireAttachment[] {
  const dir = join(workspacePath, "uploads");
  mkdirSync(dir, { recursive: true });
  return attachments.map((attachment, offset) => {
    const index = startIndex + offset;
    const buffer = Buffer.from(attachment.data, "base64");
    const name = `${contextUploadPrefix(messageId, index)}${safeFileName(attachment.name)}`;
    writeFileSync(join(dir, name), buffer);
    return {
      name: attachment.name,
      mimeType: attachment.mimeType,
      size: buffer.length,
      url: `/api/v1/conversations/${conversationId}/files/uploads/${encodeURIComponent(name)}`,
    };
  });
}

export const OUTBOX_MAX_FILES = 20;
export const OUTBOX_MAX_BYTES = 50 * 1024 * 1024;

export interface OutboxScanResult {
  artifacts: Artifact[];
  skipped: Array<{ name: string; reason: string }>;
}

/** 扫描 outbox/ 注册新产物；同会话同路径同哈希不重复注册。 */
export function scanOutbox(
  workspacePath: string,
  conversationId: string,
  runId: string,
  existing: Artifact[],
  now: number,
): OutboxScanResult {
  const dir = join(workspacePath, "outbox");
  const result: OutboxScanResult = { artifacts: [], skipped: [] };
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return result;
  }
  const known = new Set(existing.map((artifact) => `${artifact.relPath}:${artifact.sha256}`));
  for (const entry of entries.sort()) {
    if (result.artifacts.length >= OUTBOX_MAX_FILES) {
      result.skipped.push({ name: entry, reason: "超过单轮 20 文件上限" });
      continue;
    }
    const full = join(dir, entry);
    let stats: ReturnType<typeof statSync>;
    try {
      stats = statSync(full);
    } catch {
      continue;
    }
    if (!stats.isFile()) continue;
    if (stats.size > OUTBOX_MAX_BYTES) {
      result.skipped.push({ name: entry, reason: "超过 50MB 上限" });
      continue;
    }
    const relPath = relative(workspacePath, full);
    const sha256 = createHash("sha256").update(readFileSync(full)).digest("hex");
    if (known.has(`${relPath}:${sha256}`)) continue;
    result.artifacts.push({
      id: newId("ar"),
      conversationId,
      runId,
      name: entry,
      relPath,
      sha256,
      size: stats.size,
      mimeType: mimeOf(entry),
      createdAt: now,
    });
  }
  return result;
}

function runGit(args: string[], cwd: string): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("git", args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.once("error", rejectPromise);
    child.once("exit", (code) => {
      if (code === 0) resolvePromise();
      else rejectPromise(new Error(`git ${args[0]} 失败（code=${code}）：${stderr.slice(-800)}`));
    });
  });
}

/** 克隆仓库到工作区子目录；token 仅用于本次克隆，随后立即从 remote URL 剥离。 */
export async function cloneRepo(
  workspacePath: string,
  repoUrl: string,
  branch: string | null,
  token?: string,
): Promise<string> {
  const name = basename(repoUrl.replace(/\.git$/, "").replace(/\/+$/, "")) || "repo";
  const target = resolve(workspacePath, name);
  let cloneUrl = repoUrl;
  if (token && repoUrl.startsWith("https://")) {
    cloneUrl = repoUrl.replace("https://", `https://x-access-token:${token}@`);
  }
  const args = ["clone", "--depth", "1"];
  if (branch) args.push("--branch", branch);
  args.push(cloneUrl, target);
  await runGit(args, workspacePath);
  if (token && cloneUrl !== repoUrl) {
    await runGit(["remote", "set-url", "origin", repoUrl], target);
  }
  return target;
}
