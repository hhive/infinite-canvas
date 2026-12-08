import { beforeEach, describe, expect, it, vi } from "vitest";

const { fetchMediaAPIKeys, fetchMediaModels, switchMediaAPIKey, refreshSession } = vi.hoisted(() => ({
    fetchMediaAPIKeys: vi.fn(),
    fetchMediaModels: vi.fn(),
    switchMediaAPIKey: vi.fn(),
    refreshSession: vi.fn(),
}));

vi.mock(import("@/services/api/media-api-keys"), async (importOriginal) => {
    const actual = await importOriginal();
    return { ...actual, fetchMediaAPIKeys, switchMediaAPIKey };
});
vi.mock("@/services/api/media-models", () => ({ fetchMediaModels }));
vi.mock(import("@/stores/use-session-store"), async (importOriginal) => {
    const actual = await importOriginal();
    return { ...actual, refreshSession };
});

import { useConfigStore } from "@/stores/use-config-store";
import { bindSessionAPIKey, currentMediaModelRequestEpoch, ensureMediaAPIKeysLoaded, ensureMediaModelsLoaded, isMediaModelRequestEpochCurrent, resetMediaAPIKeyStore, useMediaAPIKeyStore } from "@/stores/use-media-api-key-store";

const emptyMediaModels = { image: [], video: [], text: [] };

const keys = [
    { id: 10, name: "Launch", maskedKey: "****0010", groupName: "默认", imageModelCount: 1, videoModelCount: 0, textModelCount: 0, current: true },
    { id: 20, name: "视频", maskedKey: "****0020", groupName: "视频", imageModelCount: 0, videoModelCount: 4, textModelCount: 0, current: false },
    { id: 30, name: "后建图片", maskedKey: "****0030", groupName: "图片", imageModelCount: 2, videoModelCount: 0, textModelCount: 0, current: false },
];

beforeEach(() => {
    vi.clearAllMocks();
    resetMediaAPIKeyStore();
    fetchMediaAPIKeys.mockResolvedValue(keys);
    switchMediaAPIKey.mockResolvedValue(undefined);
    fetchMediaModels.mockImplementation(async (capability: string) => [{ id: capability, mediaType: capability, model: `${capability}-model`, displayName: capability, providerName: "", apiMode: "", priceQuota: 0 }]);
    useConfigStore.setState({ mediaModels: { ...emptyMediaModels }, mediaModelStatus: { image: "idle", video: "idle", text: "idle" }, mediaModelErrors: { image: "", video: "", text: "" } });
});

