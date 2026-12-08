import type { ReactNode } from "react";
import { useEffect, useRef } from "react";
import { App } from "antd";
import { useLocation } from "react-router-dom";
import { useTranslation } from "react-i18next";

import { createModelChannel, modelOptionsFromChannels, normalizeChannelModels, resolveMissingKeyPrompt, useConfigStore, type AiConfig } from "@/stores/use-config-store";
import { fetchChannelModels, probeImageSession } from "@/services/api/image";
import { fetchMediaModels, type MediaCapability } from "@/services/api/media-models";
import { apiErrorStatus } from "@/services/api/request";
import { readImageLaunchParams, resolveImageLaunchAuthentication } from "@/lib/image-launch-params";
import { currentMediaModelRequestEpoch, ensureMediaAPIKeysLoaded, useMediaAPIKeyStore } from "@/stores/use-media-api-key-store";
import { ensureSessionLoaded, useSessionStore } from "@/stores/use-session-store";
import { usePromptSourceScheduler } from "@/hooks/use-prompt-source-scheduler";

export function ClientRootInit({ children }: { children: ReactNode }) {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const { pathname } = useLocation();
    const enabled = shouldInitializeClientRoot(pathname);
    const promptOnEntry = shouldPromptOnEntry(pathname);
    const sessionRevision = useSessionStore((state) => state.revision);
    const handledConfigParams = useRef(false);
    const importedAtRevision = useRef<number | null>(null);

    usePromptSourceScheduler();

    useEffect(() => {
        if (!enabled) return;
        const store = useConfigStore.getState();
        if (!handledConfigParams.current) {
            handledConfigParams.current = true;
            const { apiKey, sub2apiLaunch, cleanUrl } = readImageLaunchParams(window.location);
            const params = new URLSearchParams(window.location.search);
            const baseUrl = params.get("baseUrl") || params.get("baseurl");
            const authentication = resolveImageLaunchAuthentication({ apiKey, sub2apiLaunch }, store.config.channels[0]?.apiKey || "");
            window.history.replaceState(window.history.state, "", cleanUrl);
            if (baseUrl && !sub2apiLaunch) {
                importedAtRevision.current = sessionRevision;
                const result = store.importChannelCredentials({ baseUrl, apiKey });
                store.openConfigDialog(false, "channels");
                if (result.status === "created") message.success(t("config.importedChannelCreated", { name: result.channelName }));
                else if (result.status === "updated") message.success(t("config.importedChannelUpdated", { name: result.channelName }));
                else if (result.status === "missing-base-url") message.error(t("config.importedChannelBaseUrlRequired"));
                else message.error(t("config.importedChannelBaseUrlInvalid"));
            } else if (authentication.clearPersistedAPIKeys) {
                store.clearAPIKeys();
            } else if (apiKey) {
                const [first, ...rest] = store.config.channels;
                store.updateConfig("channels", [
                    first ? { ...first, apiKey } : createModelChannel({ id: "default", name: t("config.channels.defaultName"), apiKey }),
                    ...rest,
                ]);
                store.updateConfig("apiKey", apiKey);
                message.success(t("config.importedDirectConfig"));
            }
        }
        if (importedAtRevision.current === sessionRevision) return;

        const channel = useConfigStore.getState().config.channels[0];
        const authenticationKey = channel?.apiKey || "";
        const controller = new AbortController();
        const current = () => !controller.signal.aborted && useSessionStore.getState().revision === sessionRevision;
        store.setCookieSessionReady(false);
        store.setCookieSessionCheck("checking");

        void (async () => {
            await ensureSessionLoaded();
            if (!current()) return;
            const session = useSessionStore.getState();
            const requestEpoch = currentMediaModelRequestEpoch();
            const currentModels = () => !controller.signal.aborted && shouldApplyChannelModels(sessionRevision, useSessionStore.getState().revision, requestEpoch, currentMediaModelRequestEpoch());
            // 生成页切换 Key 时，由切换事务刷新模型并处理失败回退。
            const switchOwnsModels = useMediaAPIKeyStore.getState().status === "switching";
            const probe = probeImageSession(authenticationKey, controller.signal);
            const refreshModels = switchOwnsModels ? [] : (["image", "video"] as MediaCapability[]).map(async (capability) => {
                store.setMediaModelsLoading(capability);
                try {
                    const models = await fetchMediaModels(capability, authenticationKey, controller.signal);
                    if (currentModels()) store.applyMediaModels(capability, models);
                } catch (error) {
                    if (!currentModels()) return;
                    const status = apiErrorStatus(error);
                    const authRejected = status === 401 || status === 403;
                    store.setMediaModelsError(capability, authRejected ? "" : error instanceof Error ? error.message : t("account.loadFailed"), authRejected);
                }
            });

            const ready = await probe;
            if (!current()) return;
            if (session.loadFailed && !authenticationKey) throw new Error(t("account.sessionCheckFailed"));
            store.setCookieSessionReady(cookieSessionReadiness(ready, authenticationKey));
            if (ready && !authenticationKey) await Promise.all(refreshModels);
            if (!current()) return;
            store.setCookieSessionCheck("idle");

            if (!ready && promptOnEntry) {
                const kind = configPromptForProbeFailure(authenticationKey, session.authSource !== null, session.hasApiKey);
                if (kind === "config") store.openConfigDialog(false);
                else store.openCredentialPrompt(kind);
                return;
            }
            const prompt = useConfigStore.getState().credentialPrompt;
            if (prompt === "checking" || (ready && (prompt === "login" || prompt === "retry"))) store.closeCredentialPrompt();
            if (ready && !authenticationKey && session.hasSession) {
                await ensureMediaAPIKeysLoaded(true);
                if (current() && promptOnEntry && !session.hasApiKey) {
                    const keyStatus = useMediaAPIKeyStore.getState().status;
                    if (keyStatus === "empty") store.openCredentialPrompt("createKey");
                    if (keyStatus === "unavailable") {
                        store.setCookieSessionCheck("error");
                        store.openCredentialPrompt("retry");
                    }
                }
            }
            if (ready && channel && shouldRefreshChannelModels(authenticationKey)) {
                const models = await fetchChannelModels(channel);
                if (currentModels()) useConfigStore.setState((state) => ({ config: mergeFetchedChannelModels(state.config, models) }));
            }
        })().catch((error) => {
            if (!current()) return;
            store.setCookieSessionCheck("error");
            if (promptOnEntry && !authenticationKey) store.openCredentialPrompt("retry");
            else message.error(error instanceof Error ? error.message : t("account.sessionCheckFailed"));
        });

        return () => controller.abort();
    }, [enabled, promptOnEntry, sessionRevision, message, t]);

    return <>{children}</>;
}

