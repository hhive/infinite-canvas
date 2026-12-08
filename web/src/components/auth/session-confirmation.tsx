import { useState, type ReactNode } from "react";
import { Button, Spin } from "antd";
import { useTranslation } from "react-i18next";

import { refreshSession, useSessionStore } from "@/stores/use-session-store";

type ConfirmationState = "idle" | "checking" | "retry";

export function useSessionConfirmation(onConfirmed: () => void) {
    const [state, setState] = useState<ConfirmationState>("idle");

    const confirm = async () => {
        setState("checking");
        await refreshSession();
        const session = useSessionStore.getState();
        if (session.loadFailed || session.authSource !== "password") {
            setState("retry");
            return;
        }
        onConfirmed();
    };

    return { state, confirm, reset: () => setState("idle") };
}

export function SessionConfirmation({ state, onRetry, backAction }: { state: ConfirmationState; onRetry: () => void; backAction: ReactNode }) {
    const { t } = useTranslation();
    return (
        <div className="space-y-4 text-center" role="status" aria-busy={state === "checking"}>
            {state === "checking" ? <Spin /> : null}
            <p>{t(state === "checking" ? "account.sessionChecking" : "account.sessionCheckFailed")}</p>
            {state === "retry" ? (
                <div className="flex flex-wrap justify-center gap-3">
                    <Button type="primary" onClick={onRetry}>{t("account.retry")}</Button>
                    {backAction}
                </div>
            ) : null}
        </div>
    );
}
