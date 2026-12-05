/**
 * 产物分享链接：高熵令牌只出现一次，库内只存哈希；可过期、可撤销。
 * 服务端下载路由与 IM 结果卡共用。
 */

import { createHash, randomBytes } from "node:crypto";
import type { SuperAgentStore } from "./store.js";

export function createShareLink(
  store: SuperAgentStore,
  artifactId: string,
  ttlHours: number,
): { id: string; token: string; expiresAt: number } | null {
  const artifact = store.getArtifact(artifactId);
  if (!artifact) return null;
  const token = randomBytes(24).toString("base64url");
  const expiresAt = Date.now() + Math.min(Math.max(ttlHours, 1), 720) * 3600_000;
  const id = `sl_${createHash("sha256").update(token).digest("hex").slice(0, 24)}`;
  store.insertShareLink({
    id,
    artifactId,
    tokenHash: createHash("sha256").update(token).digest("hex"),
    expiresAt,
    revokedAt: null,
    createdAt: Date.now(),
  });
  return { id, token, expiresAt };
}
