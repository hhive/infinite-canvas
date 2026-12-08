import { useMemo } from "react";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { nanoid } from "nanoid";

import i18n from "@/i18n";
import { normalizeImageComplexity, normalizeImageFrameCount, normalizeImageFrameDurationMs, normalizeImageOutputFormat } from "@/lib/image-26";
import type { MediaCapability, MediaModel } from "@/services/api/media-models";
import { useSessionStore } from "@/stores/use-session-store";

export type ApiCallFormat = "openai" | "gemini" | "ark";
export type ModelCapability = "image" | "video" | "text" | "audio";
export type ReasoningEffort = "auto" | "low" | "medium" | "high" | "xhigh";

export type ChannelModel = {
    name: string;
    capability: ModelCapability;
    script?: string;
};

export type ModelChannel = {
    id: string;
    name: string;
    baseUrl: string;
    apiKey: string;
    apiFormat: ApiCallFormat;
    // Persisted dev builds stored strings; query helpers normalize both shapes during migration.
    // Keep this permissive until all persisted clients have passed through normalization.
    models: any[];
};

export type AiConfig = {
    channelMode: "remote" | "local";
    baseUrl: string;
    apiKey: string;
    apiFormat: ApiCallFormat;
    channels: ModelChannel[];
    model: string;
    imageModel: string;
    videoModel: string;
    textModel: string;
    audioModel: string;
    audioVoice: string;
    audioFormat: string;
    audioSpeed: string;
    audioInstructions: string;
    videoSeconds: string;
    videoChargeMode: "cnt" | "second";
    vquality: string;
    videoGenerateAudio: string;
    videoWatermark: string;
    videoMode: string;
    systemPrompt: string;
    reasoningEffort: ReasoningEffort;
    models: string[];
    imageModels: string[];
    videoModels: string[];
    textModels: string[];
    audioModels: string[];
    quality: string;
    size: string;
    background: string;
    count: string;
    canvasImageCount: string;
    imageComplexity: string;
    imageFormat: string;
    imageFrameCount: string;
    imageFrameDurationMs: string;
    imageSvgModel: string;
    proxyEnabled: boolean;
    proxyUrl: string;
    nodeRegenerateBehavior: "new-node" | "overwrite";
    autoFocusOnSelect: boolean;
};

export type WebdavSyncConfig = {
    url: string;
    username: string;
    password: string;
    directory: string;
    lastSyncedAt: string;
};
export type ConfigTabKey = "channels" | "models" | "local-proxy" | "preferences" | "prompt-sources" | "webdav" | "local-storage" | "codex";

export type ChannelCredentialsImportResult = {
    status: "created" | "updated" | "missing-base-url" | "invalid-base-url";
    channelName?: string;
};

export const CONFIG_STORE_KEY = "infinite-canvas:ai_config_store";
const CHANNEL_MODEL_SEPARATOR = "::";
const OPENAI_BASE_URL = "https://api.openai.com";
const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com";
const ARK_BASE_URL = "https://ark.cn-beijing.volces.com/api/v3";
export const SAME_ORIGIN_API_BASE_URL = window.location.origin;
export const LOCAL_PROXY_PACKAGE = "@basketikun/canvas-proxy";
export const DEFAULT_LOCAL_PROXY_URL = "http://127.0.0.1:23210";

function isSameOriginMediaChannel(channel: Pick<ModelChannel, "baseUrl">) {
    try {
        return new URL(channel.baseUrl.trim()).origin === new URL(SAME_ORIGIN_API_BASE_URL).origin;
    } catch {
        return false;
    }
}

export function stripPersistedMediaCatalog(config: AiConfig): AiConfig {
    const persistedChannels = Array.isArray(config.channels) ? config.channels : [];
    const channels = persistedChannels.map((channel, index) => {
        if (index !== 0 || !isSameOriginMediaChannel(channel)) return channel;
        return {
            ...channel,
            // 图片、视频和文本目录每次从媒体 API 读取；音频仍是用户配置项，继续持久化。
            models: normalizeChannelModels(channel.models).filter((model) => model.capability === "audio"),
        };
    });
    const mediaChannel = channels[0] && isSameOriginMediaChannel(channels[0]);
    return {
        ...config,
        channels,
        models: mediaChannel ? modelOptionsFromChannels(channels) : config.models,
        imageModels: mediaChannel ? [] : config.imageModels,
        videoModels: mediaChannel ? [] : config.videoModels,
        textModels: mediaChannel ? [] : config.textModels,
    };
}

