import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ClientRootInit } from "@/components/layout/client-root-init";
import { fetchSessionState, type SessionState } from "@/services/api/session";
import { probeImageSession } from "@/services/api/image";
import { fetchMediaModels } from "@/services/api/media-models";
import { fetchMediaAPIKeys, switchMediaAPIKey } from "@/services/api/media-api-keys";
import { useConfigStore } from "@/stores/use-config-store";
import { bindSessionAPIKey, resetMediaAPIKeyStore } from "@/stores/use-media-api-key-store";
import { refreshSession, resetSessionStoreForTest, useSessionStore } from "@/stores/use-session-store";

vi.mock("antd", () => ({ App: { useApp: () => ({ message: { success: vi.fn(), error: vi.fn() } }) } }));
vi.mock("@/hooks/use-prompt-source-scheduler", () => ({ usePromptSourceScheduler: vi.fn() }));
vi.mock("@/services/api/session", () => ({ fetchSessionState: vi.fn() }));
vi.mock("@/services/api/image", () => ({ probeImageSession: vi.fn(), fetchChannelModels: vi.fn() }));
vi.mock("@/services/api/media-models", () => ({ fetchMediaModels: vi.fn() }));
vi.mock("@/services/api/media-api-keys", async (original) => ({ ...await original<object>(), fetchMediaAPIKeys: vi.fn(), switchMediaAPIKey: vi.fn() }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const anonymous: SessionState = { authSource: null, user: null, hasApiKey: false };
const signedIn: SessionState = { authSource: "password", user: { id: 42, username: "tester", email: "user@example.test", role: "user" }, hasApiKey: true };
let session: SessionState;
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
    vi.resetAllMocks();
    resetSessionStoreForTest();
    resetMediaAPIKeyStore();
    useConfigStore.setState(useConfigStore.getInitialState());
    session = anonymous;
    vi.mocked(fetchSessionState).mockImplementation(async () => session);
    vi.mocked(probeImageSession).mockImplementation(async () => session.authSource !== null);
    vi.mocked(fetchMediaModels).mockResolvedValue([]);
    vi.mocked(fetchMediaAPIKeys).mockResolvedValue([]);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    window.history.replaceState({}, "", "/");
});

async function openImage() {
    const router = createMemoryRouter([{ path: "*", element: <ClientRootInit><div /></ClientRootInit> }], { initialEntries: ["/image"] });
    await act(async () => root.render(<StrictMode><RouterProvider router={router} /></StrictMode>));
    return router;
}

