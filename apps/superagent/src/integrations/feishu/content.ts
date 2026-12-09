/**
 * 飞书入站消息内容解析（纯函数，与 SDK/网络无关，可独立单测）。
 *
 * 覆盖 text / post（图文混排富文本）/ image / file：
 * - text：{"text":"..."}
 * - post：locale 键控 {"zh_cn": {title, content: [[elements]]}}，元素含 text/a/at/img/media 等
 * - image：{"image_key":"..."}
 * - file：{"file_key":"...","file_name":"..."}
 * 其余类型（sticker/merge_forward/share_* 等）返回 null 表示不支持。
 *
 * post 中的 at 元素按出现顺序转 "@_user_N" 占位，与 text 消息载体对齐，
 * 网关统一用 /@_user_\d+/ 剥离后不再区分载体。
 */

export interface InboundResource {
  /** image_key 或 file_key，messageResource.get 的 file_key 参数 */
  key: string;
  /** messageResource.get 的 type 参数 */
  type: "image" | "file";
  /** 语义分类：图片随 prompt 进模型，文件落工作区引用 */
  kind: "image" | "file";
  /** 文件名（file 类型有，image 无） */
  name?: string;
}

export interface ParsedInboundContent {
  text: string;
  resources: InboundResource[];
}

interface PostElement {
  tag?: string;
  text?: string;
  href?: string;
  user_id?: string;
  image_key?: string;
  file_key?: string;
  file_name?: string;
}

function parseJson(contentJson: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(contentJson) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** post 内容可能是 locale 键控（zh_cn/en_us/ja_jp…），也可能直接是 {title, content}。 */
function postBody(parsed: Record<string, unknown>): { title?: string; content?: unknown } | null {
  if (Array.isArray(parsed.content)) return parsed as { title?: string; content: unknown };
  for (const value of Object.values(parsed)) {
    if (value && typeof value === "object" && Array.isArray((value as { content?: unknown }).content)) {
      return value as { title?: string; content: unknown };
    }
  }
  return null;
}

function parsePost(parsed: Record<string, unknown>): ParsedInboundContent | null {
  const body = postBody(parsed);
  if (!body) return null;
  const lines: string[] = [];
  const resources: InboundResource[] = [];
  let atCounter = 0;
  if (typeof body.title === "string" && body.title.trim()) lines.push(body.title.trim());
  for (const paragraph of body.content as unknown[]) {
    if (!Array.isArray(paragraph)) continue;
    let line = "";
    for (const element of paragraph as PostElement[]) {
      if (!element || typeof element !== "object") continue;
      switch (element.tag) {
        case "text":
        case "md":
        case "markdown":
          line += element.text ?? "";
          break;
        case "a":
          line += element.href ? `${element.text ?? ""}（${element.href}）` : (element.text ?? "");
          break;
        case "at": {
          // 与 text 消息的 @_user_N 占位对齐；网关统一剥离，mentions 判定 @ 机器人
          atCounter += 1;
          line += `@_user_${atCounter} `;
          break;
        }
        case "img":
          if (element.image_key) resources.push({ key: element.image_key, type: "image", kind: "image" });
          break;
        case "media":
          // 视频暂不支持下载处理（决策：仅图片+图文+文件）；占位提示避免静默丢失
          line += "[视频]";
          break;
        case "emotion":
        case "hr":
        case "code_block":
        case "und":
          break;
        default:
          break;
      }
    }
    if (line.trim()) lines.push(line.trim());
  }
  return { text: lines.join("\n"), resources };
}

export function parseInboundContent(messageType: string, contentJson: string): ParsedInboundContent | null {
  const parsed = parseJson(contentJson);
  if (!parsed) return null;
  switch (messageType) {
    case "text": {
      const text = typeof parsed.text === "string" ? parsed.text : "";
      return { text, resources: [] };
    }
    case "post":
      return parsePost(parsed);
    case "image": {
      const key = typeof parsed.image_key === "string" ? parsed.image_key : "";
      if (!key) return null;
      return { text: "", resources: [{ key, type: "image", kind: "image" }] };
    }
    case "file": {
      const key = typeof parsed.file_key === "string" ? parsed.file_key : "";
      if (!key) return null;
      const name = typeof parsed.file_name === "string" ? parsed.file_name : undefined;
      return { text: "", resources: [{ key, type: "file", kind: "file", ...(name ? { name } : {}) }] };
    }
    default:
      return null;
  }
}
