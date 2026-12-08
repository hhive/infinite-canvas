import { ArrowLeft, ArrowRight, BookOpen, CheckSquare, ClipboardPaste, Download, FolderPlus, History, ImagePlus, LoaderCircle, PenLine, Plus, SlidersHorizontal, Sparkles, Square, Trash2, Upload } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { App, Button, Checkbox, Drawer, Empty, Image, Input, Modal, Tag, Tooltip, Typography } from "antd";
import localforage from "localforage";
import { saveAs } from "file-saver";

import { ImageSettingsPanel } from "@/components/image-settings-panel";
import { ModelPicker } from "@/components/model-picker";
import { MediaAPIKeyPicker } from "@/components/media-api-key-picker";
import { PromptSelectDialog } from "@/components/prompts/prompt-select-dialog";
import { AssetPickerModal, type InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import { canvasThemes } from "@/lib/canvas-theme";
import { imageReferenceLabel } from "@/lib/image-reference-prompt";
import { modelOptionLabel, useConfigStore, useEffectiveConfig, type AiConfig } from "@/stores/use-config-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { nanoid } from "nanoid";
import { formatBytes, formatDuration, getDataUrlByteSize, readImageMeta } from "@/lib/image-utils";
import { cancelImageTask, prepareImageEditReferences, requestEdit, requestGeneration, resumeImageTask, type ImageTask, type ImageTaskStatus } from "@/services/api/image";
import { mediaModelDisplayName } from "@/services/api/media-models";
import { canResumeImageTask, imageTaskAuthIdentity, readImageWorkbenchTasks, removeImageWorkbenchTask, resolveImageTaskCancel, resumeImageWorkbenchRecord, saveImageWorkbenchTask, type ImageWorkbenchTaskRecord } from "@/services/image-task-storage";
import { deleteStoredImages, ensureImagePreview, getImagePreviewRevision, IMAGE_UPLOAD_ACCEPT, INVALID_IMAGE_FORMAT_MESSAGE, isInvalidImageFormatError, previewUrlFor, resolveImageUrl, subscribeImagePreviews, uploadGeneratedImage, uploadImage, type UploadedImage } from "@/services/image-storage";
import { useAssetStore } from "@/stores/use-asset-store";
import { useWorkbenchAgentStore } from "@/stores/use-workbench-agent-store";
import type { ReferenceImage } from "@/types/image";

type GeneratedImage = {
    id: string;
    dataUrl: string;
    storageKey?: string;
    durationMs: number;
    width: number;
    height: number;
    bytes: number;
    mimeType?: string;
};

type GenerationResult = {
    id: string;
    status: "pending" | "success" | "failed";
    image?: GeneratedImage;
    error?: string;
    taskId?: string;
    taskStatus?: ImageTaskStatus;
};

type GenerationLog = {
    id: string;
    createdAt: number;
    title: string;
    prompt: string;
    time: string;
    model: string;
    config: GenerationLogConfig;
    references: ReferenceImage[];
    durationMs: number;
    successCount: number;
    failCount: number;
    imageCount: number;
    size: string;
    quality: string;
    status: "成功" | "失败";
    images: GeneratedImage[];
};

type GenerationLogConfig = Pick<AiConfig, "model" | "imageModel" | "quality" | "size" | "count">;

type UpdateAiConfig = <K extends keyof AiConfig>(key: K, value: AiConfig[K]) => void;

const LOG_STORE_KEY = "infinite-canvas:image_generation_logs";
const RESULT_ACTION_BUTTON_CLASS = "min-w-0 px-1.5 [&_.ant-btn-icon]:shrink-0 [&>span:last-child]:min-w-0 [&>span:last-child]:truncate";
const logStore = localforage.createInstance({ name: "infinite-canvas", storeName: "image_generation_logs" });
let loginDraft: { prompt: string; references: ReferenceImage[] } | null = null;

export default function ImagePage() {
    const { message } = App.useApp();
    useSyncExternalStore(subscribeImagePreviews, getImagePreviewRevision);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const config = useConfigStore((state) => state.config);
    const effectiveConfig = useEffectiveConfig();
    const updateConfig = useConfigStore((state) => state.updateConfig);
    const isAiConfigReady = useConfigStore((state) => state.isAiConfigReady);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const imageModels = useConfigStore((state) => state.mediaModels?.image ?? []);
    const addAsset = useAssetStore((state) => state.addAsset);
    const [prompt, setPrompt] = useState(() => loginDraft?.prompt ?? "");
    const [references, setReferences] = useState<ReferenceImage[]>(() => loginDraft?.references ?? []);
    const draft = useRef({ prompt, references });
    const [results, setResults] = useState<GenerationResult[]>([]);
    const [logs, setLogs] = useState<GenerationLog[]>([]);
    const [running, setRunning] = useState(false);
    const [logsOpen, setLogsOpen] = useState(false);
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [promptDialogOpen, setPromptDialogOpen] = useState(false);
    const [assetPickerOpen, setAssetPickerOpen] = useState(false);
    const [startedAt, setStartedAt] = useState(0);
    const [elapsedMs, setElapsedMs] = useState(0);
    const [selectedLogIds, setSelectedLogIds] = useState<string[]>([]);
    const [previewLog, setPreviewLog] = useState<GenerationLog | null>(null);
    const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
    const [autoRunToken, setAutoRunToken] = useState(0);
    const imageCommand = useWorkbenchAgentStore((state) => state.imageCommand);
    const clearImageCommand = useWorkbenchAgentStore((state) => state.clearImageCommand);
    const processedCommandRef = useRef(0);
    const slotControllersRef = useRef(new Map<string, AbortController>());
    const generationLockRef = useRef(false);

    const model = effectiveConfig.imageModel;
    const canGenerate = Boolean(prompt.trim());
    const generationCount = Math.max(1, Math.min(10, Number(config.count) || 1));

    useEffect(() => {
        if (!running || !startedAt) return;
        const timer = window.setInterval(() => setElapsedMs(performance.now() - startedAt), 1000);
        return () => window.clearInterval(timer);
    }, [running, startedAt]);

    useEffect(() => { draft.current = { prompt, references }; }, [prompt, references]);

    useEffect(() => {
        loginDraft = null;
        void refreshLogs();
        void restoreRunningTasks();
        return () => {
            const { pathname, search } = window.location;
            if ((pathname === "/login" || pathname === "/register") && new URLSearchParams(search).get("redirect")?.split("?")[0] === "/image") {
                loginDraft = draft.current;
            }
            slotControllersRef.current.forEach((controller) => controller.abort());
            slotControllersRef.current.clear();
        };
    }, []);

    const restoreRunningTasks = async () => {
        const records = await readImageWorkbenchTasks();
        if (!records.length) return;
        const authIdentity = await imageTaskAuthIdentity(effectiveConfig.apiKey);
        const active = records.filter((record) => record.status === "queued" || record.status === "running" || record.status === "completed");
        setRunning(true);
        setResults(records.map((record) => ({ id: record.slotId, status: record.status === "queued" || record.status === "running" || record.status === "completed" ? "pending" : "failed", taskId: record.taskId, taskStatus: record.status, error: record.status === "failed" ? "图片任务失败" : record.status === "canceled" ? "图片任务已取消" : record.status === "expired" ? "图片任务已过期" : undefined })));
        await Promise.allSettled(active.map((record) => {
            const index = records.findIndex((item) => item.slotId === record.slotId);
            if (!canResumeImageTask(record, authIdentity)) {
                setResults((value) => updateResultAt(value, index, { status: "failed", error: "任务使用其他 API Key 创建，请切换回原 Key 后恢复" }));
                return Promise.resolve();
            }
            return resumeWorkbenchSlot(record, index);
        }));
        setRunning(false);
    };

    const resumeWorkbenchSlot = async (record: ImageWorkbenchTaskRecord, index: number) => {
        const controller = new AbortController();
        slotControllersRef.current.set(record.slotId, controller);
        try {
            const savedImage = await resumeImageWorkbenchRecord(record, {
                resumeTask: (taskId, onTask) => resumeImageTask(taskId, effectiveConfig.apiKey, { signal: controller.signal, onTask }),
                saveAsset: async (image) => {
                    const stored = await uploadGeneratedImage(image.dataUrl);
                    return { id: image.id, url: stored.url, storageKey: stored.storageKey || "", width: stored.width, height: stored.height, bytes: stored.bytes, mimeType: stored.mimeType };
                },
                saveRecord: saveImageWorkbenchTask,
                saveLog: async (currentRecord, image) => saveLog({ ...buildLog({
                    prompt: currentRecord.request.prompt,
                    model: currentRecord.request.model,
                    config: { ...effectiveConfig, model: currentRecord.request.model, imageModel: currentRecord.request.model, size: currentRecord.request.size, quality: currentRecord.request.quality, count: "1" },
                    references: [], durationMs: 0, successCount: 1, failCount: 0, status: "成功",
                    images: [{ id: image.id, dataUrl: image.url, storageKey: image.storageKey, durationMs: 0, width: image.width, height: image.height, bytes: image.bytes, mimeType: image.mimeType }],
                }), id: currentRecord.logId }),
                removeRecord: removeImageWorkbenchTask,
            });
            const nextImage = { id: savedImage.id, dataUrl: savedImage.url, storageKey: savedImage.storageKey, durationMs: 0, width: savedImage.width, height: savedImage.height, bytes: savedImage.bytes, mimeType: savedImage.mimeType };
            setResults((value) => updateResultAt(value, index, { status: "success", taskStatus: "completed", image: nextImage }));
        } catch (error) {
            if (controller.signal.aborted) return;
            setResults((value) => updateResultAt(value, index, { status: "failed", error: error instanceof Error ? error.message : "恢复任务失败" }));
        } finally {
            slotControllersRef.current.delete(record.slotId);
        }
    };

    const addReferenceBatch = async (entries: Array<{ blob: Blob; invalidName: string; uploadedName: (image: UploadedImage) => string }>, includeNamesWhenAllInvalid = false) => {
        const settled = await Promise.allSettled(entries.map(async (entry) => ({ entry, image: await uploadImage(entry.blob) })));
        const nextReferences: ReferenceImage[] = [];
        const invalidNames: string[] = [];
        const otherErrors: Error[] = [];
        settled.forEach((result, index) => {
            if (result.status === "fulfilled") {
                const { entry, image } = result.value;
                nextReferences.push({ id: nanoid(), name: entry.uploadedName(image), type: image.mimeType, dataUrl: image.url, storageKey: image.storageKey });
                return;
            }
            if (isInvalidImageFormatError(result.reason)) invalidNames.push(entries[index].invalidName);
            else otherErrors.push(result.reason instanceof Error ? result.reason : new Error("读取图片失败"));
        });
        if (nextReferences.length) setReferences((value) => [...value, ...nextReferences]);
        if (invalidNames.length && nextReferences.length) message.warning(mixedBatchMessage(nextReferences.length, invalidNames));
        else if (invalidNames.length) message.error(includeNamesWhenAllInvalid ? `${INVALID_IMAGE_FORMAT_MESSAGE}：${summarizeInvalidNames(invalidNames)}` : INVALID_IMAGE_FORMAT_MESSAGE);
        if (otherErrors.length) message.error(otherErrors[0].message || "读取图片失败");
        return { added: nextReferences.length, skipped: invalidNames.length + otherErrors.length };
    };

    const addReferences = async (files?: FileList | null) => {
        const entries = Array.from(files || []).map((file) => ({ blob: file, invalidName: file.name, uploadedName: () => file.name }));
        if (entries.length) await addReferenceBatch(entries);
    };

    const addReferencesFromClipboard = async () => {
        try {
            const items = await navigator.clipboard.read();
            const blobs = await Promise.all(items.flatMap((item) => item.types.filter((type) => type.startsWith("image/")).map((type) => item.getType(type))));
            if (!blobs.length) {
                message.error("剪切板里没有可读取的图片");
                return;
            }
            const result = await addReferenceBatch(
                blobs.map((blob, index) => ({
                    blob,
                    invalidName: `剪贴板图片 ${index + 1}`,
                    uploadedName: (image: UploadedImage) => `剪贴板图片 ${index + 1}${imageExtension(image.mimeType)}`,
                })),
                true,
            );
            if (result.added && !result.skipped) message.success(`已读取 ${result.added} 张参考图`);
        } catch {
            message.error("剪切板里没有可读取的图片");
        }
    };

    const generate = async () => {
        if (generationLockRef.current) return;
        const text = prompt.trim();
        if (!text) {
            message.error("请输入生图提示词");
            return;
        }
        if (!isAiConfigReady(effectiveConfig, model)) {
            // 登录提示自身已说明该做什么；只有真的打开渠道配置框时才补这句，避免两句指令互相矛盾。
            if (openConfigDialog(true) === "config") message.warning("请先完成配置");
            return;
        }

        const snapshot = buildRequestSnapshot();
        if (!snapshot) return;
        generationLockRef.current = true;
        setRunning(true);
        try {
            const requestReferences = await prepareRequestReferences(snapshot.references);
            if (!requestReferences) return;
            const requestSnapshot = { ...snapshot, references: requestReferences };
            setElapsedMs(0);
            setPreviewLog(null);
            const slots = Array.from({ length: generationCount }, () => ({ id: nanoid(), status: "pending" as const }));
            setResults(slots);
            const batchStartedAt = performance.now();
            setStartedAt(batchStartedAt);
            const result = await Promise.allSettled(slots.map((slot, index) => runGenerationSlot(index, slot.id, requestSnapshot)));
            const successfulSlots = result.flatMap((item) => item.status === "fulfilled" ? [item.value] : []);
            const successCount = successfulSlots.length;
            const failCount = generationCount - successCount;
            const failed = result.find((item): item is PromiseRejectedResult => item.status === "rejected");
            successCount ? message.success("图片已生成") : message.error(failed?.reason instanceof Error ? failed.reason.message : "生成失败");
            void Promise.allSettled(successfulSlots.map((slot) => slot.persisted)).then(async (persistedResults) => {
                const persistedImages = persistedResults.flatMap((item) => item.status === "fulfilled" ? [item.value] : []);
                if (persistedImages.length) await saveLog(buildLog({
                    prompt: text,
                    model,
                    config: { ...snapshot.config, count: String(generationCount) },
                    references: snapshot.references,
                    durationMs: performance.now() - batchStartedAt,
                    successCount,
                    failCount,
                    status: successCount ? "成功" : "失败",
                    images: persistedImages,
                }));
                await Promise.all(successfulSlots.map(async (slot, index) => {
                    if (persistedResults[index]?.status !== "fulfilled") return;
                    const record = (await readImageWorkbenchTasks()).find((item) => item.slotId === slot.slotId);
                    if (!record || record.status !== "completed") return;
                    await saveImageWorkbenchTask({ ...record, landingStage: "log_saved" });
                    await removeImageWorkbenchTask(slot.slotId);
                }));
            }).catch((error) => console.warn("[canvas:image] generation log persistence failed", { error: error instanceof Error ? error.message : String(error) }));
        } finally {
            generationLockRef.current = false;
            setRunning(false);
        }
    };

    // 响应 Agent 面板下发的生图命令：填入提示词，并按需自动触发生成。
    useEffect(() => {
        if (!imageCommand || imageCommand.nonce === processedCommandRef.current) return;
        processedCommandRef.current = imageCommand.nonce;
        clearImageCommand();
        if (typeof imageCommand.prompt === "string") setPrompt(imageCommand.prompt);
        if (imageCommand.run && !running) setAutoRunToken((value) => value + 1);
    }, [imageCommand, clearImageCommand, running]);

    useEffect(() => {
        if (!autoRunToken) return;
        void generate();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [autoRunToken]);

    const downloadImage = (image: GeneratedImage, index: number) => {
        saveAs(image.dataUrl, `image-${index + 1}${imageExtension(image.mimeType || image.dataUrl)}`);
    };

    const addResultToReferences = async (image: GeneratedImage, index: number) => {
        try {
            const stored = await uploadImage(image.dataUrl);
            setReferences((value) => [...value, { id: nanoid(), name: `result-${index + 1}${imageExtension(stored.mimeType)}`, type: stored.mimeType, dataUrl: stored.url, storageKey: stored.storageKey }]);
            message.success("已加入参考图");
        } catch (error) {
            message.warning(error instanceof Error ? error.message : "该图片不能用作参考图");
        }
    };

    const saveResultToAssets = async (image: GeneratedImage, index: number) => {
        const stored = await uploadGeneratedImage(image.dataUrl);
        addAsset({
            kind: "image",
            title: `生成结果 ${index + 1}`,
            coverUrl: stored.url,
            tags: [],
            source: "生图工作台",
            data: { dataUrl: stored.url, storageKey: stored.storageKey, width: stored.width, height: stored.height, bytes: stored.bytes, mimeType: stored.mimeType },
            metadata: { source: "image-page", prompt },
        });
        message.success("已加入我的素材");
    };

    const insertPickedAsset = async (payload: InsertAssetPayload) => {
        if (payload.kind === "text") {
            setPrompt(payload.content);
        } else if (payload.kind === "image") {
            const stored = await uploadImage(payload.dataUrl);
            setReferences((value) => [...value, { id: nanoid(), name: payload.title, type: stored.mimeType, dataUrl: stored.url, storageKey: stored.storageKey }]);
        } else {
            message.warning("生图工作台只能使用文本或图片素材");
        }
        setAssetPickerOpen(false);
    };

    const createSession = () => {
        setPrompt("");
        setReferences([]);
        setResults([]);
        setElapsedMs(0);
        setStartedAt(0);
        setSelectedLogIds([]);
        setPreviewLog(null);
    };

    const deleteSelectedLogs = () => {
        const imageKeys = logs.filter((log) => selectedLogIds.includes(log.id)).flatMap((log) => log.images.map((image) => image.storageKey).filter((key): key is string => Boolean(key)));
        void Promise.all([deleteStoredImages(imageKeys), ...selectedLogIds.map((id) => logStore.removeItem(id))]).then(refreshLogs);
        if (previewLog && selectedLogIds.includes(previewLog.id)) {
            setPreviewLog(null);
            setResults([]);
        }
        setSelectedLogIds([]);
        setDeleteConfirmOpen(false);
    };

    const saveLog = async (log: GenerationLog) => {
        await logStore.setItem(log.id, serializeLog(log));
        await refreshLogs();
    };

    const refreshLogs = async () => setLogs(await readStoredLogs());

    const previewGenerationLog = async (log: GenerationLog) => {
        setPreviewLog(log);
        setLogsOpen(false);
        setPrompt(log.prompt);
        setReferences(log.references || []);
        if (log.config.imageModel || log.model) updateConfig("imageModel", log.config.imageModel || log.model);
        if (log.config.quality) updateConfig("quality", log.config.quality);
        if (log.config.size) updateConfig("size", log.config.size);
        if (log.config.count) updateConfig("count", log.config.count);
        setResults(log.images.map((image) => ({ id: image.id, status: "success", image })));
    };

    const buildRequestSnapshot = () => {
        const text = prompt.trim();
        if (!text) {
            message.error("请输入生图提示词");
            return null;
        }
        if (!isAiConfigReady(effectiveConfig, model)) {
            if (openConfigDialog(true) === "config") message.warning("请先完成配置");
            return null;
        }
        return { text, config: { ...effectiveConfig, model, count: "1" }, references: [...references] };
    };

    const prepareRequestReferences = async (items: ReferenceImage[]) => {
        try {
            return await prepareImageEditReferences(items);
        } catch (error) {
            const referenceIndex = error && typeof error === "object" && "referenceIndex" in error && typeof error.referenceIndex === "number" ? error.referenceIndex : 0;
            const name = items[referenceIndex]?.name || `参考图 ${referenceIndex + 1}`;
            message.error(isInvalidImageFormatError(error) ? `${INVALID_IMAGE_FORMAT_MESSAGE}：${name}` : error instanceof Error ? error.message : "读取图片失败");
            return null;
        }
    };

    const runGenerationSlot = async (index: number, slotId: string, snapshot: { text: string; config: AiConfig; references: ReferenceImage[] }) => {
        const itemStartedAt = performance.now();
        const controller = new AbortController();
        slotControllersRef.current.set(slotId, controller);
        try {
            const onTask = async (task: ImageTask) => {
                setResults((value) => updateResultAt(value, index, { taskId: task.task_id, taskStatus: task.status }));
                const authIdentity = await imageTaskAuthIdentity(snapshot.config.apiKey);
                await saveImageWorkbenchTask({
                    slotId,
                    taskId: task.task_id,
                    status: task.status,
                    authIdentity,
                    modelConfigId: task.model_config_id,
                    request: { prompt: snapshot.text, model: snapshot.config.model, size: snapshot.config.size, quality: snapshot.config.quality, hasReferences: snapshot.references.length > 0 },
                    resultSlot: index,
                    createdAt: Date.now(),
                    landingStage: "result_pending",
                    logId: `image-task-${task.task_id}`,
                });
            };
            const result = snapshot.references.length ? await requestEdit(snapshot.config, snapshot.text, snapshot.references, undefined, { signal: controller.signal, onTask }) : await requestGeneration(snapshot.config, snapshot.text, { signal: controller.signal, onTask });
            const image = result[0];
            if (!image) throw new Error("接口没有返回图片");
            const nextImage = { id: image.id, dataUrl: image.dataUrl, durationMs: performance.now() - itemStartedAt, width: 0, height: 0, bytes: getDataUrlByteSize(image.dataUrl), mimeType: image.dataUrl.match(/^data:([^;,]+)/)?.[1] };
            setResults((value) => updateResultAt(value, index, { status: "success", taskStatus: "completed", image: nextImage }));
            const persisted = uploadGeneratedImage(image.dataUrl).then(async (stored) => {
                const persistedImage = { ...nextImage, dataUrl: stored.url, storageKey: stored.storageKey, width: stored.width, height: stored.height, bytes: stored.bytes, mimeType: stored.mimeType };
                setResults((value) => updateResultAt(value, index, { image: persistedImage }));
                const storedRecord = (await readImageWorkbenchTasks()).find((record) => record.slotId === slotId);
                if (storedRecord) await saveImageWorkbenchTask({ ...storedRecord, status: "completed", landingStage: "assets_saved", savedImage: { id: image.id, url: stored.url, storageKey: stored.storageKey || "", width: stored.width, height: stored.height, bytes: stored.bytes, mimeType: stored.mimeType } });
                return persistedImage;
            }).catch((error) => {
                console.warn("[canvas:image] generated result persistence deferred", { slotId, error: error instanceof Error ? error.message : String(error) });
                message.warning("图片已生成，但本地保存未完成，可稍后从任务记录恢复");
                throw error;
            });
            return { image: nextImage, persisted, slotId };
        } catch (error) {
            if (controller.signal.aborted) throw error;
            setResults((value) => updateResultAt(value, index, { status: "failed", taskStatus: "failed", error: error instanceof Error ? error.message : "生成失败" }));
            throw error;
        } finally {
            slotControllersRef.current.delete(slotId);
        }
    };

    const cancelResult = async (index: number) => {
        const result = results[index];
        if (!result?.taskId || (result.taskStatus !== "queued" && result.taskStatus !== "running")) return;
        const task = await cancelImageTask(result.taskId, effectiveConfig.apiKey);
        const resolution = resolveImageTaskCancel(task);
        const record = (await readImageWorkbenchTasks()).find((item) => item.slotId === result.id);
        if (record) await saveImageWorkbenchTask({ ...record, status: task.status, landingStage: "result_pending" });
        if (resolution.action === "recover") {
            setResults((value) => updateResultAt(value, index, { status: "pending", taskStatus: "completed", error: undefined }));
            return;
        }
        slotControllersRef.current.get(result.id)?.abort();
        slotControllersRef.current.delete(result.id);
        setResults((value) => updateResultAt(value, index, { status: "failed", taskStatus: task.status, error: resolution.message }));
    };

    const retryResult = async (index: number) => {
        if (generationLockRef.current) return;
        const snapshot = buildRequestSnapshot();
        if (!snapshot) return;
        generationLockRef.current = true;
        setRunning(true);
        try {
            const requestReferences = await prepareRequestReferences(snapshot.references);
            if (!requestReferences) return;
            setPreviewLog(null);
            const slotId = nanoid();
            setResults((value) => value.map((item, itemIndex) => (itemIndex === index ? { id: slotId, status: "pending" } : item)));
            const retryStartedAt = performance.now();
            const generated = await runGenerationSlot(index, slotId, { ...snapshot, references: requestReferences });
            setResults((value) => updateResultAt(value, index, { image: generated.image }));
            message.success("重试成功");
            void generated.persisted.then(async (persistedImage) => {
                await saveLog(buildLog({
                    prompt: snapshot.text,
                    model,
                    config: { ...snapshot.config, count: "1" },
                    references: snapshot.references,
                    durationMs: performance.now() - retryStartedAt,
                    successCount: 1,
                    failCount: 0,
                    status: "成功",
                    images: [persistedImage],
                }));
                const record = (await readImageWorkbenchTasks()).find((item) => item.slotId === slotId);
                if (record) {
                    await saveImageWorkbenchTask({ ...record, status: "completed", landingStage: "log_saved" });
                    await removeImageWorkbenchTask(slotId);
                }
            }).catch(() => undefined);
        } catch {
            // runGenerationSlot 已经把结果状态更新为 failed
        } finally {
            generationLockRef.current = false;
            setRunning(false);
        }
    };

    return (
        <div className="flex h-full flex-col overflow-hidden bg-stone-50 text-stone-900 dark:bg-stone-950 dark:text-stone-100">
            <main className="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-y-auto p-3 lg:grid-cols-[300px_minmax(0,1fr)] lg:overflow-hidden xl:grid-cols-[320px_minmax(0,1fr)]">
                <aside className="thin-scrollbar hidden min-h-0 overflow-y-auto rounded-lg border border-stone-200 bg-card p-4 shadow-sm dark:border-stone-800 lg:block">
                    <LogPanel
                        logs={logs}
                        selectedLogIds={selectedLogIds}
                        activeLogId={previewLog?.id}
                        onSelectedLogIdsChange={setSelectedLogIds}
                        onCreateSession={createSession}
                        onDeleteSelected={() => setDeleteConfirmOpen(true)}
                        onPreviewLog={(log) => void previewGenerationLog(log)}
                    />
                </aside>

                <section className="grid gap-3 lg:min-h-0 lg:overflow-hidden xl:grid-cols-[420px_minmax(0,1fr)]">
                    <div className="thin-scrollbar flex flex-col rounded-lg border border-stone-200 bg-card p-4 shadow-sm dark:border-stone-800 lg:min-h-0 lg:overflow-y-auto">
                        <div>
                            <div className="flex items-start justify-between gap-3">
                                <div className="min-w-0">
                                    <h1 className="text-2xl font-semibold text-stone-950 dark:text-stone-100">生图工作台</h1>
                                </div>
                                <div className="flex shrink-0 gap-2 lg:hidden">
                                    <Button icon={<History className="size-4" />} onClick={() => setLogsOpen(true)}>
                                        记录
                                    </Button>
                                    <Button icon={<SlidersHorizontal className="size-4" />} onClick={() => setSettingsOpen(true)}>
                                        参数
                                    </Button>
                                </div>
                            </div>
                        </div>

                        <div className="mt-6 space-y-5">
                            <div>
                                <div className="mb-2 flex items-center justify-between gap-3">
                                    <span className="text-base font-semibold">提示词</span>
                                    <div className="flex gap-2">
                                        <Button size="small" icon={<BookOpen className="size-3.5" />} onClick={() => setPromptDialogOpen(true)}>
                                            查看提示词库
                                        </Button>
                                        <Button size="small" icon={<FolderPlus className="size-3.5" />} onClick={() => setAssetPickerOpen(true)}>
                                            查看我的素材
                                        </Button>
                                    </div>
                                </div>
                                <Input.TextArea value={prompt} onChange={(event) => setPrompt(event.target.value)} rows={7} placeholder="描述画面主体、风格、构图、光线和用途" />
                            </div>

                            <div className="min-w-0">
                                <div className="mb-2 flex items-center justify-between gap-3">
                                    <span className="text-base font-semibold">参考图</span>
                                    <div className="flex gap-2">
                                        <Button size="small" icon={<ClipboardPaste className="size-3.5" />} onClick={() => void addReferencesFromClipboard()}>
                                            剪切板
                                        </Button>
                                        <Button size="small" icon={<Upload className="size-3.5" />} onClick={() => fileInputRef.current?.click()}>
                                            上传
                                        </Button>
                                    </div>
                                </div>
                                <div
                                    className="hover-scrollbar hover-scrollbar-hint flex min-h-24 w-full min-w-0 max-w-full gap-2 overflow-x-scroll overflow-y-hidden rounded-lg border border-dashed border-stone-300 p-2 pb-3 overscroll-x-contain dark:border-stone-700"
                                    onWheel={(event) => {
                                        if (event.currentTarget.scrollWidth <= event.currentTarget.clientWidth) return;
                                        event.preventDefault();
                                        event.currentTarget.scrollLeft += event.deltaY;
                                    }}
                                >
                                    {references.map((item, index) => (
                                        <div key={item.id} className="group relative size-20 shrink-0 overflow-hidden rounded-md border border-stone-200 dark:border-stone-800">
                                            <img src={previewUrlFor(item.storageKey) || item.dataUrl} alt={item.name} className="size-full object-cover" />
                                            <span className="absolute left-1 top-1 rounded bg-black/60 px-1.5 py-0.5 text-[10px] font-medium text-white">{imageReferenceLabel(index)}</span>
                                            <ReferenceOrderButtons index={index} total={references.length} onMove={(offset) => setReferences((value) => moveListItem(value, index, offset))} />
                                            <button
                                                type="button"
                                                className="absolute right-1 top-1 hidden size-6 items-center justify-center rounded bg-black/60 text-white group-hover:flex"
                                                onClick={() => setReferences((value) => value.filter((ref) => ref.id !== item.id))}
                                                aria-label="移除参考图"
                                            >
                                                <Trash2 className="size-3.5" />
                                            </button>
                                        </div>
                                    ))}
                                    {!references.length ? <div className="flex min-w-full items-center justify-center text-sm text-stone-500">暂无参考图</div> : null}
                                </div>
                            </div>

                            <div className="flex items-start justify-between gap-2 rounded-lg border border-stone-200 bg-stone-50 px-3 py-2 text-sm dark:border-stone-800 dark:bg-stone-900 sm:hidden">
                                <span className="min-w-0 whitespace-normal break-words text-stone-500 dark:text-stone-400">
                                    {mediaModelDisplayName(imageModels, model)} · {effectiveConfig.size} · {effectiveConfig.quality}
                                </span>
                                <Button className="shrink-0" size="small" type="text" icon={<SlidersHorizontal className="size-4" />} onClick={() => setSettingsOpen(true)}>
                                    调整
                                </Button>
                            </div>

                            <div className="hidden gap-4 sm:grid sm:grid-cols-2">
                                <GenerationSettings config={effectiveConfig} model={model} taskActive={running} updateConfig={updateConfig} openConfigDialog={openConfigDialog} />
                            </div>
                        </div>

                        <div className="mt-auto pt-6">
                            <Button type="primary" size="large" block icon={<Sparkles className="size-4" />} loading={running} disabled={!canGenerate || running} onClick={() => void generate()}>
                                开始生成
                            </Button>
                        </div>
                    </div>

                    <div className="thin-scrollbar rounded-lg border border-stone-200 bg-card p-4 shadow-sm dark:border-stone-800 lg:min-h-0 lg:overflow-y-auto lg:p-5">
                        <div className="mb-4 flex items-center justify-between gap-3">
                            <div>
                                <h2 className="text-xl font-semibold">生成结果</h2>
                            </div>
                            {running ? <Tag className="m-0 px-2 py-1">等待 {formatDuration(elapsedMs)}</Tag> : null}
                        </div>
                        {results.length ? (
                            <div className="grid gap-4 sm:grid-cols-2 2xl:grid-cols-3">
                                {results.map((result, index) =>
                                    result.status === "success" && result.image ? (
                                        <ResultImageCard key={result.id} image={result.image} index={index} onEdit={addResultToReferences} onDownload={downloadImage} onSaveAsset={saveResultToAssets} />
                                    ) : result.status === "failed" ? (
                                        <FailedImageCard key={result.id} error={result.error || "生成失败"} onRetry={() => retryResult(index)} />
                                    ) : (
                                        <PendingImageCard key={result.id} status={result.taskStatus} onCancel={result.taskId ? () => void cancelResult(index) : undefined} />
                                    ),
                                )}
                            </div>
                        ) : (
                            <div className="flex min-h-[320px] flex-col items-center justify-center rounded-lg border border-dashed border-stone-300 text-center dark:border-stone-700 lg:min-h-[560px]">
                                <ImagePlus className="mb-4 size-11 text-stone-400" />
                                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有生成图片" />
                            </div>
                        )}
                    </div>
                </section>
            </main>
            <input
                ref={fileInputRef}
                type="file"
                accept={IMAGE_UPLOAD_ACCEPT}
                multiple
                className="hidden"
                onChange={(event) => {
                    void addReferences(event.target.files);
                    event.target.value = "";
                }}
            />
            <Drawer title="生成记录" placement="bottom" size="large" open={logsOpen} onClose={() => setLogsOpen(false)}>
                <LogPanel
                    logs={logs}
                    selectedLogIds={selectedLogIds}
                    activeLogId={previewLog?.id}
                    onSelectedLogIdsChange={setSelectedLogIds}
                    onCreateSession={createSession}
                    onDeleteSelected={() => setDeleteConfirmOpen(true)}
                    onPreviewLog={(log) => void previewGenerationLog(log)}
                />
            </Drawer>
            <Drawer title="参数" placement="bottom" size="82vh" open={settingsOpen} onClose={() => setSettingsOpen(false)}>
                <div className="grid grid-cols-2 gap-3 pb-4">
                    <GenerationSettings config={effectiveConfig} model={model} taskActive={running} updateConfig={updateConfig} openConfigDialog={openConfigDialog} />
                </div>
            </Drawer>
            <PromptSelectDialog open={promptDialogOpen} onOpenChange={setPromptDialogOpen} onSelect={setPrompt} />
            <AssetPickerModal open={assetPickerOpen} defaultTab="my-assets" onInsert={(payload) => void insertPickedAsset(payload)} onClose={() => setAssetPickerOpen(false)} />
            <Modal title="删除生成记录" open={deleteConfirmOpen} onCancel={() => setDeleteConfirmOpen(false)} onOk={deleteSelectedLogs} okText="删除" okButtonProps={{ danger: true }} cancelText="取消">
                确定删除选中的 {selectedLogIds.length} 条生成记录吗？
            </Modal>
        </div>
    );
}

function GenerationSettings({ config, model, taskActive, updateConfig, openConfigDialog }: { config: AiConfig; model: string; taskActive: boolean; updateConfig: UpdateAiConfig; openConfigDialog: (shouldPromptContinue?: boolean) => void }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];

    return (
        <>
            <MediaAPIKeyPicker capability="image" taskActive={taskActive} />
            <label className="col-span-2 block min-w-0 sm:col-span-1">
                <span className="mb-1.5 block text-sm font-semibold sm:mb-2 sm:text-base">模型</span>
                <ModelPicker config={config} value={model} onChange={(value) => updateConfig("imageModel", value)} capability="image" fullWidth onMissingConfig={() => openConfigDialog(true)} />
            </label>
            <div className="col-span-2">
                <ImageSettingsPanel config={config} model={model} onConfigChange={(key, value) => {
                    if (key === "complexity") updateConfig("imageComplexity", value);
                    else if (key === "format") updateConfig("imageFormat", value);
                    else if (key === "frameCount") updateConfig("imageFrameCount", value);
                    else if (key === "frameDurationMs") updateConfig("imageFrameDurationMs", value);
                    else if (key === "svgModel") updateConfig("imageSvgModel", value);
                    else updateConfig(key, value);
                }} theme={theme} showTitle={false} className="space-y-4" maxCount={10} />
            </div>
        </>
    );
}

function ResultImageCard({
    image,
    index,
    onEdit,
    onDownload,
    onSaveAsset,
}: {
    image: GeneratedImage;
    index: number;
    onEdit: (image: GeneratedImage, index: number) => void;
    onDownload: (image: GeneratedImage, index: number) => void;
    onSaveAsset: (image: GeneratedImage, index: number) => void;
}) {
    useSyncExternalStore(subscribeImagePreviews, getImagePreviewRevision);
    return (
        <div className="overflow-hidden rounded-lg border border-stone-200 bg-background dark:border-stone-800">
            <Image src={previewUrlFor(image.storageKey) || image.dataUrl} preview={{ src: image.dataUrl }} alt={`生成结果 ${index + 1}`} className="aspect-square object-cover" />
            <div className="space-y-2 border-t border-stone-200 px-3 py-2.5 dark:border-stone-800">
                <div className="flex min-w-0 gap-x-2 gap-y-1 text-xs text-stone-500 dark:text-stone-400">
                    <span>
                        {image.width}x{image.height}
                    </span>
                    <span>{formatBytes(image.bytes)}</span>
                    <span>{formatDuration(image.durationMs)}</span>
                </div>
                <div className="grid min-w-0 grid-cols-3 gap-2">
                    <Tooltip title="添加到素材">
                        <Button className={RESULT_ACTION_BUTTON_CLASS} size="small" icon={<FolderPlus className="size-3.5" />} onClick={() => void onSaveAsset(image, index)}>
                            添加到素材
                        </Button>
                    </Tooltip>
                    <Tooltip title="加入参考图">
                        <Button className={RESULT_ACTION_BUTTON_CLASS} size="small" icon={<PenLine className="size-3.5" />} onClick={() => void onEdit(image, index)}>
                            加入参考图
                        </Button>
                    </Tooltip>
                    <Tooltip title="下载">
                        <Button className={RESULT_ACTION_BUTTON_CLASS} size="small" icon={<Download className="size-3.5" />} onClick={() => onDownload(image, index)}>
                            下载
                        </Button>
                    </Tooltip>
                </div>
            </div>
        </div>
    );
}

function PendingImageCard({ status, onCancel }: { status?: ImageTaskStatus; onCancel?: () => void }) {
    return (
        <div className="relative aspect-square overflow-hidden rounded-lg border border-dashed border-stone-300 bg-stone-50 dark:border-stone-700 dark:bg-stone-900">
            <div
                className="absolute inset-0 opacity-60"
                style={{
                    backgroundImage: "radial-gradient(circle, rgba(120,113,108,0.35) 1.4px, transparent 1.6px)",
                    backgroundSize: "16px 16px",
                }}
            />
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-sm text-stone-500 dark:text-stone-400">
                <LoaderCircle className="size-6 animate-spin" />
                <span>{status === "queued" ? "排队中" : "生成中"}</span>
                {onCancel ? <Button size="small" danger icon={<Square className="size-3.5" />} onClick={onCancel}>停止</Button> : null}
            </div>
        </div>
    );
}

function FailedImageCard({ error, onRetry }: { error: string; onRetry: () => void }) {
    return (
        <div className="overflow-hidden rounded-lg border border-red-200 bg-red-50 dark:border-red-950 dark:bg-red-950/20">
            <div className="flex aspect-square flex-col items-center justify-center gap-3 p-5 text-center">
                <div className="text-sm font-medium text-red-600 dark:text-red-300">生成失败</div>
                <Typography.Paragraph ellipsis={{ rows: 4 }} className="!mb-0 !text-xs !text-red-500 dark:!text-red-300">
                    {error}
                </Typography.Paragraph>
            </div>
            <div className="flex justify-end border-t border-red-200 p-3 dark:border-red-950">
                <Button size="small" danger onClick={onRetry}>
                    重试
                </Button>
            </div>
        </div>
    );
}

function updateResultAt(results: GenerationResult[], index: number, next: Partial<GenerationResult>) {
    return results.map((item, itemIndex) => (itemIndex === index ? { ...item, ...next } : item));
}

function LogPanel({
    logs,
    selectedLogIds,
    activeLogId,
    onSelectedLogIdsChange,
    onCreateSession,
    onDeleteSelected,
    onPreviewLog,
}: {
    logs: GenerationLog[];
    selectedLogIds: string[];
    activeLogId?: string;
    onSelectedLogIdsChange: (ids: string[]) => void;
    onCreateSession: () => void;
    onDeleteSelected: () => void;
    onPreviewLog: (log: GenerationLog) => void;
}) {
    const allSelected = Boolean(logs.length) && selectedLogIds.length === logs.length;
    const toggleAll = () => onSelectedLogIdsChange(allSelected ? [] : logs.map((log) => log.id));

    return (
        <>
            <div className="mb-3 flex items-center justify-between gap-3">
                <div>
                    <h2 className="text-base font-semibold">生成记录</h2>
                </div>
                <Tag className="m-0">{logs.length}</Tag>
            </div>
            <div className="mb-4 flex flex-wrap gap-2">
                <Button size="small" icon={<Plus className="size-3.5" />} onClick={onCreateSession}>
                    新建
                </Button>
                <Button size="small" icon={<CheckSquare className="size-3.5" />} disabled={!logs.length} onClick={toggleAll}>
                    {allSelected ? "取消" : "全选"}
                </Button>
                <Button size="small" danger icon={<Trash2 className="size-3.5" />} disabled={!selectedLogIds.length} onClick={onDeleteSelected}>
                    删除
                </Button>
            </div>
            <div className="space-y-3">
                {logs.map((log) => (
                    <LogCard
                        key={log.id}
                        log={log}
                        selected={selectedLogIds.includes(log.id)}
                        active={activeLogId === log.id}
                        onSelectedChange={(checked) => onSelectedLogIdsChange(checked ? [...selectedLogIds, log.id] : selectedLogIds.filter((id) => id !== log.id))}
                        onClick={() => onPreviewLog(log)}
                    />
                ))}
                {!logs.length ? <div className="flex min-h-48 items-center justify-center rounded-lg border border-dashed border-stone-300 text-center text-sm text-stone-500 dark:border-stone-700">暂无生成记录</div> : null}
            </div>
        </>
    );
}

function LogCard({ log, selected, active, onSelectedChange, onClick }: { log: GenerationLog; selected: boolean; active: boolean; onSelectedChange: (checked: boolean) => void; onClick: () => void }) {
    useSyncExternalStore(subscribeImagePreviews, getImagePreviewRevision);
    const thumbnails = log.images.filter((image) => image.dataUrl).slice(0, 4);

    return (
        <button
            type="button"
            className={`block w-full rounded-lg border p-2 text-left transition ${active ? "border-stone-900 bg-blue-50 dark:border-stone-100 dark:bg-blue-950/20" : "border-stone-200 bg-background hover:bg-stone-50 dark:border-stone-800 dark:hover:bg-stone-900"}`}
            onClick={onClick}
        >
            <div className="grid grid-cols-[minmax(128px,1fr)_auto] gap-2">
                <div className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-2">
                    <Checkbox className="mt-0.5" checked={selected} onClick={(event) => event.stopPropagation()} onChange={(event) => onSelectedChange(event.target.checked)} />
                    <div className="min-w-0">
                        <div className="truncate text-sm font-semibold leading-5">{log.title}</div>
                        {thumbnails.length ? (
                            <div className="mt-2 flex gap-1 overflow-hidden">
                                {thumbnails.map((image) => (
                                    <img key={image.id} src={previewUrlFor(image.storageKey) || image.dataUrl} alt="" className="size-8 shrink-0 rounded-md object-cover" />
                                ))}
                            </div>
                        ) : null}
                    </div>
                </div>
                <div className="grid justify-items-end gap-2">
                    <div className="flex gap-1">
                        <Tag className="m-0 flex h-6 items-center rounded-md px-1.5 text-xs leading-none" color="blue">
                            成功 {log.successCount ?? log.imageCount}
                        </Tag>
                        {log.failCount ? (
                            <Tag className="m-0 flex h-6 items-center rounded-md px-1.5 text-xs leading-none" color="red">
                                失败 {log.failCount}
                            </Tag>
                        ) : null}
                    </div>
                    <div className="flex flex-wrap justify-end gap-1">
                        <Tag className="m-0 flex h-6 items-center rounded-md px-1.5 text-xs leading-none">{log.imageCount} 张</Tag>
                        <Tag className="m-0 flex h-6 items-center rounded-md px-1.5 text-xs leading-none" color="green">
                            {formatDuration(log.durationMs)}
                        </Tag>
                    </div>
                    <div className="flex justify-end">
                        <Tag className="m-0 flex h-6 items-center rounded-md px-1.5 text-xs leading-none">{log.time}</Tag>
                    </div>
                </div>
            </div>
        </button>
    );
}

async function readStoredLogs() {
    if (typeof window === "undefined") return [];
    try {
        const values: GenerationLog[] = [];
        await logStore.iterate<GenerationLog, void>((value) => {
            values.push(value);
        });
        const logs = await Promise.all(values.map(normalizeLog));
        return logs.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    } catch {
        return [];
    }
}

async function normalizeLog(log: Partial<GenerationLog>): Promise<GenerationLog> {
    const references = await Promise.all(
        (log.references || []).map(async (item) => {
            void ensureImagePreview(item.storageKey);
            return { ...item, dataUrl: await resolveImageUrl(item.storageKey, item.dataUrl) };
        }),
    );
    const images = await Promise.all(
        (log.images || []).map(async (item) => {
            void ensureImagePreview(item.storageKey);
            return { ...item, dataUrl: await resolveImageUrl(item.storageKey, item.dataUrl) };
        }),
    );
    const config = normalizeLogConfig(log);
    return {
        id: log.id || nanoid(),
        createdAt: log.createdAt || Date.now(),
        title: log.title || log.model || "未命名",
        prompt: log.prompt || log.title || "",
        time: log.time || new Date().toLocaleString("zh-CN", { hour12: false }),
        model: log.model || config.imageModel || "",
        config,
        references,
        durationMs: log.durationMs || 0,
        successCount: log.successCount ?? log.imageCount ?? 0,
        failCount: log.failCount || 0,
        imageCount: log.imageCount || log.successCount || 0,
        size: log.size || config.size || "",
        quality: log.quality || config.quality || "",
        status: log.status || "成功",
        images,
    };
}

function serializeLog(log: GenerationLog): GenerationLog {
    return {
        ...log,
        references: log.references.map((item) => ({ ...item, dataUrl: item.storageKey ? "" : item.dataUrl })),
        images: log.images.map((image) => ({ ...image, dataUrl: image.storageKey ? "" : image.dataUrl })),
    };
}

function normalizeLogConfig(log: Partial<GenerationLog>): GenerationLogConfig {
    return {
        model: log.config?.model || log.model || "",
        imageModel: log.config?.imageModel || log.model || "",
        quality: log.config?.quality || log.quality || "",
        size: log.config?.size || log.size || "",
        count: log.config?.count || String(log.imageCount || log.successCount || 1),
    };
}

function moveListItem<T>(items: T[], index: number, offset: number) {
    const targetIndex = index + offset;
    if (targetIndex < 0 || targetIndex >= items.length) return items;
    const next = [...items];
    [next[index], next[targetIndex]] = [next[targetIndex], next[index]];
    return next;
}

function imageExtension(mimeType: string) {
    if (mimeType === "image/jpeg") return ".jpg";
    if (mimeType === "image/webp") return ".webp";
    if (mimeType === "image/gif") return ".gif";
    if (mimeType === "image/svg+xml") return ".svg";
    return ".png";
}

function summarizeInvalidNames(names: string[]) {
    const visible = names.slice(0, 3).join("、");
    const remaining = names.length - 3;
    return remaining > 0 ? `${visible}，另有 ${remaining} 张` : visible;
}

function mixedBatchMessage(added: number, invalidNames: string[]) {
    return `已添加 ${added} 张参考图，跳过 ${invalidNames.length} 张无效图片：${summarizeInvalidNames(invalidNames)}`;
}

function ReferenceOrderButtons({ index, total, onMove }: { index: number; total: number; onMove: (offset: number) => void }) {
    if (total <= 1) return null;
    return (
        <div className="absolute inset-x-1 bottom-1 flex justify-between">
            <Button size="small" className="!h-6 !w-6 !min-w-6 !rounded-full !bg-white/85 !p-0 !shadow-sm" icon={<ArrowLeft className="size-3" />} disabled={index <= 0} onClick={() => onMove(-1)} />
            <Button size="small" className="!h-6 !w-6 !min-w-6 !rounded-full !bg-white/85 !p-0 !shadow-sm" icon={<ArrowRight className="size-3" />} disabled={index >= total - 1} onClick={() => onMove(1)} />
        </div>
    );
}

function buildLog({
    prompt,
    model,
    config,
    references,
    durationMs,
    successCount,
    failCount,
    status,
    images,
}: {
    prompt: string;
    model: string;
    config: GenerationLogConfig;
    references: ReferenceImage[];
    durationMs: number;
    successCount: number;
    failCount: number;
    status: GenerationLog["status"];
    images: GeneratedImage[];
}): GenerationLog {
    const logConfig = {
        model: config.model,
        imageModel: config.imageModel,
        quality: config.quality,
        size: config.size,
        count: config.count,
    };
    return {
        id: nanoid(),
        createdAt: Date.now(),
        title: prompt.slice(0, 12) || "未命名",
        prompt,
        time: new Date().toLocaleString("zh-CN", { hour12: false }),
        model,
        config: logConfig,
        references,
        durationMs,
        successCount,
        failCount,
        imageCount: Number(logConfig.count) || successCount,
        size: logConfig.size,
        quality: logConfig.quality,
        status,
        images,
    };
}