describe("媒体站会话更新", () => {
    it("在同一标签登录、退出和再次登录后重新检查生图鉴权", async () => {
        const router = await openImage();
        expect(useConfigStore.getState().cookieSessionReady).toBe(false);

        await act(async () => router.navigate("/login?redirect=%2Fimage"));
        session = signedIn;
        await act(refreshSession);
        await act(async () => router.navigate("/image", { replace: true }));
        expect(useConfigStore.getState().cookieSessionReady).toBe(true);
        expect(fetchMediaAPIKeys).toHaveBeenCalled();

        await act(async () => router.navigate("/account"));
        session = anonymous;
        await act(async () => useSessionStore.getState().clear());
        await act(async () => router.navigate("/image"));
        expect(useConfigStore.getState().cookieSessionReady).toBe(false);

        session = signedIn;
        await act(refreshSession);
        expect(useConfigStore.getState().cookieSessionReady).toBe(true);
    });

    it("切换会话 Key 后重新读取媒体模型", async () => {
        session = signedIn;
        await openImage();
        const previous = vi.mocked(fetchMediaModels).mock.calls.length;

        await act(async () => bindSessionAPIKey(12));

        expect(switchMediaAPIKey).toHaveBeenCalledWith(12);
        expect(vi.mocked(fetchMediaModels).mock.calls.slice(previous).map(([kind]) => kind)).toEqual(["image", "video"]);
    });

    it("过期的匿名探测结果无法覆盖登录后的鉴权", async () => {
        let finishOldProbe: (ready: boolean) => void = () => undefined;
        vi.mocked(probeImageSession).mockImplementation(() => session.authSource ? Promise.resolve(true) : new Promise((resolve) => { finishOldProbe = resolve; }));
        await openImage();
        session = signedIn;

        await act(refreshSession);
        expect(useConfigStore.getState().cookieSessionReady).toBe(true);
        await act(async () => finishOldProbe(false));
        expect(useConfigStore.getState().cookieSessionReady).toBe(true);
    });

    it("探测异常时可重试，成功后关闭提示", async () => {
        session = signedIn;
        vi.mocked(probeImageSession).mockRejectedValueOnce(new Error("网关不可用"));
        await openImage();
        expect(useConfigStore.getState().credentialPrompt).toBe("retry");

        await act(refreshSession);
        expect(useConfigStore.getState()).toMatchObject({ cookieSessionReady: true, credentialPrompt: null });
    });

    it("成功登录但缺少 Key 时引导用户管理 Key", async () => {
        session = { ...signedIn, hasApiKey: false };
        await openImage();

        expect(useConfigStore.getState()).toMatchObject({ cookieSessionReady: true, credentialPrompt: "createKey" });
    });

    it("模型响应异常时保留登录状态，并允许重新读取模型", async () => {
        session = signedIn;
        vi.mocked(fetchMediaModels).mockRejectedValueOnce(new Error("图片模型接口返回格式无效"));
        await openImage();
        expect(useConfigStore.getState()).toMatchObject({ cookieSessionReady: true, mediaModelErrors: { image: "图片模型接口返回格式无效" } });
        const { config, isAiConfigReady } = useConfigStore.getState();
        expect(isAiConfigReady(config, config.imageModel)).toBe(false);

        await act(refreshSession);
        expect(useConfigStore.getState().mediaModelStatus.image).toBe("ready");
    });

    it("模型目录加载期间点击生成只显示检查状态", async () => {
        session = signedIn;
        let finishModels: (models: []) => void = () => undefined;
        vi.mocked(fetchMediaModels).mockImplementationOnce(() => new Promise((resolve) => { finishModels = resolve; }));
        await openImage();

        expect(useConfigStore.getState().openConfigDialog(true)).toBe("checking");
        await act(async () => finishModels([]));
        expect(useConfigStore.getState().cookieSessionCheck).toBe("idle");
        expect(useConfigStore.getState().credentialPrompt).toBeNull();
        expect(useConfigStore.getState().openConfigDialog(true)).toBe("createKey");
    });

    it("视频目录在加载时已就绪的图片模型可以使用", async () => {
        session = signedIn;
        const image = { id: "image", model: "image", mediaType: "image" as const, providerName: "", apiMode: "", priceQuota: 0, displayName: "Image" };
        vi.mocked(fetchMediaModels).mockImplementation((capability) => capability === "video" ? new Promise(() => undefined) : Promise.resolve([image]));
        await openImage();

        const { config, mediaModelStatus, isAiConfigReady } = useConfigStore.getState();
        expect(mediaModelStatus.video).toBe("loading");
        expect(isAiConfigReady(config, config.imageModel)).toBe(true);
    });

    it("更换账号后旧的文本目录不会继续出现在可选模型里", async () => {
        session = signedIn;
        await openImage();
        useConfigStore.getState().applyMediaModels("text", [{ id: "old-text", model: "old-text", mediaType: "text", providerName: "", apiMode: "", priceQuota: 0, displayName: "Old Text" }]);
        session = { ...signedIn, user: { ...signedIn.user!, id: 43 } };

        await act(refreshSession);

        const { mediaModels, config } = useConfigStore.getState();
        expect(mediaModels.text).toEqual([]);
        expect(config.channels[0].models.some((model) => model.name === "old-text")).toBe(false);
    });

    it("Sub2API 菜单启动清除手填 Key 并继续使用会话", async () => {
        session = { ...signedIn, authSource: "launch" };
        window.history.replaceState({}, "", "/image?sub2apiLaunch=1");
        const { config } = useConfigStore.getState();
        useConfigStore.setState({ config: { ...config, apiKey: "fixture-manual", channels: [{ ...config.channels[0], apiKey: "fixture-manual" }] } });

        await openImage();

        expect(probeImageSession).toHaveBeenCalledWith("", expect.any(AbortSignal));
        expect(useConfigStore.getState()).toMatchObject({ cookieSessionReady: true, config: { apiKey: "" } });
        expect(window.location.search).toBe("");
    });
});