/**
 * 需要执行客户端根初始化的页面：生成页 + 配置页。
 *
 * 用允许名单而不是拒绝名单。此前是「排除 /pricing 与 /account」的拒绝名单，后果是
 * 每新增一个路由都会默认继承初始化（以及其中的自动弹框），`/account` 只能靠事后补例外。
 * 允许名单下新增路由默认不初始化，需要时显式加入。
 *
 * 精确匹配之外还要覆盖子路由：`/canvas/:id`（画布项目页，`router.tsx`）是产品内可达路由
 * （画布列表与项目卡片都会导航过去），硬刷新或直链进入时同样要初始化——否则会话探测、
 * 媒体模型目录与 launch 参数消费会整条丢失。
 *
 * `/config` 必须在名单内：配置面板的模型选项来自 `applyMediaModels` 写入的媒体模型目录，
 * 而该目录只在根初始化里拉取（`fetchMediaModels` 循环在探测链之外，不受自动弹框门限影响）。
 * `/prompts` 不需要：提示词来源由 `usePromptSourceScheduler()` 独立驱动，与模型目录无关。
 * 定价页是纯展示（见 f9a32c3）；用户中心页只做账号操作（API Key、用量、余额、兑换）。
 */
const CLIENT_ROOT_INIT_ROUTES = new Set(["/", "/image", "/video", "/canvas", "/config"]);
// 需初始化页面的子路由前缀。注意段边界：`/canvas/` 不会匹配 `/canvases`。
const CLIENT_ROOT_INIT_PREFIXES = ["/canvas/"];

export function shouldInitializeClientRoot(pathname: string): boolean {
    if (CLIENT_ROOT_INIT_ROUTES.has(pathname)) return true;
    return CLIENT_ROOT_INIT_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

/**
 * 入口自动提示（登录提示 / 渠道配置框）只发生在生成页。
 *
 * `/config` 虽然需要初始化（拉媒体模型目录），但它**本身就是配置页**：用户来这儿就是为了
 * 手填 Key 或配渠道，再弹一个「请先登录」既自相矛盾，也违背「不做全局登录墙、手填 Key 可生成」。
 * 因此提示与初始化用两份名单。
 */
const ENTRY_PROMPT_ROUTES = new Set(["/", "/image", "/video", "/canvas"]);

export function shouldPromptOnEntry(pathname: string): boolean {
    if (ENTRY_PROMPT_ROUTES.has(pathname)) return true;
    return CLIENT_ROOT_INIT_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

/**
 * 探测失败时给哪一种提示。
 *
 * `/api/me` 拒绝凭据时，按手填 Key、媒体会话及绑定 Key 的状态选择操作。
 */
export function configPromptForProbeFailure(authenticationKey: string, hasSession: boolean, hasApiKey: boolean) {
    return resolveMissingKeyPrompt(authenticationKey.trim() !== "", hasSession, hasApiKey);
}

/**
 * 「会话模式」：探测通过且用户没有手填 Key —— 生成将使用会话绑定的 Key。
 *
 * 注意这只说明会话 cookie 有效，**不代表会话已绑定可用的 API Key**（`withAPIUser` 在无 Bearer
 * 时回落到会话、不要求已绑定 Key）。「有没有可用 Key」由 `isAiConfigReady` 在调用时现取
 * `hasApiKey` 判定：工作台的 `activate()` 会在进入后自动绑定 Key，页面加载时的快照会过期。
 */
export function cookieSessionReadiness(probeSucceeded: boolean, authenticationKey: string) {
    return probeSucceeded && !authenticationKey.trim();
}

/**
 * 媒体会话没有显式 Bearer Key 时，模型目录由 fetchMediaModels 提供。
 * 旧的直连渠道探测若继续返回，会把第一渠道的 image 模型覆盖成旧目录。
 */
export function shouldRefreshChannelModels(authenticationKey: string) {
    return authenticationKey.trim().length > 0;
}

export function shouldApplyChannelModels(requestId: number, currentRequestId: number, requestEpoch: number, currentRequestEpoch: number) {
    return requestId === currentRequestId && requestEpoch === currentRequestEpoch;
}

export function mergeFetchedChannelModels(config: AiConfig, fetchedImageModels: string[]): AiConfig {
    const firstChannel = config.channels[0] || createModelChannel({ id: "default" });
    const retainedModels = normalizeChannelModels(firstChannel.models).filter((model) => model.capability !== "image");
    const models = normalizeChannelModels([
        ...retainedModels,
        ...fetchedImageModels.map((name) => ({ name, capability: "image" as const })),
    ]);
    const channels = [{ ...firstChannel, models }, ...config.channels.slice(1)];
    return { ...config, channels, models: modelOptionsFromChannels(channels) };
}