export const defaultConfig: AiConfig = {
    channelMode: "local",
    baseUrl: OPENAI_BASE_URL,
    apiKey: "",
    apiFormat: "openai",
    channels: [
        {
            id: "default",
            name: i18n.t("config.channels.defaultName"),
            baseUrl: OPENAI_BASE_URL,
            apiKey: "",
            apiFormat: "openai",
            models: [
                { name: "gpt-image-2", capability: "image" },
                { name: "grok-imagine-video", capability: "video" },
                { name: "gpt-5.5", capability: "text" },
                { name: "gpt-4o-mini-tts", capability: "audio" },
            ],
        },
    ],
    model: "default::gpt-image-2",
    imageModel: "default::gpt-image-2",
    videoModel: "default::grok-imagine-video",
    textModel: "default::gpt-5.5",
    audioModel: "default::gpt-4o-mini-tts",
    audioVoice: "alloy",
    audioFormat: "mp3",
    audioSpeed: "1",
    audioInstructions: "",
    videoSeconds: "6",
    videoChargeMode: "cnt",
    vquality: "720",
    videoGenerateAudio: "true",
    videoWatermark: "false",
    videoMode: "frames",
    systemPrompt: "",
    reasoningEffort: "auto",
    models: ["default::gpt-image-2", "default::grok-imagine-video", "default::gpt-5.5", "default::gpt-4o-mini-tts"],
    imageModels: ["default::gpt-image-2"],
    videoModels: ["default::grok-imagine-video"],
    textModels: ["default::gpt-5.5"],
    audioModels: ["default::gpt-4o-mini-tts"],
    quality: "auto",
    size: "1:1",
    background: "",
    count: "1",
    canvasImageCount: "3",
    imageComplexity: "auto",
    imageFormat: "png",
    imageFrameCount: "9",
    imageFrameDurationMs: "200",
    imageSvgModel: "gpt-6.1-sol",
    proxyEnabled: false,
    proxyUrl: DEFAULT_LOCAL_PROXY_URL,
    nodeRegenerateBehavior: "new-node",
    autoFocusOnSelect: false,
};

export const defaultWebdavSyncConfig: WebdavSyncConfig = {
    url: "",
    username: "",
    password: "",
    directory: "infinite-canvas",
    lastSyncedAt: "",
};

type ConfigStore = {
    config: AiConfig;
    webdav: WebdavSyncConfig;
    isConfigOpen: boolean;
    credentialPrompt: CredentialPrompt | null;
    /** 会话 Key 绑定是否在途（由 use-media-api-key-store 推入）。在途时就绪判定 fail-open。 */
    keySwitchInFlight: boolean;
    configTab: ConfigTabKey;
    shouldPromptContinue: boolean;
    cookieSessionReady: boolean;
    cookieSessionCheck: "idle" | "checking" | "error";
    mediaModels: Record<MediaCapability, MediaModel[]>;
    mediaModelStatus: Record<MediaCapability, "idle" | "loading" | "ready" | "error">;
    mediaModelErrors: Record<MediaCapability, string>;
    mediaModelsRefreshedAt: Record<MediaCapability, string>;
    updateConfig: <K extends keyof AiConfig>(key: K, value: AiConfig[K]) => void;
    importChannelCredentials: (input: { baseUrl?: string | null; apiKey?: string | null }) => ChannelCredentialsImportResult;
    updateWebdavConfig: <K extends keyof WebdavSyncConfig>(key: K, value: WebdavSyncConfig[K]) => void;
    isAiConfigReady: (config: AiConfig, model: string) => boolean;
    setCookieSessionReady: (ready: boolean) => void;
    setCookieSessionCheck: (check: ConfigStore["cookieSessionCheck"]) => void;
    /**
     * `shouldPromptContinue=true` 时返回实际打开的提示种类：调用方据此决定要不要再补一句
     * 文案（登录提示自身已说明动作，再叠一句「请先完成配置」会与之矛盾）。
     */
    openConfigDialog: (shouldPromptContinue?: boolean, tab?: ConfigTabKey) => MissingKeyPrompt;
    openCredentialPrompt: (kind: CredentialPrompt) => void;
    closeCredentialPrompt: () => void;
    setConfigDialogOpen: (isOpen: boolean) => void;
    clearPromptContinue: () => void;
    clearAPIKeys: () => void;
    invalidateSessionCatalog: () => void;
    setMediaModelsLoading: (capability: MediaCapability) => void;
    setMediaModelsError: (capability: MediaCapability, error: string, clear?: boolean) => void;
    applyMediaModels: (capability: MediaCapability, models: MediaModel[], preserveSelection?: boolean) => void;
};

const VIDEO_KEYWORDS = ["seedance", "video", "sora", "veo", "kling", "wan", "hailuo"];

export function boolConfig(value: string, fallback: boolean) {
    return value ? value === "true" : fallback;
}
const AUDIO_KEYWORDS = ["audio", "tts", "speech", "voice", "music", "sound"];
const IMAGE_KEYWORDS = ["seedream", "gpt-image", "image", "dall-e", "dalle", "imagen", "flux", "sdxl", "stable-diffusion", "midjourney"];