describe("Media API Key session selection", () => {
    it("keeps the launch key when it supports the active media type", async () => {
        await useMediaAPIKeyStore.getState().activate("image", false);
        expect(switchMediaAPIKey).not.toHaveBeenCalled();
        expect(useMediaAPIKeyStore.getState().currentKeyId).toBe(10);
    });

    it("auto switches once using the stable server order when the launch key has zero models", async () => {
        await useMediaAPIKeyStore.getState().activate("video", false);
        expect(switchMediaAPIKey).toHaveBeenCalledWith(20);
        expect(fetchMediaModels).toHaveBeenCalledTimes(3);
        expect(useMediaAPIKeyStore.getState().currentKeyId).toBe(20);
    });

    it("refreshes the text catalog together with image and video on a key switch", async () => {
        await useMediaAPIKeyStore.getState().activate("video", false);
        await vi.waitFor(() => expect(useConfigStore.getState().mediaModels.text[0]?.model).toBe("text-model"));
        expect(fetchMediaModels.mock.calls.map(([capability]) => capability).sort()).toEqual(["image", "text", "video"]);
    });

    it("keeps the key switch when only the text catalog fails", async () => {
        fetchMediaModels.mockImplementation(async (capability: string) => {
            if (capability === "text") throw new Error("文本目录不可用");
            return [{ id: capability, mediaType: capability, model: `${capability}-model`, displayName: capability, providerName: "", apiMode: "", priceQuota: 0 }];
        });

        await useMediaAPIKeyStore.getState().activate("video", false);

        expect(useMediaAPIKeyStore.getState()).toMatchObject({ currentKeyId: 20, error: "" });
        expect(useConfigStore.getState().mediaModels.image[0]?.model).toBe("image-model");
        expect(useConfigStore.getState().mediaModels.text).toEqual([]);
        expect(switchMediaAPIKey.mock.calls.map(([id]) => id)).toEqual([20]);
    });

    it("never filters keys by the text model count", async () => {
        await useMediaAPIKeyStore.getState().select(20, "text");
        expect(switchMediaAPIKey).toHaveBeenCalledWith(20);
        expect(useMediaAPIKeyStore.getState()).toMatchObject({ currentKeyId: 20, error: "" });
    });

    it("invalidates startup model responses when a key switch begins", async () => {
        const startupEpoch = currentMediaModelRequestEpoch();
        await useMediaAPIKeyStore.getState().activate("video", false);
        expect(isMediaModelRequestEpochCurrent(startupEpoch)).toBe(false);
        expect(isMediaModelRequestEpochCurrent(currentMediaModelRequestEpoch())).toBe(true);
    });

    it("remembers independent image and video preferences for this in-memory session", async () => {
        await useMediaAPIKeyStore.getState().activate("video", false);
        await useMediaAPIKeyStore.getState().select(30, "image");
        await useMediaAPIKeyStore.getState().activate("video", false);
        await useMediaAPIKeyStore.getState().activate("image", false);
        expect(switchMediaAPIKey.mock.calls.map(([id]) => id)).toEqual([20, 30, 20, 30]);
    });

    it("does not auto switch while a task is active or the context is inactive", async () => {
        await useMediaAPIKeyStore.getState().activate("video", true);
        await useMediaAPIKeyStore.getState().activate("video", false, false);
        expect(switchMediaAPIKey).not.toHaveBeenCalled();
    });

    it("keeps the previous state and models when switching fails", async () => {
        switchMediaAPIKey.mockRejectedValueOnce(new Error("切换失败"));
        useConfigStore.setState({ mediaModels: { image: [{ id: 1, mediaType: "image", model: "old", displayName: "old", providerName: "", apiMode: "", priceQuota: 0 }], video: [], text: [] } });
        await expect(useMediaAPIKeyStore.getState().activate("video", false)).resolves.toBeUndefined();
        expect(useMediaAPIKeyStore.getState()).toMatchObject({ currentKeyId: 10, error: "切换失败" });
        expect(useConfigStore.getState().mediaModels.image[0]?.model).toBe("old");
    });

    it("rolls the server session back when either model refresh fails", async () => {
        useConfigStore.setState({ mediaModels: { image: [{ id: 1, mediaType: "image", model: "old", displayName: "old", providerName: "", apiMode: "", priceQuota: 0 }], video: [], text: [] } });
        fetchMediaModels.mockImplementation(async (capability: string) => {
            if (capability === "video") throw new Error("刷新失败");
            return [{ id: 2, mediaType: "image", model: "new", displayName: "new", providerName: "", apiMode: "", priceQuota: 0 }];
        });

        await useMediaAPIKeyStore.getState().activate("video", false);
        await Promise.resolve();
        await Promise.resolve();

        expect(switchMediaAPIKey.mock.calls.map(([id]) => id)).toEqual([20, 10]);
        expect(useMediaAPIKeyStore.getState()).toMatchObject({ currentKeyId: 10, error: "刷新失败" });
        expect(useConfigStore.getState().mediaModels.image[0]?.model).toBe("old");
        // 切换已回滚，失败 Key 的文本目录不能再写进配置
        expect(fetchMediaModels.mock.calls.some(([capability]) => capability === "text")).toBe(true);
        expect(useConfigStore.getState().mediaModels.text).toEqual([]);
    });

    it("刷新会话状态，让新绑定的 Key 参与就绪判定", async () => {
        // hasApiKey 参与「就绪」判定；切换成功后不刷新，用户会被自己的陈旧状态拦住。
        await useMediaAPIKeyStore.getState().select(30, "image");

        expect(switchMediaAPIKey).toHaveBeenCalledWith(30);
        expect(refreshSession).toHaveBeenCalled();
    });

    it("切换成功但文本目录读取失败时清除上一把 Key 的目录", async () => {
        const previous = { id: "old-text", mediaType: "text" as const, model: "old-text", displayName: "Old text", providerName: "", apiMode: "", priceQuota: 0 };
        useConfigStore.getState().applyMediaModels("text", [previous]);
        fetchMediaModels.mockImplementation(async (capability: string) => {
            if (capability === "text") throw new Error("文本目录暂不可用");
            return [];
        });

        await useMediaAPIKeyStore.getState().select(30, "image");

        const { config, mediaModels } = useConfigStore.getState();
        expect(useMediaAPIKeyStore.getState().currentKeyId).toBe(30);
        expect(mediaModels.text).toEqual([]);
        expect(config.textModels).toEqual([]);
        expect(config.textModel).toBe("default::old-text");
    });

    it("绑定入口刷新会话状态，并在途时置 keySwitchInFlight", async () => {
        // 用户中心「设为当前」与生成页选择器共用这个入口（评审 F1）：漏刷会让刚启用 Key
        // 的用户回工作台时被就绪判定误拦，且只有整页刷新才恢复。
        const inflight: boolean[] = [];
        const unsubscribe = useConfigStore.subscribe((state) => inflight.push(state.keySwitchInFlight));

        await bindSessionAPIKey(30);
        unsubscribe();

        expect(switchMediaAPIKey).toHaveBeenCalledWith(30);
        expect(refreshSession).toHaveBeenCalled();
        expect(inflight).toContain(true);
        expect(useConfigStore.getState().keySwitchInFlight).toBe(false);
    });

    it("绑定失败时同样复位在途标记", async () => {
        switchMediaAPIKey.mockRejectedValueOnce(new Error("绑定失败"));

        await expect(bindSessionAPIKey(30)).rejects.toThrow("绑定失败");

        expect(useConfigStore.getState().keySwitchInFlight).toBe(false);
    });

    it("服务端切换本身失败时不刷新会话状态", async () => {
        switchMediaAPIKey.mockRejectedValueOnce(new Error("切换失败"));

        await useMediaAPIKeyStore.getState().select(30, "image");

        expect(refreshSession).not.toHaveBeenCalled();
    });

    it("accepts only the latest rapid manual selection result", async () => {
        let finishFirst!: () => void;
        let serverKey = 10;
        switchMediaAPIKey
            .mockImplementationOnce(() => new Promise<void>((resolve) => { finishFirst = () => { serverKey = 30; resolve(); }; }))
            .mockImplementationOnce(async () => { serverKey = 20; });
        fetchMediaModels.mockImplementation(async (capability: string) => [{ id: `${capability}-${serverKey}`, mediaType: capability, model: `${capability}-${serverKey}`, displayName: capability, providerName: "", apiMode: "", priceQuota: 0 }]);
        const first = useMediaAPIKeyStore.getState().select(30, "image");
        const second = useMediaAPIKeyStore.getState().select(20, "video");
        await vi.waitFor(() => expect(switchMediaAPIKey.mock.calls.map(([id]) => id)).toEqual([30]));
        finishFirst();
        await Promise.all([first, second]);
        expect(useMediaAPIKeyStore.getState().currentKeyId).toBe(20);
        expect(useConfigStore.getState().mediaModels.image[0]?.model).toBe("image-20");
        expect(useConfigStore.getState().mediaModels.video[0]?.model).toBe("video-20");
        expect(switchMediaAPIKey.mock.calls.every(([, signal]) => signal === undefined)).toBe(true);
    });
});

