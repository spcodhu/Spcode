export type PublicRole = "viewer" | "operator" | "admin";

export interface PublicPrincipal {
  subject: string;
  roles: PublicRole[];
  issuer: string;
  userId?: string;
  username?: string;
  mustChangePassword?: boolean;
}

export interface PublicSecurityOptions {
  publicUrl?: string;
  trustedHosts?: string[];
  trustedOrigins?: string[];
  trustProxy?: boolean;
  requireTls?: boolean;
  rateLimitPerMinute?: number;
  allowInsecureForTest?: boolean;
}

export class RateLimiter {
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();

  constructor(private readonly limitPerMinute: number) {}

  check(key: string, now = Date.now()): { allowed: boolean; retryAfterSeconds: number } {
    if (this.buckets.size > 10_000) {
      for (const [bucket, value] of this.buckets) if (value.resetAt <= now) this.buckets.delete(bucket);
    }
    const current = this.buckets.get(key);
    if (!current || current.resetAt <= now) {
      this.buckets.set(key, { count: 1, resetAt: now + 60_000 });
      return { allowed: true, retryAfterSeconds: 0 };
    }
    if (current.count >= this.limitPerMinute) {
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((current.resetAt - now) / 1000)) };
    }
    current.count++;
    return { allowed: true, retryAfterSeconds: 0 };
  }
}

export function isPublicDeployment(options: PublicSecurityOptions): boolean {
  return !!options.publicUrl;
}

export function publicHost(options: PublicSecurityOptions): string | null {
  return options.publicUrl ? new URL(options.publicUrl).host : null;
}

export function assertPublicOptions(options: PublicSecurityOptions): void {
  if (!options.publicUrl) return;
  const url = new URL(options.publicUrl);
  if (url.protocol !== "https:" && !options.allowInsecureForTest) {
    throw new Error("公网 publicUrl 必须使用 HTTPS；仅测试可显式允许 HTTP");
  }
}