/** Best-effort default capability for a freshly fetched model name; user can override in the channel editor. */
export function guessCapability(name: string): ModelCapability {
    const value = name.toLowerCase();
    if (VIDEO_KEYWORDS.some((keyword) => value.includes(keyword))) return "video";
    if (AUDIO_KEYWORDS.some((keyword) => value.includes(keyword))) return "audio";
    if (IMAGE_KEYWORDS.some((keyword) => value.includes(keyword))) return "image";
    return "text";
}

function findChannelModel(config: AiConfig, value: string): { channel: ModelChannel; model: ChannelModel } | null {
    const decoded = decodeChannelModel(value);
    const name = decoded?.model || value;
    const channel = decoded ? config.channels.find((item) => item.id === decoded.channelId) : config.channels.find((item) => channelModels(item).some((model) => model.name === name));
    const model = channelModels(channel).find((item) => item.name === name);
    return channel && model ? { channel, model } : null;
}

export function modelCapabilityOf(config: AiConfig, value: string): ModelCapability | undefined {
    return findChannelModel(config, value)?.model.capability;
}

export function modelMatchesCapability(config: AiConfig, value: string, capability?: ModelCapability): boolean;
export function modelMatchesCapability(value: string, capability?: ModelCapability): boolean;
export function modelMatchesCapability(configOrValue: AiConfig | string, valueOrCapability?: string, capability?: ModelCapability) {
    if (typeof configOrValue === "string") {
        if (!valueOrCapability) return true;
        return guessCapability(modelOptionName(configOrValue)) === valueOrCapability;
    }
    const config = configOrValue;
    const value = valueOrCapability || "";
    if (!capability) return true;
    return modelCapabilityOf(config, value) === capability;
}

export function filterModelsByCapability(models: string[], capability?: ModelCapability) {
    return capability ? models.filter((model) => modelMatchesCapability(model, capability)) : models;
}

export function resolveModelForCapability(config: AiConfig, currentModel: string | undefined, capability: ModelCapability) {
    const defaultModel = capability === "image" ? config.imageModel : capability === "video" ? config.videoModel : capability === "audio" ? config.audioModel : config.textModel;
    const fallbackModel = capability === "image" ? defaultConfig.imageModel : capability === "video" ? defaultConfig.videoModel : capability === "audio" ? defaultConfig.audioModel : defaultConfig.textModel;
    for (const model of [currentModel, defaultModel]) {
        if (!model) continue;
        const configuredCapability = modelCapabilityOf(config, model);
        // Keep unavailable selections visible so the readiness check blocks the
        // request. Only a known capability switch may choose another model.
        if (!configuredCapability || configuredCapability === capability) return model;
    }
    return fallbackModel;
}

export function selectableModelsByCapability(config: AiConfig, capability?: ModelCapability) {
    if (!capability) return config.models;
    return config.channels.flatMap((channel) => channelModels(channel).filter((model) => model.capability === capability).map((model) => encodeChannelModel(channel.id, model.name)));
}

/** The user script (if any) attached to a model; empty string means use the system default call. */
export function resolveModelScript(config: AiConfig, value: string) {
    return findChannelModel(config, value)?.model.script?.trim() || "";
}

/**
 * `sessionKeyReady` 表示「走会话模式（没有手填 Key）且会话已绑定可用 API Key」。
 *
 * 注意不能只看探测是否通过：`withAPIUser` 在无 Bearer 时回落到会话、**不要求会话已绑定 Key**，
 * 所以「有会话但零可用 Key」的用户探测也会通过，点了生成才在上游失败。因此这里必须一并
 * 要求 `hasApiKey`，而且要在**调用时现取** —— 工作台的 `activate()` 会在进入后自动绑定 Key，
 * 页面加载时算出的布尔量会过期。
 */
function isAiConfigReady(config: AiConfig, model: string, sessionKeyReady = false) {
    const channel = resolveModelChannel(config, model);
    return Boolean(model.trim() && channel.baseUrl.trim() && (channel.apiKey.trim() || sessionKeyReady));
}

/** 用户是否手填过 Key（顶层 apiKey 或任一渠道的 apiKey）。 */
function hasManualAPIKey(config: AiConfig) {
    return Boolean(config.apiKey.trim() || config.channels.some((channel) => channel.apiKey.trim()));
}

/**
 * 「用到 Key 却没有 Key」时该给哪一种提示。
 *
 * 生成页入口与各生成入口共用：手填过 Key 或存在媒体会话的访客，补救路径是修 Key 或进用户中心，
 * 给渠道配置框；两者都没有的访客（典型是匿名首访）Key 只能由账号提供，应该给**登录提示**——
 * 丢一个渠道配置框给他既看不懂也走不通。
 */
/** 「用到 Key 却没有可用 Key」时的三种去处。 */
export type CredentialPrompt = "login" | "createKey" | "checking" | "retry";
export type MissingKeyPrompt = CredentialPrompt | "config";

