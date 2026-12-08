import { Button, Modal } from "antd";
import { useTranslation } from "react-i18next";
import { useLocation, useNavigate } from "react-router-dom";

import { useConfigStore } from "@/stores/use-config-store";
import { refreshSession } from "@/stores/use-session-store";

export function CredentialPromptModal() {
    const { t } = useTranslation();
    const navigate = useNavigate();
    const { pathname, search } = useLocation();
    const kind = useConfigStore((state) => state.credentialPrompt);
    const closeCredentialPrompt = useConfigStore((state) => state.closeCredentialPrompt);
    const openCredentialPrompt = useConfigStore((state) => state.openCredentialPrompt);
    // 登录 / 去建 Key 之后回到当前页，避免用户被丢到别的页面。
    const redirectTo = encodeURIComponent(`${pathname}${search}`);

    const title = kind === "checking" ? "sessionChecking" : kind === "retry" ? "sessionCheckFailed" : kind === "login" ? "loginRequired" : "keyRequired";
    const close = () => closeCredentialPrompt();
    const go = (to: string) => {
        closeCredentialPrompt();
        navigate(to);
    };

    return (
        <Modal open={kind !== null} onCancel={close} footer={null} width={420} title={t(`account.${title}`)} destroyOnHidden>
            {kind === "login" || kind === "createKey" ? <p className="text-sm text-stone-500 dark:text-stone-400">{t(`account.${title}Hint`)}</p> : null}
            <div className="mt-5 flex flex-wrap items-center justify-end gap-2">
                <Button onClick={close}>{t("account.cancel")}</Button>
                {kind === "login" ? (
                    <>
                        <Button onClick={() => go(`/register?redirect=${redirectTo}`)}>{t("account.goRegister")}</Button>
                        <Button type="primary" onClick={() => go(`/login?redirect=${redirectTo}`)}>
                            {t("account.goLogin")}
                        </Button>
                    </>
                ) : kind === "createKey" ? (
                    <Button type="primary" onClick={() => go("/account/keys")}>
                        {t("account.manageKeys")}
                    </Button>
                ) : kind === "retry" ? (
                    <Button type="primary" onClick={() => { openCredentialPrompt("checking"); void refreshSession(); }}>
                        {t("account.retry")}
                    </Button>
                ) : null}
            </div>
        </Modal>
    );
}
