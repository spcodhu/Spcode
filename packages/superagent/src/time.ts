/**
 * 时间格式化（纯函数，标准 Intl，无 Node/DOM 依赖）。
 * 默认按 Asia/Shanghai（用户 UTC+8）输出 "YYYY-MM-DD HH:mm"，供群聊背景与时间锚点共用。
 */

export const DEFAULT_TIMEZONE = "Asia/Shanghai";

/** 毫秒时间戳 → "YYYY-MM-DD HH:mm"（指定时区）；非法输入返回空串。 */
export function formatTimestamp(ms: number, timeZone: string = DEFAULT_TIMEZONE): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(new Date(ms));
    const get = (type: string): string => parts.find((part) => part.type === type)?.value ?? "";
    const hour = get("hour") === "24" ? "00" : get("hour");
    return `${get("year")}-${get("month")}-${get("day")} ${hour}:${get("minute")}`;
  } catch {
    return "";
  }
}