/**
 * 按凭据上下文分诊：
 * - 手填过 Key → 渠道配置框（**唯一**该看到它的场景：补救路径就是改渠道 / 换 Key）；
 * - 没有会话 → 登录提示（Key 只能由账号提供）；
 * - 有会话但没有绑定可用 Key → 去创建 / 选择 API Key；
 * - 有会话且有 Key 但凭据仍被拒 → 登录提示（会话或 Key 已失效，重新登录是补救路径）。
 *
 * **「有会话」的用户一律不给渠道配置框**：他的 Key 由账号提供，渠道配置对他没有意义。
 * 线上实测反馈：账号带 Key 的用户点生图被弹「配置与用户偏好」——那正是这条分支的旧行为。
 */
export function resolveMissingKeyPrompt(manualKeyPresent: boolean, hasSession: boolean, hasApiKey: boolean): MissingKeyPrompt {
    if (manualKeyPresent) return "config";
    if (!hasSession) return "login";
    return hasApiKey ? "login" : "createKey";
}

export const useConfigStore = create<ConfigStore>()(
    persist(
        (set, get) => ({
            config: defaultConfig,
            webdav: defaultWebdavSyncConfig,
            isConfigOpen: false,
            credentialPrompt: null,
            keySwitchInFlight: false,
            configTab: "channels",
            shouldPromptContinue: false,
            cookieSessionReady: false,
            cookieSessionCheck: "idle",
            mediaModels: { image: [], video: [], text: [] },
            mediaModelStatus: { image: "idle", video: "idle", text: "idle" },
            mediaModelErrors: { image: "", video: "", text: "" },
            mediaModelsRefreshedAt: { image: "", video: "", text: "" },
            updateConfig: (key, value) =>
                set((state) => ({
                    config: {
                        ...state.config,
                        [key]: value,
                    },
                })),
            importChannelCredentials: (input) => {
                const currentConfig = get().config;
                const result = upsertChannelCredentials(currentConfig, input);
                if (result.config !== currentConfig) set({ config: result.config });
                return { status: result.status, channelName: result.channelName };
            },
            updateWebdavConfig: (key, value) =>
                set((state) => ({
                    webdav: {
                        ...state.webdav,
                        [key]: value,
                    },
                })),
            // hasApiKey 现取：activate() 绑定 Key 后它才为真，用页面加载时的快照会误拦。
            //
            // 只在「明确知道会话没有可用 Key」时才判不就绪；三种「还不知道」一律 fail-open
            // （退回改动前的行为，最坏不差于现状，而误拦是用户可见的坏体验）：
            //   - 会话状态尚未加载完（loaded=false）
            //   - 会话状态读取失败（loadFailed，此时 hasApiKey 是未知而非已知为假）
            //   - Key 正在被切换（绑定已在途，hasApiKey 尚未跟上）
            isAiConfigReady: (config, model) => {
                const session = useSessionStore.getState();
                const settled = session.loaded && !session.loadFailed;
                const capability = model === config.imageModel ? "image" : model === config.videoModel ? "video" : modelCapabilityOf(config, model);
                const catalog = capability === "image" || capability === "video" ? get().mediaModelStatus[capability] : "idle";
                const sessionKeyReady = get().cookieSessionReady && catalog !== "loading" && catalog !== "error" && (!settled || get().keySwitchInFlight || session.hasApiKey);
                return isAiConfigReady(config, model, sessionKeyReady);
            },
            setCookieSessionReady: (cookieSessionReady) => set({ cookieSessionReady }),
            setCookieSessionCheck: (cookieSessionCheck) => set({ cookieSessionCheck }),
            openConfigDialog: (shouldPromptContinue = false, configTab = "channels") => {
                // shouldPromptContinue=true 表示「生成流程因缺少配置/Key 被打断」：调用点全部来自
                // 生成入口（点击生成、模型选择器 onMissingConfig、画布节点生成）。
                // 这类打断按凭据上下文分诊：既没手填 Key 也没有媒体会话的访客，Key 只能由账号提供，
                // 应该去登录／注册，而不是拿到一个对他走不通的渠道配置框。
                // shouldPromptContinue=false 是用户的显式意图（顶栏「系统配置」），永远开配置框。
                if (shouldPromptContinue) {
                    const session = useSessionStore.getState();
                    const { config, cookieSessionReady, cookieSessionCheck, mediaModelErrors } = get();
                    const manualKeyPresent = hasManualAPIKey(config);
                    if (!manualKeyPresent && (cookieSessionCheck !== "idle" || session.loadFailed || (session.hasApiKey && (mediaModelErrors.image || mediaModelErrors.video)))) {
                        const kind = cookieSessionCheck === "checking" && !mediaModelErrors.image && !mediaModelErrors.video ? "checking" : "retry";
                        set({ credentialPrompt: kind });
                        return kind;
                    }
                    const kind = !manualKeyPresent && cookieSessionReady && session.authSource ? "createKey" : resolveMissingKeyPrompt(manualKeyPresent, session.authSource !== null, session.hasApiKey);
                    if (kind !== "config") {
                        set({ credentialPrompt: kind });
                        return kind;
                    }
                }
                set({ isConfigOpen: true, shouldPromptContinue, configTab });
                return "config";
            },
            openCredentialPrompt: (credentialPrompt) => set({ credentialPrompt }),
            closeCredentialPrompt: () => set({ credentialPrompt: null }),
            setConfigDialogOpen: (isConfigOpen) => set({ isConfigOpen }),
            clearPromptContinue: () => set({ shouldPromptContinue: false }),
            clearAPIKeys: () => set((state) => ({ config: { ...state.config, apiKey: "", channels: state.config.channels.map((channel) => ({ ...channel, apiKey: "" })) } })),
            invalidateSessionCatalog: () => set((state) => {
                if (state.config.channels[0]?.apiKey.trim()) return { cookieSessionReady: false };
                return {
                    cookieSessionReady: false,
                    config: stripPersistedMediaCatalog(state.config),
                    mediaModels: { image: [], video: [], text: [] },
                    mediaModelStatus: { image: "idle", video: "idle", text: "idle" },
                    mediaModelErrors: { image: "", video: "", text: "" },
                    mediaModelsRefreshedAt: { image: "", video: "", text: "" },
                };
            }),
            setMediaModelsLoading: (capability) => set((state) => ({
                mediaModelStatus: { ...state.mediaModelStatus, [capability]: "loading" },
                mediaModelErrors: { ...state.mediaModelErrors, [capability]: "" },
            })),
            setMediaModelsError: (capability, error, clear = false) => set((state) => ({
                mediaModels: clear ? { ...state.mediaModels, [capability]: [] } : state.mediaModels,
                mediaModelStatus: { ...state.mediaModelStatus, [capability]: "error" },
                mediaModelErrors: { ...state.mediaModelErrors, [capability]: error },
            })),
            applyMediaModels: (capability, mediaModels, preserveSelection) => set((state) => {
                const normalizedMediaModels = uniqueMediaModels(mediaModels);
                const firstChannel = state.config.channels[0] || createModelChannel({ id: "default", name: i18n.t("config.channels.defaultName") });
                const options = normalizedMediaModels.map((item) => encodeChannelModel(firstChannel.id, item.model));
                const modelKey = capability === "image" ? "imageModel" : capability === "video" ? "videoModel" : "textModel";
                const modelsKey = capability === "image" ? "imageModels" : capability === "video" ? "videoModels" : "textModels";
                const channels = [{
                    ...firstChannel,
                    baseUrl: SAME_ORIGIN_API_BASE_URL,
                    models: normalizeChannelModels([
                        ...firstChannel.models.filter((model) => model.capability !== capability),
                        ...normalizedMediaModels.map((item) => ({ name: item.model, capability })),
                    ]),
                }, ...state.config.channels.slice(1)];
                const selected = preserveSelection || options.includes(state.config[modelKey]) ? state.config[modelKey] : options[0] || "";
                return {
                    config: { ...state.config, channels, models: modelOptionsFromChannels(channels), [modelsKey]: options, [modelKey]: selected },
                    mediaModels: { ...state.mediaModels, [capability]: normalizedMediaModels },
                    mediaModelStatus: { ...state.mediaModelStatus, [capability]: "ready" },
                    mediaModelErrors: { ...state.mediaModelErrors, [capability]: "" },
                    mediaModelsRefreshedAt: { ...state.mediaModelsRefreshedAt, [capability]: new Date().toISOString() },
                };
            }),
        }),
        {
            name: CONFIG_STORE_KEY,
            partialize: (state) => ({ config: { ...stripPersistedMediaCatalog(state.config), imageSvgModel: String(state.config.imageSvgModel || "").trim() || "gpt-6.1-sol" }, webdav: state.webdav }),
            merge: (persisted, current) => {
                const persistedState = (persisted || {}) as Partial<ConfigStore>;
                const persistedConfig = (persistedState.config || {}) as Partial<AiConfig>;
                const persistedWebdav = (persistedState.webdav || {}) as Partial<WebdavSyncConfig>;
                const config = stripPersistedMediaCatalog({ ...defaultConfig, ...persistedConfig });
                if (!Array.isArray(persistedConfig.channels)) config.channels = [];
                const mediaChannel = Boolean(config.channels[0] && isSameOriginMediaChannel(config.channels[0]));
                const channels = normalizeChannels(config);
                const models = modelOptionsFromChannels(channels);
                return {
                    ...current,
                    webdav: { ...defaultWebdavSyncConfig, ...persistedWebdav },
                    config: {
                        ...config,
                        channelMode: "local",
                        apiFormat: normalizeApiFormat(config.apiFormat),
                        channels,
                        models,
                        imageModel: mediaChannel ? config.imageModel || config.model || defaultConfig.imageModel : normalizeModelOptionValue(config.imageModel || config.model, channels),
                        videoModel: mediaChannel ? config.videoModel || defaultConfig.videoModel : normalizeModelOptionValue(config.videoModel, channels),
                        textModel: mediaChannel ? config.textModel || config.model || defaultConfig.textModel : normalizeModelOptionValue(config.textModel || config.model, channels),
                        audioModel: normalizeModelOptionValue(config.audioModel || defaultConfig.audioModel, channels),
                        audioVoice: config.audioVoice || defaultConfig.audioVoice,
                        audioFormat: config.audioFormat || defaultConfig.audioFormat,
                        audioSpeed: config.audioSpeed || defaultConfig.audioSpeed,
                        audioInstructions: config.audioInstructions || "",
                        reasoningEffort: config.reasoningEffort || "auto",
                        videoSeconds: config.videoSeconds || "6",
                        videoChargeMode: config.videoChargeMode === "second" ? "second" : "cnt",
                        vquality: config.vquality || "720",
                        videoGenerateAudio: config.videoGenerateAudio || "true",
                        videoWatermark: config.videoWatermark || "false",
                        videoMode: config.videoMode === "reference" ? "reference" : "frames",
                        canvasImageCount: config.canvasImageCount || "3",
                        imageComplexity: normalizeImageComplexity(config.imageComplexity) || "auto",
                        imageFormat: normalizeImageOutputFormat(config.imageFormat),
                        imageFrameCount: String(normalizeImageFrameCount(config.imageFrameCount)),
                        imageFrameDurationMs: String(normalizeImageFrameDurationMs(config.imageFrameDurationMs)),
                        imageSvgModel: String(config.imageSvgModel || "gpt-6.1-sol").trim() || "gpt-6.1-sol",
                        imageModels: normalizeCapabilityModelList(persistedConfig.imageModels, channels, "image"),
                        videoModels: normalizeCapabilityModelList(persistedConfig.videoModels, channels, "video"),
                        textModels: normalizeCapabilityModelList(persistedConfig.textModels, channels, "text"),
                        audioModels: normalizeCapabilityModelList(persistedConfig.audioModels, channels, "audio"),
                        proxyEnabled: Boolean(config.proxyEnabled),
                        proxyUrl: config.proxyUrl || DEFAULT_LOCAL_PROXY_URL,
                        nodeRegenerateBehavior: config.nodeRegenerateBehavior === "overwrite" ? "overwrite" : "new-node",
                        autoFocusOnSelect: Boolean(config.autoFocusOnSelect),
                    },
                };
            },
        },
    ),
);