describe("ensureMediaAPIKeysLoaded", () => {
    it("只加载 Key 列表，不发送切换请求，currentKeyId 只对齐服务端当前值", async () => {
        await expect(ensureMediaAPIKeysLoaded()).resolves.toBeUndefined();

        expect(fetchMediaAPIKeys).toHaveBeenCalledTimes(1);
        expect(switchMediaAPIKey).not.toHaveBeenCalled();
        expect(useMediaAPIKeyStore.getState()).toMatchObject({ status: "ready", currentKeyId: 10 });
    });

    it("已加载后重复调用不重复请求，也不改动当前 Key", async () => {
        await ensureMediaAPIKeysLoaded();
        await ensureMediaAPIKeysLoaded();

        expect(fetchMediaAPIKeys).toHaveBeenCalledTimes(1);
        expect(useMediaAPIKeyStore.getState().currentKeyId).toBe(10);
        expect(switchMediaAPIKey).not.toHaveBeenCalled();
    });

    it("加载失败时静默返回，不抛错也不切换 Key", async () => {
        fetchMediaAPIKeys.mockRejectedValueOnce(new Error("Key 列表不可用"));

        await expect(ensureMediaAPIKeysLoaded()).resolves.toBeUndefined();

        expect(useMediaAPIKeyStore.getState()).toMatchObject({ status: "unavailable", currentKeyId: null, error: "Key 列表不可用" });
        expect(switchMediaAPIKey).not.toHaveBeenCalled();
    });
});

describe("ensureMediaModelsLoaded", () => {
    it("reuses an already loaded catalog without another request", async () => {
        useConfigStore.setState({ mediaModels: { ...emptyMediaModels, text: [{ id: "gpt-6-astra", mediaType: "text", model: "gpt-6-astra", displayName: "gpt-6-astra", providerName: "", apiMode: "", priceQuota: 0 }] } });
        await expect(ensureMediaModelsLoaded("text")).resolves.toMatchObject([{ model: "gpt-6-astra" }]);
        expect(fetchMediaModels).not.toHaveBeenCalled();
    });

    it("loads the text catalog on demand and writes it into the config store", async () => {
        await expect(ensureMediaModelsLoaded("text")).resolves.toMatchObject([{ model: "text-model" }]);
        expect(fetchMediaModels).toHaveBeenCalledWith("text", "");
        expect(useConfigStore.getState().mediaModels.text[0]?.model).toBe("text-model");
    });

    it("returns an empty catalog silently when the request fails", async () => {
        fetchMediaModels.mockRejectedValueOnce(new Error("文本目录不可用"));
        await expect(ensureMediaModelsLoaded("text")).resolves.toEqual([]);
        expect(useConfigStore.getState().mediaModels.text).toEqual([]);
    });

    it("does not touch the media catalog when the user configured an API key manually", async () => {
        useConfigStore.setState((state) => ({ config: { ...state.config, apiKey: "manual-secret" } }));

        await expect(ensureMediaModelsLoaded("text")).resolves.toEqual([]);

        expect(fetchMediaModels).not.toHaveBeenCalled();
    });
});
