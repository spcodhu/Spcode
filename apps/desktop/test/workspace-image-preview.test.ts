import { imageMimeOfPath } from "@spcode/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useStore } from "../src/renderer/src/store.js";

/**
 * 工作区图片入口点击路由：位图（png/jpg/jpeg/gif/webp/bmp）走全屏灯箱，
 * 与生图画廊同一预览效果；文本/SVG 等仍走右侧面板文本预览。
 * 主进程边界（路径守卫/签名校验）由 workspace-file.test.ts 覆盖，这里只验渲染层路由。
 */

const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function stubSpcodeApi() {
  const readWorkspaceImage = vi.fn(async (path: string) => ({
    path: `/cwd/${path}`,
    mimeType: "image/png",
    data: PNG_BASE64,
  }));
  const readWorkspaceFile = vi.fn(async (path: string) => ({ path: `/cwd/${path}`, text: "text content" }));
  vi.stubGlobal("window", { spcode: { readWorkspaceImage, readWorkspaceFile } });
  return { readWorkspaceImage, readWorkspaceFile };
}

function seedSession(sessionId: string) {
  useStore.setState((s) => ({
    activeSessionId: sessionId,
    sessions: {
      ...s.sessions,
      [sessionId]: {
        meta: {
          id: sessionId,
          mode: "project" as const,
          cwd: "/cwd",
          title: "t",
          model: null,
          thinkingLevel: "off",
          createdAt: 0,
          updatedAt: 0,
        },
        messages: [],
        running: false,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          costInput: 0,
          costOutput: 0,
          costCacheRead: 0,
          costCacheWrite: 0,
          costTotal: 0,
          count: 0,
        },
        supportedThinkingLevels: [],
        todos: [],
        tasks: [],
      },
    },
  }));
}

beforeEach(() => {
  useStore.setState(useStore.getInitialState(), true);
  seedSession("s1");
});

afterEach(() => {
  useStore.setState(useStore.getInitialState(), true);
  vi.unstubAllGlobals();
});

describe("imageMimeOfPath 扩展名判定", () => {
  it("位图扩展名大小写不敏感，跨平台路径取最后一段", () => {
    expect(imageMimeOfPath("artifacts/a.png")).toBe("image/png");
    expect(imageMimeOfPath("C:\\shots\\A.PNG")).toBe("image/png");
    expect(imageMimeOfPath("a.jpeg")).toBe("image/jpeg");
    expect(imageMimeOfPath("a.webp")).toBe("image/webp");
    expect(imageMimeOfPath("a.bmp")).toBe("image/bmp");
    expect(imageMimeOfPath("a.gif")).toBe("image/gif");
  });

  it("非位图与无扩展名不路由到灯箱", () => {
    expect(imageMimeOfPath("a.svg")).toBeUndefined();
    expect(imageMimeOfPath("notes.txt")).toBeUndefined();
    expect(imageMimeOfPath("README")).toBeUndefined();
    expect(imageMimeOfPath(".png")).toBeUndefined();
    expect(imageMimeOfPath("dir.png/notes.txt")).toBeUndefined();
  });
});

describe("openWorkspaceFile 图片路由", () => {
  it("位图入口读位图并进全屏灯箱，不产生文本预览标签", async () => {
    const { readWorkspaceImage, readWorkspaceFile } = stubSpcodeApi();
    await useStore.getState().openWorkspaceFile({ path: "artifacts/arch.png", kind: "file" });
    expect(readWorkspaceImage).toHaveBeenCalledWith("artifacts/arch.png", "s1");
    expect(readWorkspaceFile).not.toHaveBeenCalled();
    expect(useStore.getState().workspaceImagePreview).toEqual({
      name: "arch.png",
      mimeType: "image/png",
      data: PNG_BASE64,
    });
    expect(useStore.getState().workspacePanels.s1).toBeUndefined();
    expect(useStore.getState().lastError).toBeNull();
  });

  it("大写扩展名同样进灯箱", async () => {
    const { readWorkspaceImage } = stubSpcodeApi();
    await useStore.getState().openWorkspaceFile({ path: "SHOT.PNG", kind: "file" });
    expect(readWorkspaceImage).toHaveBeenCalledWith("SHOT.PNG", "s1");
    expect(useStore.getState().workspaceImagePreview?.name).toBe("SHOT.PNG");
  });

  it("文本与 SVG 仍走右侧面板文本预览", async () => {
    const { readWorkspaceImage, readWorkspaceFile } = stubSpcodeApi();
    await useStore.getState().openWorkspaceFile({ path: "notes.txt", kind: "file" });
    await useStore.getState().openWorkspaceFile({ path: "vector.svg", kind: "file" });
    expect(readWorkspaceImage).not.toHaveBeenCalled();
    expect(readWorkspaceFile).toHaveBeenCalledTimes(2);
    expect(useStore.getState().workspaceImagePreview).toBeNull();
    expect(useStore.getState().workspacePanels.s1?.files.map((f) => f.path)).toEqual([
      "/cwd/notes.txt",
      "/cwd/vector.svg",
    ]);
  });

  it("位图读取失败上抬真实错误，不伪造预览", async () => {
    const { readWorkspaceFile } = stubSpcodeApi();
    const readWorkspaceImage = vi.fn(async () => {
      throw new Error("File is too large to preview: big.png");
    });
    vi.stubGlobal("window", { spcode: { readWorkspaceImage, readWorkspaceFile } });
    await useStore.getState().openWorkspaceFile({ path: "big.png", kind: "file" });
    expect(useStore.getState().workspaceImagePreview).toBeNull();
    expect(useStore.getState().lastError).toContain("File is too large to preview: big.png");
    expect(useStore.getState().workspacePanels.s1).toBeUndefined();
  });
});