export function useEffectiveConfig() {
    const config = useConfigStore((state) => state.config);
    return useMemo(() => ({ ...config, channelMode: "local" as const }), [config]);
}

/**
 * 按调用时刻从 store 读取有效配置，语义与 useEffectiveConfig 一致。
 *
 * 供不能在响应式依赖里持有 config 的场景使用：applyMediaModels 每次刷新模型目录都会替换
 * config 对象，若把派生值当作依赖，一次性流程（项目加载、任务恢复）会被反复重跑。
 */
export function readEffectiveConfig(): AiConfig {
    return { ...useConfigStore.getState().config, channelMode: "local" as const };
}

function normalizeCapabilityModelList(models: string[] | undefined, channels: ModelChannel[], capability: ModelCapability) {
    const available = channels.flatMap((channel) => channelModels(channel).filter((model) => model.capability === capability).map((model) => encodeChannelModel(channel.id, model.name)));
    if (!Array.isArray(models)) return available;
    return Array.from(new Set(models.map((model) => normalizeModelOptionValue(model, channels)).filter(Boolean))).filter((model) => available.includes(model));
}

/** Normalize a mixed list of raw model names or model objects into deduped ChannelModel entries. */
export function normalizeChannelModels(models: Array<string | ChannelModel> | undefined): ChannelModel[] {
    const seen = new Set<string>();
    const result: ChannelModel[] = [];
    for (const item of models || []) {
        const name = (typeof item === "string" ? item : item?.name || "").trim();
        if (!name || seen.has(name)) continue;
        seen.add(name);
        const capability = typeof item === "string" ? guessCapability(name) : item.capability || guessCapability(name);
        const script = typeof item === "string" ? undefined : item.script?.trim() || undefined;
        result.push({ name, capability, script });
    }
    return result;
}

