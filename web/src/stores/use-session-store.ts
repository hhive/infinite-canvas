import { create } from "zustand";

import { apiErrorStatus } from "@/services/api/request";
import { fetchSessionState, type SessionAuthSource, type SessionUser } from "@/services/api/session";

type SessionStore = {
    authSource: SessionAuthSource | null;
    /** 会话是否已绑定可用 API Key；有账号但没有 Key 的用户需要在入口被引导去创建。 */
    hasApiKey: boolean;
    user: SessionUser | null;
    hasSession: boolean;
    loaded: boolean;
    revision: number;
    /**
     * 读取会话失败（网络/5xx）。此时 `loaded` 仍为 true（界面要退出 loading），
     * 但 `hasApiKey` 是「未知」而非「已知为假」——就绪判定必须据此 fail-open，
     * 否则一次抖动会把本可生成的会话永久拦到刷新为止。
     */
    loadFailed: boolean;
    reload: () => Promise<void>;
    clear: () => void;
};

let loadPromise: Promise<void> | null = null;

/**
 * media 会话状态。无会话（C 模式：未登录 + 手填 API Key）是正常状态而非错误：
 * 401 只把 hasSession 置为 false，不重试、不跳转，页面自行降级为登录引导。
 */
const initialState = {
    authSource: null as SessionAuthSource | null,
    hasApiKey: false,
    user: null as SessionUser | null,
    hasSession: false,
    loaded: false,
    loadFailed: false,
};

export const useSessionStore = create<SessionStore>()((set) => ({
    ...initialState,
    revision: 0,
    reload: async () => {
        loadPromise = null;
        const pending = ensureSessionLoaded();
        set((state) => ({ revision: state.revision + 1 }));
        await pending;
    },
    clear: () => {
        loadPromise = Promise.resolve();
        set((state) => ({ ...initialState, loaded: true, revision: state.revision + 1 }));
    },
}));

/** 同一轮会话检查复用请求，并忽略已被刷新或登出取代的结果。 */
export function ensureSessionLoaded(): Promise<void> {
    if (!loadPromise) {
        const pending = fetchSessionState()
            .then((session) => {
                if (loadPromise !== pending) return;
                useSessionStore.setState({ authSource: session.authSource, hasApiKey: session.hasApiKey, user: session.user, hasSession: session.authSource !== null || session.user !== null, loaded: true, loadFailed: false });
            })
            .catch((error) => {
                if (loadPromise !== pending) return;
                if (apiErrorStatus(error) === 401) useSessionStore.setState({ ...initialState, loaded: true });
                else useSessionStore.setState({ loaded: true, loadFailed: true });
            });
        loadPromise = pending;
    }
    return loadPromise;
}

/** 会话身份变化（登录 / 登出）后必须重新读取，否则导航过滤仍按旧身份渲染。 */
export async function refreshSession(): Promise<void> {
    await useSessionStore.getState().reload();
}

export function resetSessionStoreForTest() {
    loadPromise = null;
    useSessionStore.setState({ ...initialState, revision: 0 });
}