function channelModels(channel: ModelChannel | undefined) {
    return normalizeChannelModels(channel?.models);
}

export function createModelChannel(channel?: Partial<ModelChannel>): ModelChannel {
    const apiFormat = normalizeApiFormat(channel?.apiFormat);
    return {
        id: channel?.id?.trim() || nanoid(),
        name: channel?.name?.trim() || i18n.t("config.channels.newName"),
        baseUrl: channel?.baseUrl?.trim() || defaultBaseUrlForApiFormat(apiFormat),
        apiKey: channel?.apiKey || "",
        apiFormat,
        models: normalizeChannelModels(channel?.models),
    };
}

export function upsertChannelCredentials(
    config: AiConfig,
    input: { baseUrl?: string | null; apiKey?: string | null },
): ChannelCredentialsImportResult & { config: AiConfig } {
    const rawBaseUrl = input.baseUrl?.trim() || "";
    if (!rawBaseUrl) return { status: "missing-base-url", config };
    if (!isHttpBaseUrl(rawBaseUrl)) return { status: "invalid-base-url", config };

    const baseUrl = normalizeImportedBaseUrl(rawBaseUrl);
    const apiKey = input.apiKey?.trim() || "";
    const matchingIndex = config.channels.findIndex((channel) => normalizedBaseUrlKey(channel.baseUrl) === normalizedBaseUrlKey(baseUrl));

    if (matchingIndex >= 0) {
        const existing = config.channels[matchingIndex];
        if (existing.baseUrl === baseUrl && (!apiKey || existing.apiKey === apiKey)) {
            return { status: "updated", channelName: existing.name, config };
        }
        const updated = { ...existing, baseUrl, ...(apiKey ? { apiKey } : {}) };
        const channels = config.channels.map((channel, index) => (index === matchingIndex ? updated : channel));
        return { status: "updated", channelName: existing.name, config: { ...config, channels } };
    }

    const channel = createModelChannel({
        name: importedChannelName(baseUrl),
        baseUrl,
        apiKey,
        apiFormat: "openai",
        models: [],
    });
    return { status: "created", channelName: channel.name, config: { ...config, channels: [...config.channels, channel] } };
}

function isHttpBaseUrl(baseUrl: string) {
    try {
        const url = new URL(baseUrl);
        return (url.protocol === "http:" || url.protocol === "https:") && Boolean(url.hostname);
    } catch {
        return false;
    }
}

function normalizedBaseUrlKey(baseUrl: string) {
    try {
        return stripTrailingApiVersion(normalizeImportedBaseUrl(baseUrl));
    } catch {
        return stripTrailingApiVersion(baseUrl.trim().replace(/\/+$/, ""));
    }
}

function normalizeImportedBaseUrl(baseUrl: string) {
    const url = new URL(baseUrl.trim());
    url.hash = "";
    return url.toString().replace(/\/+$/, "");
}

function stripTrailingApiVersion(baseUrl: string) {
    return baseUrl.replace(/\/v1$/i, "");
}

function importedChannelName(baseUrl: string) {
    const hostname = new URL(baseUrl).hostname;
    return hostname.replace(/^(?:www|api)\./i, "") || i18n.t("config.channels.newName");
}

export function encodeChannelModel(channelId: string, model: string) {
    return `${channelId}${CHANNEL_MODEL_SEPARATOR}${model.trim()}`;
}

export function isChannelModelValue(value: string) {
    return value.includes(CHANNEL_MODEL_SEPARATOR);
}

export function decodeChannelModel(value: string) {
    const index = value.indexOf(CHANNEL_MODEL_SEPARATOR);
    if (index < 0) return null;
    return { channelId: value.slice(0, index), model: value.slice(index + CHANNEL_MODEL_SEPARATOR.length) };
}

export function modelOptionName(value: string) {
    return decodeChannelModel(value)?.model || value;
}

export function modelOptionLabel(config: AiConfig, value: string) {
    const decoded = decodeChannelModel(value);
    if (!decoded) return value;
    const channel = config.channels.find((item) => item.id === decoded.channelId);
    return channel ? `${decoded.model}（${channel.name}）` : decoded.model;
}

export function modelOptionsFromChannels(channels: ModelChannel[]) {
    return uniqueModelOptions(channels.flatMap((channel) => channelModels(channel).map((model) => encodeChannelModel(channel.id, model.name))));
}

export function normalizeModelOptionValue(value: string | undefined, channels: ModelChannel[]) {
    const model = (value || "").trim();
    if (!model) return "";
    const decoded = decodeChannelModel(model);
    if (decoded) {
        const channel = channels.find((item) => item.id === decoded.channelId);
        return channel && channelModels(channel).some((item) => item.name === decoded.model) ? model : "";
    }
    const channel = channels.find((item) => channelModels(item).some((entry) => entry.name === model)) || channels[0];
    return channel && channelModels(channel).some((item) => item.name === model) ? encodeChannelModel(channel.id, model) : model;
}

export function resolveModelChannel(config: AiConfig, value: string) {
    const decoded = decodeChannelModel(value);
    const model = decoded?.model || value;
    const matched = decoded ? config.channels.find((channel) => channel.id === decoded.channelId) : config.channels.find((channel) => channelModels(channel).some((item) => item.name === model));
    return matched || config.channels[0] || createModelChannel({ id: "default", name: i18n.t("config.channels.defaultName"), baseUrl: config.baseUrl, apiKey: config.apiKey, apiFormat: config.apiFormat, models: config.models.map(modelOptionName).map((name) => ({ name, capability: guessCapability(name) })) });
}

export function resolveModelRequestConfig(config: AiConfig, value: string) {
    const channel = resolveModelChannel(config, value);
    return {
        ...config,
        model: modelOptionName(value || config.model),
        baseUrl: channel.baseUrl,
        apiKey: channel.apiKey,
        apiFormat: channel.apiFormat,
    };
}

function uniqueMediaModels(models: MediaModel[]) {
    const seen = new Set<string>();
    return models.flatMap((item) => {
        const model = item.model.trim();
        if (!model || seen.has(model)) return [];
        seen.add(model);
        const displayName = item.displayName.trim() || model;
        return [{ ...item, model, displayName }];
    });
}

function normalizeChannels(config: AiConfig) {
    const persistedChannels = Array.isArray(config.channels) ? config.channels : [];
    const channels = persistedChannels.map((channel, index) =>
        createModelChannel({
            ...channel,
            id: channel.id || (index === 0 ? "default" : `channel-${index + 1}`),
            name: channel.name || (index === 0 ? i18n.t("config.channels.defaultName") : i18n.t("config.channels.indexedName", { index: index + 1 })),
            models: normalizeChannelModels(channel.models),
        }),
    );
    if (!channels.length) {
        channels.push(
            createModelChannel({
                id: "default",
                name: i18n.t("config.channels.defaultName"),
                baseUrl: config.baseUrl || defaultConfig.baseUrl,
                apiKey: config.apiKey || "",
                apiFormat: config.apiFormat || defaultConfig.apiFormat,
                models: normalizeChannelModels([config.model, config.imageModel, config.videoModel, config.textModel, config.audioModel].map(modelOptionName)),
            }),
        );
    }
    return channels;
}

export function defaultBaseUrlForApiFormat(apiFormat: ApiCallFormat) {
    if (apiFormat === "gemini") return GEMINI_BASE_URL;
    if (apiFormat === "ark") return ARK_BASE_URL;
    return OPENAI_BASE_URL;
}

function normalizeApiFormat(apiFormat: unknown): ApiCallFormat {
    return apiFormat === "gemini" || apiFormat === "ark" ? apiFormat : "openai";
}

function uniqueModelOptions(models: string[]) {
    return Array.from(new Set((models || []).map((model) => model.trim()).filter(Boolean)));
}

export function buildApiUrl(baseUrl: string, path: string) {
    let normalizedBaseUrl = baseUrl.trim().replace(/\/+$/, "");
    normalizedBaseUrl = normalizeArkPlanBaseUrl(normalizedBaseUrl);
    const lowerBaseUrl = normalizedBaseUrl.toLowerCase();
    const apiBaseUrl = lowerBaseUrl.endsWith("/v1") || lowerBaseUrl.endsWith("/api/v3") || lowerBaseUrl.endsWith("/api/plan/v3") ? normalizedBaseUrl : `${normalizedBaseUrl}/v1`;
    return withLocalProxy(`${apiBaseUrl}${path}`);
}

function normalizeArkPlanBaseUrl(baseUrl: string) {
    try {
        const url = new URL(baseUrl);
        const path = url.pathname.replace(/\/+$/, "");
        const lowerPath = path.toLowerCase();
        const arkPlanIndex = lowerPath.indexOf("/api/plan/v3");
        if (arkPlanIndex < 0) return baseUrl;
        const end = arkPlanIndex + "/api/plan/v3".length;
        if (lowerPath.length !== end && lowerPath[end] !== "/") return baseUrl;
        url.pathname = path.slice(0, end);
        url.search = "";
        url.hash = "";
        return url.toString().replace(/\/+$/, "");
    } catch {
        return baseUrl;
    }
}

export function normalizeLocalProxyUrl(value: string) {
    const trimmed = value.trim().replace(/\/+$/, "");
    if (!trimmed) return "";
    return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

/** Prefix an outgoing request with the local forwarding proxy so the browser is not blocked by CORS. */
export function withLocalProxy(url: string) {
    const { proxyEnabled, proxyUrl } = useConfigStore.getState().config;
    if (!proxyEnabled || !/^https?:\/\//i.test(url)) return url;
    const base = normalizeLocalProxyUrl(proxyUrl);
    if (!base || url.startsWith(`${base}/`)) return url;
    return `${base}/${url}`;
}
