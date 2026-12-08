import axios from "axios";

import i18n from "@/i18n";
import { buildApiUrl, modelOptionName, resolveModelChannel, resolveModelRequestConfig, resolveModelScript, useConfigStore, withLocalProxy, type AiConfig, type ModelChannel } from "@/stores/use-config-store";
import { nanoid } from "nanoid";
import { dataUrlToFile } from "@/lib/image-utils";
import { imageMimeTypeForFormat, normalizeImageComplexity, normalizeImageFrameCount, normalizeImageFrameDurationMs, normalizeImageOutputFormat, normalizeImageSvgModel, supportsImage26, supportsImageComplexity, type ImageOutputFormat } from "@/lib/image-26";
import { buildImageReferencePromptText } from "@/lib/image-reference-prompt";
import { dataUrlToBlob, imageToDataUrl } from "@/services/image-storage";
import { normalizePluginImages, runModelPlugin } from "./model-plugin";
import { imageSizePresets, inferMediaScale } from "@/lib/media-size";
import type { ReferenceImage } from "@/types/image";
import { requireApiObject } from "@/services/api/request";

const apiText = (key: string, options?: Record<string, unknown>) => i18n.t(`apiErrors.${key}`, options);

export type AiTextMessage = {
    role: "system" | "user" | "assistant";
    content: string | Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }>;
};

type ResponseToolCall = {
    id: string;
    type: "function";
    function: { name: string; arguments: string };
    thoughtSignature?: string;
};

type ResponseInputMessage = AiTextMessage | { type: "function_call"; call_id: string; name: string; arguments: string; thoughtSignature?: string } | { role: "tool"; tool_call_id: string; content: string };

type ResponseFunctionTool = {
    type: "function";
    function: {
        name: string;
        description?: string;
        parameters: Record<string, unknown>;
        strict?: boolean;
    };
};

type ToolResponseResult = {
    content: string;
    toolCalls: ResponseToolCall[];
};

type ToolChoice = "auto" | "required" | { type: "function"; name: string };
type ResponseMessageContent = AiTextMessage["content"] | string;
type ResponseInputContent = { type: "input_text"; text: string } | { type: "input_image"; image_url: string };
type ResponseInputItem = { role: "system" | "user" | "assistant"; content: string | ResponseInputContent[] } | { type: "function_call"; call_id: string; name: string; arguments: string } | { type: "function_call_output"; call_id: string; output: string };
type ResponseApiToolDefinition = {
    type: "function";
    name: string;
    description?: string;
    parameters: Record<string, unknown>;
    strict?: boolean;
};
type ResponseApiOutputItem = { type?: "message"; content?: Array<{ type?: string; text?: string }> } | { type?: "function_call"; id?: string; call_id?: string; name?: string; arguments?: string };
type ResponseApiPayload = {
    id?: string;
    output?: ResponseApiOutputItem[];
    output_text?: string;
    error?: { message?: string };
    code?: number;
    msg?: string;
};
type ResponseStreamState = { buffer: string; text: string; payload?: ResponseApiPayload; error?: string };

type ImageApiResponse = {
    data?: Array<Record<string, unknown>>;
    output_format?: string;
    error?: { message?: string };
    code?: number;
    msg?: string;
};
type GeminiPart = {
    text?: string;
    inlineData?: { mimeType?: string; data?: string };
    inline_data?: { mime_type?: string; mimeType?: string; data?: string };
    fileData?: { mimeType?: string; fileUri?: string };
    functionCall?: { id?: string; name?: string; args?: Record<string, unknown> };
    functionResponse?: { id?: string; name?: string; response?: Record<string, unknown> };
    thoughtSignature?: string;
    thought_signature?: string;
};
type GeminiContent = { role?: "user" | "model"; parts: GeminiPart[] };
type GeminiPayload = {
    candidates?: Array<{ content?: { parts?: GeminiPart[] }; finishReason?: string }>;
    models?: Array<{ name?: string }>;
    error?: { message?: string };
    promptFeedback?: { blockReason?: string };
};
type GeminiStreamState = { buffer: string; text: string; toolCalls: ResponseToolCall[]; error?: string };
export type ImageTaskRequestOptions = { signal?: AbortSignal; onTask?: (task: ImageTask) => void | Promise<void> };
/**
 * `apiKeyId` 为请求维度的 API Key 指定：仅同源（Media 代理）的 `/responses` 请求会带上
 * `X-Media-Api-Key-Id` 头，由后端用该 Key 转发且不改动全局会话；直连上游时忽略。
 */
type RequestOptions = { signal?: AbortSignal; apiKeyId?: number };

export type ImageTaskStatus = "queued" | "running" | "completed" | "failed" | "canceled" | "expired";
export type ImageTask = {
    task_id: string;
    status: ImageTaskStatus;
    model_config_id: number;
    model: string;
    poll_after_ms: number;
    result?: ImageApiResponse;
    error_code?: string;
    error_message?: string;
};

const imageModelAvailability = new Set<string>();
const preparedImageEditReferenceDataUrls = new WeakMap<ReferenceImage[], string[]>();
const preparedImageEditReferenceBlobs = new WeakMap<ReferenceImage[], Blob[]>();
const IMAGE_ASYNC_PATH = "/v1/images/generations/async";
const IMAGE_EDIT_ASYNC_PATH = "/v1/images/edits/async";
const IMAGE_TASK_PATH = "/v1/images/tasks";

function sameOriginHeaders(apiKey: string) {
    return apiKey.trim() ? { Authorization: `Bearer ${apiKey.trim()}` } : undefined;
}

async function submitImageTask(config: AiConfig, body: Record<string, unknown>, options?: ImageTaskRequestOptions) {
    const response = await axios.post<ImageTask>(IMAGE_ASYNC_PATH, body, { headers: sameOriginHeaders(config.apiKey), signal: options?.signal, withCredentials: true });
    return response.data;
}

export async function getImageTask(taskId: string, apiKey = "", signal?: AbortSignal) {
    const response = await axios.get<ImageTask>(`${IMAGE_TASK_PATH}/${encodeURIComponent(taskId)}`, { headers: sameOriginHeaders(apiKey), signal, withCredentials: true });
    return response.data;
}

export async function cancelImageTask(taskId: string, apiKey = "") {
    const response = await axios.post<ImageTask>(`${IMAGE_TASK_PATH}/${encodeURIComponent(taskId)}/cancel`, undefined, { headers: sameOriginHeaders(apiKey), withCredentials: true });
    return response.data;
}

export async function probeImageSession(apiKey = "", signal?: AbortSignal) {
    try {
        const { data } = await axios.get<unknown>("/api/me", { headers: sameOriginHeaders(apiKey), withCredentials: true, ...(signal && { signal }) });
        const formatError = "会话接口返回格式无效";
        const user = requireApiObject(requireApiObject(data, formatError).user, formatError);
        if (typeof user.user_id !== "number" || user.user_id <= 0) throw new Error(formatError);
        return true;
    } catch (error) {
        if (axios.isAxiosError(error) && (error.response?.status === 401 || error.response?.status === 403)) return false;
        throw new Error(readAxiosError(error, "检查登录状态失败"));
    }
}

export async function waitForImageTask(task: ImageTask, apiKey: string, options?: ImageTaskRequestOptions, fallbackFormat: ImageOutputFormat = "png") {
    let current = task;
    let transientFailures = 0;
    const startedAt = performance.now();
    await options?.onTask?.(current);
    while (current.status === "queued" || current.status === "running") {
        const delay = Math.max(500, Math.min(15000, current.poll_after_ms || 10000));
        await new Promise<void>((resolve, reject) => {
            const wakeOnVisible = () => {
                if (!document.hidden) {
                    window.clearTimeout(timer);
                    document.removeEventListener("visibilitychange", wakeOnVisible);
                    resolve();
                }
            };
            const timer = window.setTimeout(() => {
                document.removeEventListener("visibilitychange", wakeOnVisible);
                resolve();
            }, delay);
            document.addEventListener("visibilitychange", wakeOnVisible);
            options?.signal?.addEventListener(
                "abort",
                () => {
                    window.clearTimeout(timer);
                    document.removeEventListener("visibilitychange", wakeOnVisible);
                    reject(new DOMException("本地轮询已停止", "AbortError"));
                },
                { once: true },
            );
        });
        try {
            current = await getImageTask(current.task_id, apiKey, options?.signal);
            transientFailures = 0;
            await options?.onTask?.(current);
        } catch (error) {
            if (options?.signal?.aborted) throw error;
            transientFailures++;
            if (transientFailures >= 3) throw error;
        }
    }
    if (current.status !== "completed") throw new Error(current.error_message || `图片任务已${current.status === "canceled" ? "取消" : current.status === "expired" ? "过期" : "失败"}`);
    const parseStartedAt = performance.now();
    const images = parseImagePayload(current.result || {}, current.result?.output_format || fallbackFormat);
    console.info("[canvas:image] task completed", { taskId: current.task_id, pollElapsedMs: Math.round(parseStartedAt - startedAt), parseElapsedMs: Math.round(performance.now() - parseStartedAt), imageCount: images.length });
    return images;
}

export async function resumeImageTask(taskId: string, apiKey = "", options?: ImageTaskRequestOptions, fallbackFormat: ImageOutputFormat = "png") {
    const task = await getImageTask(taskId, apiKey, options?.signal);
    return waitForImageTask(task, apiKey, options, fallbackFormat);
}

async function ensureImageModelAvailable(model: string, config: Pick<AiConfig, "baseUrl" | "apiKey" | "apiFormat">) {
    const modelName = modelOptionName(model);
    if (!imageModelAvailability.has(modelName)) {
        await fetchImageModels(config);
    }
    if (!imageModelAvailability.has(modelName)) throw new Error(`当前模型 ${modelName} 没有可用的图片站配置`);
}

const DEFAULT_IMAGE_SHORT_SIDE = 1024;
const IMAGE_SIZE_STEP = 16;
const IMAGE_MIN_PIXELS = 655360;
const IMAGE_MAX_PIXELS = 8294400;
const IMAGE_MAX_EDGE = 3840;
const IMAGE_MAX_RATIO = 3;
// 与 image-storage 的下载超时保持一致，避免接口挂起时节点一直停在生成中。
const IMAGE_REQUEST_TIMEOUT_MS = 10 * 60_000;

const GEMINI_SUPPORTED_RATIOS = ["1:1", "1:4", "1:8", "2:3", "3:2", "3:4", "4:1", "4:3", "4:5", "5:4", "8:1", "9:16", "16:9", "21:9"];

function normalizeBackground(background: string | undefined) {
    return background?.trim().toLowerCase() === "transparent" ? "transparent" : undefined;
}

/** Map a bare ratio such as "1:1" to an explicit pixel dimension like "1024x1024". */
function resolveSize(ratio: string): string {
    const parsedRatio = parseImageRatio(ratio);
    const preset = imageSizePresets["1k"][ratio];
    if (preset) return preset;
    const isLandscape = parsedRatio.width >= parsedRatio.height;
    const longRatio = isLandscape ? parsedRatio.width / parsedRatio.height : parsedRatio.height / parsedRatio.width;
    const shortSide = DEFAULT_IMAGE_SHORT_SIDE;
    const longSide = Math.round((shortSide * longRatio) / IMAGE_SIZE_STEP) * IMAGE_SIZE_STEP;
    const width = isLandscape ? longSide : shortSide;
    const height = isLandscape ? shortSide : longSide;
    validateImageSize(width, height);
    return `${width}x${height}`;
}

function parseImageRatio(value: string) {
    const parts = value.split(":");
    if (parts.length !== 2) throw new Error("图像尺寸格式不支持，请使用 auto、9:16 或 1024x1024");
    const w = Number(parts[0]);
    const h = Number(parts[1]);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) throw new Error("图像比例必须是正数，例如 9:16");
    if (Math.max(w, h) / Math.min(w, h) > IMAGE_MAX_RATIO) throw new Error("图像宽高比不能超过 3:1，请调整尺寸");
    return { width: w, height: h };
}

function parseImageDimensions(value: string) {
    const match = value.match(/^(\d+)x(\d+)$/i);
    if (!match) return null;
    return { width: Number(match[1]), height: Number(match[2]) };
}

function validateImageSize(width: number, height: number) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) throw new Error("图像尺寸必须是正整数，例如 1024x1024");
    if (width % IMAGE_SIZE_STEP !== 0 || height % IMAGE_SIZE_STEP !== 0) throw new Error("图像尺寸的宽高必须是 16 的倍数，请调整尺寸");
    if (Math.max(width, height) > IMAGE_MAX_EDGE) throw new Error("图像尺寸最长边不能超过 3840px，请调整尺寸");
    if (Math.max(width, height) / Math.min(width, height) > IMAGE_MAX_RATIO) throw new Error("图像宽高比不能超过 3:1，请调整尺寸");
    const pixels = width * height;
    if (pixels < IMAGE_MIN_PIXELS || pixels > IMAGE_MAX_PIXELS) throw new Error("图像总像素需在 655360 到 8294400 之间，请调整尺寸");
}

function resolveRequestSize(size: string) {
    const value = size.trim();
    if (!value || value.toLowerCase() === "auto") return undefined;
    const dimensions = parseImageDimensions(value);
    if (dimensions) {
        validateImageSize(dimensions.width, dimensions.height);
        return `${dimensions.width}x${dimensions.height}`;
    }
    if (value.includes(":")) return resolveSize(value);
    throw new Error(apiText("invalidImageSizeFormat"));
}

function resolveGeminiImageConfig(config: AiConfig) {
    const value = config.size.trim();
    const dimensions = parseImageDimensions(value);
    const ratio = dimensions ? `${dimensions.width}:${dimensions.height}` : value;
    const aspectRatio = value && value.toLowerCase() !== "auto" ? closestGeminiAspectRatio(ratio) : undefined;
    const imageSize = resolveGeminiImageSize(dimensions);
    const image = { ...(aspectRatio ? { aspectRatio } : {}), ...(imageSize ? { imageSize } : {}) };
    return Object.keys(image).length ? { imageConfig: image } : {};
}

function closestGeminiAspectRatio(value: string) {
    const ratio = parseImageRatio(value);
    const target = ratio.width / ratio.height;
    return GEMINI_SUPPORTED_RATIOS.reduce((best, item) => {
        const current = parseImageRatio(item);
        const bestRatio = parseImageRatio(best);
        return Math.abs(current.width / current.height - target) < Math.abs(bestRatio.width / bestRatio.height - target) ? item : best;
    });
}

/** Gemini takes the resolution tier and the ratio separately; the tier comes from the size presets. */
function resolveGeminiImageSize(dimensions: { width: number; height: number } | null) {
    if (!dimensions) return undefined;
    const size = `${dimensions.width}x${dimensions.height}`;
    const scale = Object.keys(imageSizePresets).find((key) => Object.values(imageSizePresets[key]).includes(size));
    if (scale) return scale.toUpperCase();
    const edge = Math.max(dimensions.width, dimensions.height);
    if (edge <= 768) return "512";
    if (edge <= 1536) return "1K";
    if (edge <= 3072) return "2K";
    return "4K";
}

function resolveImageSource(item: Record<string, unknown>, format: string) {
    if (typeof item.b64_json === "string" && item.b64_json) {
        return `data:${imageMimeTypeForFormat(format)};base64,${item.b64_json}`;
    }
    if (typeof item.url === "string" && item.url) {
        return item.url;
    }
    return null;
}

function parseImagePayload(payload: ImageApiResponse, format = "png") {
    if (typeof payload.code === "number" && payload.code !== 0) {
        throw new Error(payload.msg || "请求失败");
    }
    // Support data, images, and results response fields used by different APIs.
    const imageList = payload.data
        || (payload as Record<string, unknown>).images as Array<Record<string, unknown>> | undefined
        || (payload as Record<string, unknown>).results as Array<Record<string, unknown>> | undefined
        || [];
    const images = imageList
        .map((item) => resolveImageSource(item, format))
        .filter((value): value is string => Boolean(value))
        .map((dataUrl) => ({ id: nanoid(), dataUrl }));

    if (images.length === 0) {
        throw new Error("接口没有返回图片");
    }

    return images;
}

function readAxiosError(error: unknown, fallback: string) {
    if (axios.isCancel(error)) return apiText("requestCanceled");
    if (axios.isAxiosError<{ error?: { message?: string }; msg?: string; code?: number }>(error)) {
        if (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT") return apiText("imageTimeout");
        if (!error.response && error.code === "ERR_NETWORK") return apiText("requestFailed");
        const responseData = error.response?.data;
        return responseData?.msg || responseData?.error?.message || readStatusError(error.response?.status, fallback);
    }
    if (error instanceof DOMException && error.name === "AbortError") return "请求已取消";
    return error instanceof Error ? error.message : fallback;
}

function readStatusError(status: number | undefined, fallback: string) {
    if (status === 401 || status === 403) return "鉴权失败，请检查 API Key、套餐权限或模型权限";
    if (status === 429) return "请求被限流或额度不足，请稍后重试";
    return status ? `${fallback}：${status}` : fallback;
}

function withSystemPrompt(config: AiConfig, prompt: string) {
    const systemPrompt = config.systemPrompt.trim();
    return systemPrompt ? `${systemPrompt}\n\n${prompt}` : prompt;
}

function aiApiUrl(config: AiConfig, path: string) {
    return buildApiUrl(config.baseUrl, path);
}

function aiHeaders(config: AiConfig, contentType?: string) {
    return {
        Authorization: `Bearer ${config.apiKey}`,
        ...(contentType ? { "Content-Type": contentType } : {}),
    };
}

/** 请求维度的 Media API Key 指定头：值为正整数 API Key ID，只随同源 `/responses` 请求发送。 */
const MEDIA_API_KEY_ID_HEADER = "X-Media-Api-Key-Id";

/**
 * `/responses` 的请求头。同源（Media 会话代理）走 Cookie 鉴权，用 sameOriginHeaders：
 * apiKey 为空时不发送 Authorization，避免 aiHeaders 拼出只有空值的 `Bearer `。
 * selectedModel 传原始选中的模型值（可能带 `channel::` 前缀），判断口径与图片/视频一致。
 *
 * `apiKeyId` 只在同源分支生效：由 Media 代理按该 Key 转发本次请求，不改动全局会话 Key；
 * 直连上游时没有这个约定的头，带上反而可能被上游拒绝。
 */
function responseRequestHeaders(config: AiConfig, selectedModel: string, apiKeyId?: number) {
    if (!isSameOriginMediaConfig(config, selectedModel)) return { ...aiHeaders(config, "application/json"), Accept: "text/event-stream" };
    const headers: Record<string, string> = { ...sameOriginHeaders(config.apiKey), "Content-Type": "application/json", Accept: "text/event-stream" };
    if (Number.isSafeInteger(apiKeyId) && (apiKeyId as number) > 0) headers[MEDIA_API_KEY_ID_HEADER] = String(apiKeyId);
    return headers;
}

function geminiBaseUrl(config: Pick<AiConfig, "baseUrl">) {
    const normalizedBaseUrl = config.baseUrl.trim().replace(/\/+$/, "");
    const lowerBaseUrl = normalizedBaseUrl.toLowerCase();
    return lowerBaseUrl.endsWith("/v1") || lowerBaseUrl.endsWith("/v1beta") ? normalizedBaseUrl : `${normalizedBaseUrl}/v1beta`;
}

function geminiModelName(model: string) {
    return model.trim().replace(/^models\//, "");
}

function geminiApiUrl(config: Pick<AiConfig, "baseUrl" | "model">, action?: "generateContent" | "streamGenerateContent") {
    const baseUrl = geminiBaseUrl(config);
    if (!action) return withLocalProxy(`${baseUrl}/models`);
    return withLocalProxy(`${baseUrl}/models/${encodeURIComponent(geminiModelName(config.model))}:${action}`);
}

function geminiHeaders(config: Pick<AiConfig, "apiKey">) {
    return {
        "x-goog-api-key": config.apiKey,
        "Content-Type": "application/json",
    };
}

function withSystemMessage<T extends ResponseInputMessage>(config: AiConfig, messages: T[]): ResponseInputMessage[] {
    const systemPrompt = config.systemPrompt.trim();
    return systemPrompt ? [{ role: "system" as const, content: systemPrompt }, ...messages] : messages;
}

function toResponseInput(messages: ResponseInputMessage[]): ResponseInputItem[] {
    return messages.flatMap((message): ResponseInputItem[] => {
        if ("type" in message) return [message];
        if (message.role === "tool") return [{ type: "function_call_output", call_id: message.tool_call_id, output: message.content }];
        return [{ role: message.role, content: toResponseContent(message.content || "") }];
    });
}

function toResponseContent(content: ResponseMessageContent): string | ResponseInputContent[] {
    if (!Array.isArray(content)) return String(content || "");
    return content.map((item) => (item.type === "text" ? { type: "input_text" as const, text: item.text } : { type: "input_image" as const, image_url: item.image_url.url }));
}

function toResponseTool(tool: ResponseFunctionTool): ResponseApiToolDefinition {
    return {
        type: "function",
        name: tool.function.name,
        description: tool.function.description,
        parameters: tool.function.parameters,
        strict: tool.function.strict,
    };
}

function parseToolResponse(payload: ResponseApiPayload): ToolResponseResult {
    const output = payload.output || [];
    const content =
        payload.output_text ||
        output
            .flatMap((item) => (item.type === "message" ? item.content || [] : []))
            .map((item) => item.text || "")
            .join("");
    const toolCalls = output
        .filter((item): item is Extract<ResponseApiOutputItem, { type?: "function_call" }> => item.type === "function_call")
        .map((item) => ({
            id: item.call_id || item.id || "",
            type: "function" as const,
            function: { name: item.name || "", arguments: item.arguments || "{}" },
        }))
        .filter((item) => item.id && item.function.name);
    return { content, toolCalls };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function responseErrorMessage(value: unknown) {
    if (!isRecord(value)) return "";
    const error = isRecord(value.error) ? value.error : undefined;
    const response = isRecord(value.response) ? value.response : undefined;
    const responseError = response && isRecord(response.error) ? response.error : undefined;
    return stringValue(value.msg) || stringValue(error?.message) || stringValue(responseError?.message);
}

function stringValue(value: unknown) {
    return typeof value === "string" ? value : "";
}

function validateResponsePayload(payload: ResponseApiPayload) {
    if (typeof payload.code === "number" && payload.code !== 0) throw new Error(payload.msg || "请求失败");
    if (payload.error?.message) throw new Error(payload.error.message);
}

function validateGeminiPayload(payload: GeminiPayload) {
    if (payload.error?.message) throw new Error(payload.error.message);
    if (payload.promptFeedback?.blockReason) throw new Error(`Gemini 拒绝了本次请求：${payload.promptFeedback.blockReason}`);
}

async function readFetchError(response: Response, fallback: string) {
    const text = await response.text();
    if (!text) return readStatusError(response.status, fallback);
    try {
        return responseErrorMessage(JSON.parse(text)) || readStatusError(response.status, fallback);
    } catch {
        return text.slice(0, 300) || readStatusError(response.status, fallback);
    }
}

function consumeResponseStreamBlock(block: string, state: ResponseStreamState, onDelta?: (text: string) => void) {
    const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n")
        .trim();
    if (!data || data === "[DONE]") return;
    const event = JSON.parse(data) as Record<string, unknown>;
    const type = stringValue(event.type);
    const errorMessage = responseErrorMessage(event);
    if (errorMessage) state.error = errorMessage;
    if (type === "response.output_text.delta" && typeof event.delta === "string") {
        state.text += event.delta;
        onDelta?.(state.text);
    }
    if (type === "response.output_text.done" && !state.text && typeof event.text === "string") {
        state.text = event.text;
        onDelta?.(state.text);
    }
    if (type === "response.completed" && isRecord(event.response)) {
        state.payload = event.response as ResponseApiPayload;
    } else if (Array.isArray(event.output)) {
        state.payload = event as ResponseApiPayload;
    }
}

function consumeResponseStreamText(state: ResponseStreamState, text: string, onDelta?: (text: string) => void, flush = false) {
    state.buffer += text;
    for (;;) {
        const match = state.buffer.match(/\r?\n\r?\n/);
        if (!match) break;
        const index = match.index ?? 0;
        consumeResponseStreamBlock(state.buffer.slice(0, index), state, onDelta);
        state.buffer = state.buffer.slice(index + match[0].length);
    }
    if (flush && state.buffer.trim()) {
        consumeResponseStreamBlock(state.buffer, state, onDelta);
        state.buffer = "";
    }
}

async function requestStreamingResponse(config: AiConfig, selectedModel: string, body: Record<string, unknown>, onDelta?: (text: string) => void, options?: RequestOptions): Promise<ToolResponseResult> {
    const response = await fetch(aiApiUrl(config, "/responses"), {
        method: "POST",
        headers: responseRequestHeaders(config, selectedModel, options?.apiKeyId),
        body: JSON.stringify({ ...body, stream: true }),
        signal: options?.signal,
    });
    if (!response.ok) throw new Error(await readFetchError(response, "请求失败"));
    if (!response.body) {
        const payload = (await response.json()) as ResponseApiPayload;
        validateResponsePayload(payload);
        return parseToolResponse(payload);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const state: ResponseStreamState = { buffer: "", text: "" };
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        consumeResponseStreamText(state, decoder.decode(value, { stream: true }), onDelta);
        if (state.error) throw new Error(state.error);
    }
    consumeResponseStreamText(state, decoder.decode(), onDelta, true);
    if (state.error) throw new Error(state.error);
    if (!state.payload) return { content: state.text, toolCalls: [] };
    validateResponsePayload(state.payload);
    const result = parseToolResponse(state.payload);
    return { ...result, content: state.text || result.content };
}

function toGeminiBody(config: AiConfig, messages: ResponseInputMessage[], extra?: Record<string, unknown>) {
    const systemText = [config.systemPrompt.trim(), ...messages.flatMap((message) => (!("type" in message) && message.role === "system" ? [geminiTextContent(message.content)] : []))].filter(Boolean).join("\n\n");
    const contents = toGeminiContents(messages.filter((message) => ("type" in message ? true : message.role !== "system")));
    return {
        contents,
        ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
        ...extra,
    };
}

function toGeminiContents(messages: ResponseInputMessage[]): GeminiContent[] {
    const callNameById = new Map<string, string>();
    return messages.flatMap((message): GeminiContent[] => {
        if ("type" in message) {
            callNameById.set(message.call_id, message.name);
            return [{ role: "model", parts: [{ functionCall: { id: message.call_id, name: message.name, args: jsonObject(message.arguments) }, ...(message.thoughtSignature ? { thoughtSignature: message.thoughtSignature } : {}) }] }];
        }
        if (message.role === "tool") {
            const name = callNameById.get(message.tool_call_id) || "tool_result";
            return [{ role: "user", parts: [{ functionResponse: { id: message.tool_call_id, name, response: { result: jsonValue(message.content) } } }] }];
        }
        return [{ role: message.role === "assistant" ? "model" : "user", parts: toGeminiParts(message.content) }];
    });
}

function toGeminiParts(content: ResponseMessageContent): GeminiPart[] {
    if (!Array.isArray(content)) return [{ text: String(content || "") }];
    return content.map((item) => (item.type === "text" ? { text: item.text } : toGeminiImagePart(item.image_url.url)));
}

function toGeminiImagePart(url: string): GeminiPart {
    const match = url.match(/^data:([^;,]+);base64,(.+)$/);
    if (match) return { inlineData: { mimeType: match[1], data: match[2] } };
    return { fileData: { fileUri: url, mimeType: "image/png" } };
}

function geminiTextContent(content: ResponseMessageContent) {
    if (!Array.isArray(content)) return String(content || "");
    return content.map((item) => (item.type === "text" ? item.text : item.image_url.url)).join("\n");
}

function jsonObject(value: string): Record<string, unknown> {
    const parsed = jsonValue(value);
    return isRecord(parsed) ? parsed : {};
}

function jsonValue(value: string): unknown {
    try {
        return JSON.parse(value);
    } catch {
        return value;
    }
}

function toGeminiToolOptions(tools: ResponseFunctionTool[], toolChoice: ToolChoice) {
    if (!tools.length) return {};
    const functionDeclarations = tools.map((tool) => ({
        name: tool.function.name,
        description: tool.function.description,
        parameters: tool.function.parameters,
    }));
    const functionCallingConfig = typeof toolChoice === "object" ? { mode: "ANY", allowedFunctionNames: [toolChoice.name] } : { mode: toolChoice === "required" ? "ANY" : "AUTO" };
    return {
        tools: [{ functionDeclarations }],
        toolConfig: { functionCallingConfig },
    };
}

async function requestGeminiStreamingResponse(config: AiConfig, body: Record<string, unknown>, onDelta?: (text: string) => void, options?: RequestOptions): Promise<ToolResponseResult> {
    const response = await fetch(`${geminiApiUrl(config, "streamGenerateContent")}?alt=sse`, {
        method: "POST",
        headers: geminiHeaders(config),
        body: JSON.stringify(body),
        signal: options?.signal,
    });
    if (!response.ok) throw new Error(await readFetchError(response, "请求失败"));
    if (!response.body) {
        const payload = (await response.json()) as GeminiPayload;
        return parseGeminiToolResponse(payload);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const state: GeminiStreamState = { buffer: "", text: "", toolCalls: [] };
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        consumeGeminiStreamText(state, decoder.decode(value, { stream: true }), onDelta);
        if (state.error) throw new Error(state.error);
    }
    consumeGeminiStreamText(state, decoder.decode(), onDelta, true);
    if (state.error) throw new Error(state.error);
    return { content: state.text, toolCalls: state.toolCalls };
}

function consumeGeminiStreamText(state: GeminiStreamState, text: string, onDelta?: (text: string) => void, flush = false) {
    state.buffer += text;
    for (;;) {
        const match = state.buffer.match(/\r?\n\r?\n/);
        if (!match) break;
        const index = match.index ?? 0;
        consumeGeminiStreamBlock(state.buffer.slice(0, index), state, onDelta);
        state.buffer = state.buffer.slice(index + match[0].length);
    }
    if (flush && state.buffer.trim()) {
        consumeGeminiStreamBlock(state.buffer, state, onDelta);
        state.buffer = "";
    }
}

function consumeGeminiStreamBlock(block: string, state: GeminiStreamState, onDelta?: (text: string) => void) {
    const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n")
        .trim();
    if (!data || data === "[DONE]") return;
    const result = parseGeminiToolResponse(JSON.parse(data) as GeminiPayload);
    if (result.content) {
        state.text += result.content;
        onDelta?.(state.text);
    }
    state.toolCalls.push(...result.toolCalls);
}

function parseGeminiToolResponse(payload: GeminiPayload): ToolResponseResult {
    validateGeminiPayload(payload);
    const parts = payload.candidates?.flatMap((candidate) => candidate.content?.parts || []) || [];
    const content = parts.map((part) => part.text || "").join("");
    const toolCalls = parts
        .map((part) => part.functionCall)
        .filter((call): call is NonNullable<GeminiPart["functionCall"]> => Boolean(call?.name))
        .map((call) => {
            const part = parts.find((item) => item.functionCall === call);
            const thoughtSignature = part?.thoughtSignature || part?.thought_signature;
            return {
                id: call.id || nanoid(),
                type: "function" as const,
                function: { name: call.name || "", arguments: JSON.stringify(call.args || {}) },
                ...(thoughtSignature ? { thoughtSignature } : {}),
            };
        });
    return { content, toolCalls };
}

async function requestGeminiImages(config: AiConfig, prompt: string, references: ReferenceImage[], count: number, options?: RequestOptions) {
    const requests = Array.from({ length: count }, () => requestGeminiImagesOnce(config, prompt, references, options));
    return (await Promise.all(requests)).flat();
}

async function requestGeminiImagesOnce(config: AiConfig, prompt: string, references: ReferenceImage[], options?: RequestOptions) {
    const parts: GeminiPart[] = [{ text: prompt }];
    for (const image of references) {
        parts.push(toGeminiImagePart(await imageToDataUrl(image)));
    }
    const response = await axios.post<GeminiPayload>(
        geminiApiUrl(config, "generateContent"),
        {
            ...toGeminiBody(config, [{ role: "user", content: prompt }], { generationConfig: { responseModalities: ["TEXT", "IMAGE"], ...resolveGeminiImageConfig(config) } }),
            contents: [{ role: "user", parts }],
        },
        { headers: geminiHeaders(config), signal: options?.signal, timeout: IMAGE_REQUEST_TIMEOUT_MS },
    );
    return parseGeminiImagePayload(response.data);
}

function parseGeminiImagePayload(payload: GeminiPayload) {
    validateGeminiPayload(payload);
    const images =
        payload.candidates
            ?.flatMap((candidate) => candidate.content?.parts || [])
            .map((part) => {
                const inlineData = part.inlineData || (part.inline_data ? { mimeType: part.inline_data.mimeType || part.inline_data.mime_type, data: part.inline_data.data } : undefined);
                if (inlineData?.data) return `data:${inlineData.mimeType || "image/png"};base64,${inlineData.data}`;
                return part.fileData?.fileUri || null;
            })
            .filter((value): value is string => Boolean(value))
            .map((dataUrl) => ({ id: nanoid(), dataUrl })) || [];
    if (!images.length) throw new Error("Gemini 接口没有返回图片");
    return images;
}

function resolveImage26Request(config: AiConfig, model: string) {
    const mediaModels = useConfigStore.getState().mediaModels?.image ?? [];
    const advanced = supportsImage26(model, mediaModels);
    return {
        advanced,
        includeComplexity: advanced || supportsImageComplexity(model, mediaModels),
        format: advanced ? normalizeImageOutputFormat(config.imageFormat) : ("png" as ImageOutputFormat),
        complexity: normalizeImageComplexity(config.imageComplexity),
    };
}

function image26RequestFields(config: AiConfig, request: ReturnType<typeof resolveImage26Request>, includeComplexity = false) {
    return {
        ...(includeComplexity && request.complexity ? { complexity: request.complexity } : {}),
        output_format: request.format,
        ...(request.format === "gif" ? { frame_count: normalizeImageFrameCount(config.imageFrameCount), frame_duration_ms: normalizeImageFrameDurationMs(config.imageFrameDurationMs) } : {}),
        ...(request.format === "svg" ? { svg: { model: normalizeImageSvgModel(config.imageSvgModel) } } : {}),
    };
}

function image26FormFields(config: AiConfig, request: ReturnType<typeof resolveImage26Request>, includeComplexity = false) {
    const fields: Record<string, string> = { output_format: request.format };
    if (includeComplexity && request.complexity) fields.complexity = request.complexity;
    if (request.format === "gif") {
        fields.frame_count = String(normalizeImageFrameCount(config.imageFrameCount));
        fields.frame_duration_ms = String(normalizeImageFrameDurationMs(config.imageFrameDurationMs));
    }
    return fields;
}

export async function requestGeneration(config: AiConfig, prompt: string, options?: ImageTaskRequestOptions) {
    const selectedModel = config.model || config.imageModel;
    const requestConfig = resolveModelRequestConfig(config, selectedModel);
    const image26 = resolveImage26Request(config, requestConfig.model);
    const n = image26.format === "svg" ? 1 : Math.max(1, Math.min(15, Math.floor(Math.abs(Number(config.count)) || 1)));
    const quality = image26.complexity || undefined;
    const requestSize = image26.format === "gif" ? "512x512" : resolveRequestSize(config.size);
    const background = normalizeBackground(config.background);
    const script = resolveModelScript(config, selectedModel);
    if (script) {
        const channel = resolveModelChannel(config, selectedModel);
        try {
            const result = await runModelPlugin({
                capability: "image",
                script,
                config: { ...requestConfig, baseUrl: channel.baseUrl },
                prompt: withSystemPrompt(requestConfig, prompt),
                images: [],
                params: { size: requestSize, resolution: inferMediaScale(config.size), quality, count: n, ...(background ? { background } : {}) },
                signal: options?.signal,
            });
            return normalizePluginImages(result).map((dataUrl) => ({ id: nanoid(), dataUrl }));
        } catch (error) {
            throw new Error(readAxiosError(error, "请求失败"));
        }
    }
    if (requestConfig.apiFormat === "gemini") {
        try {
            return await requestGeminiImages(requestConfig, prompt, [], n, options);
        } catch (error) {
            throw new Error(readAxiosError(error, apiText("requestFailed")));
        }
    }
    if (!isSameOriginMediaConfig(requestConfig, selectedModel)) {
        try {
            const response = await axios.post<ImageApiResponse>(
                aiApiUrl(requestConfig, "/images/generations"),
                {
                    model: requestConfig.model,
                    prompt: withSystemPrompt(requestConfig, prompt),
                    n,
                    ...(quality ? { quality } : {}),
                    ...(requestSize ? { size: requestSize } : {}),
                    ...(background ? { background } : {}),
                    ...(/gpt-image/.test(requestConfig.model) ? {} : { response_format: "b64_json" }),
                    ...image26RequestFields(config, image26, image26.advanced),
                },
                { headers: aiHeaders(requestConfig, "application/json"), signal: options?.signal, timeout: IMAGE_REQUEST_TIMEOUT_MS },
            );
            return parseImagePayload(response.data, image26.format);
        } catch (error) {
            throw new Error(readAxiosError(error, apiText("requestFailed")));
        }
    }
    try {
        await ensureImageModelAvailable(requestConfig.model, requestConfig);
        const model = modelOptionName(requestConfig.model);
        const task = await submitImageTask(
            requestConfig,
            {
                model,
                model_display_name: model,
                prompt: withSystemPrompt(requestConfig, prompt),
                n,
                ...(quality ? { quality } : {}),
                ...(requestSize ? { size: requestSize } : {}),
                ...image26RequestFields(config, image26, image26.includeComplexity),
            },
            options,
        );
        return await waitForImageTask(task, requestConfig.apiKey, options, image26.format);
    } catch (error) {
        throw new Error(readAxiosError(error, "请求失败"));
    }
}

async function submitImageEditTask(config: AiConfig, fields: Record<string, string>, inputImages: Blob[], mask: Blob | undefined, options?: ImageTaskRequestOptions) {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.append(key, value);
    inputImages.forEach((image, index) => form.append("image[]", image, `input-${index + 1}.${image.type === "image/jpeg" ? "jpg" : image.type === "image/webp" ? "webp" : "png"}`));
    if (mask) form.append("mask", mask, `mask.${mask.type === "image/jpeg" ? "jpg" : mask.type === "image/webp" ? "webp" : "png"}`);
    const response = await axios.post<ImageTask>(IMAGE_EDIT_ASYNC_PATH, form, { headers: sameOriginHeaders(config.apiKey), signal: options?.signal, withCredentials: true });
    return response.data;
}

export async function prepareImageEditReferences(references: ReferenceImage[]) {
    const dataUrls: string[] = [];
    for (const [index, reference] of references.entries()) {
        try {
            dataUrls.push(await imageToDataUrl(reference));
        } catch (error) {
            const indexedError = error instanceof Error ? error : new Error("读取图片失败");
            Object.assign(indexedError, { referenceIndex: index });
            throw indexedError;
        }
    }
    const prepared = references.map((reference, index) => ({
        ...reference,
        type: dataUrls[index].slice(5, dataUrls[index].indexOf(";")),
        dataUrl: dataUrls[index],
        url: undefined,
        storageKey: undefined,
    }));
    preparedImageEditReferenceDataUrls.set(prepared, dataUrls);
    preparedImageEditReferenceBlobs.set(prepared, dataUrls.map(dataUrlToBlob));
    return prepared;
}

export async function requestEdit(config: AiConfig, prompt: string, references: ReferenceImage[], mask?: ReferenceImage, options?: ImageTaskRequestOptions) {
    const selectedModel = config.model || config.imageModel;
    const requestConfig = resolveModelRequestConfig(config, selectedModel);
    const image26 = resolveImage26Request(config, requestConfig.model);
    if (image26.format === "svg") throw new Error(apiText("imageSvgEditUnsupported"));
    const n = Math.max(1, Math.min(15, Math.floor(Math.abs(Number(config.count)) || 1)));
    const requestPrompt = buildImageReferencePromptText(prompt, references);
    const quality = image26.complexity || undefined;
    const requestSize = image26.format === "gif" ? "512x512" : resolveRequestSize(config.size);
    const background = normalizeBackground(config.background);
    const script = resolveModelScript(config, selectedModel);
    if (script) {
        const channel = resolveModelChannel(config, selectedModel);
        try {
            const images = await Promise.all(references.map((image) => imageToDataUrl(image)));
            const result = await runModelPlugin({
                capability: "image",
                script,
                config: { ...requestConfig, baseUrl: channel.baseUrl },
                prompt: withSystemPrompt(requestConfig, requestPrompt),
                images,
                params: { size: requestSize, resolution: inferMediaScale(config.size), quality, count: n, ...(background ? { background } : {}) },
                signal: options?.signal,
            });
            return normalizePluginImages(result).map((dataUrl) => ({ id: nanoid(), dataUrl }));
        } catch (error) {
            throw new Error(readAxiosError(error, "请求失败"));
        }
    }
    if (requestConfig.apiFormat === "gemini") {
        try {
            return await requestGeminiImages(requestConfig, requestPrompt, references, n, options);
        } catch (error) {
            throw new Error(readAxiosError(error, apiText("requestFailed")));
        }
    }
    if (!isSameOriginMediaConfig(requestConfig, selectedModel)) {
        const formData = new FormData();
        formData.set("model", requestConfig.model);
        formData.set("prompt", withSystemPrompt(requestConfig, requestPrompt));
        formData.set("n", String(n));
        if (!/gpt-image/.test(requestConfig.model)) formData.set("response_format", "b64_json");
        formData.set("output_format", image26.format);
        if (image26.advanced && image26.complexity) formData.set("complexity", image26.complexity);
        if (image26.format === "gif") {
            formData.set("frame_count", String(normalizeImageFrameCount(config.imageFrameCount)));
            formData.set("frame_duration_ms", String(normalizeImageFrameDurationMs(config.imageFrameDurationMs)));
        }
        if (quality) formData.set("quality", quality);
        if (requestSize) formData.set("size", requestSize);
        if (background) formData.set("background", background);
        const files = await Promise.all(references.map(async (image) => dataUrlToFile({ ...image, dataUrl: await imageToDataUrl(image, options) })));
        const imageField = files.length > 1 ? "image[]" : "image";
        files.forEach((file) => formData.append(imageField, file));
        if (mask) formData.set("mask", dataUrlToFile({ ...mask, dataUrl: await imageToDataUrl(mask, options) }));
        try {
            const response = await axios.post<ImageApiResponse>(aiApiUrl(requestConfig, "/images/edits"), formData, { headers: aiHeaders(requestConfig), signal: options?.signal, timeout: IMAGE_REQUEST_TIMEOUT_MS });
            return parseImagePayload(response.data, image26.format);
        } catch (error) {
            throw new Error(readAxiosError(error, apiText("requestFailed")));
        }
    }
    try {
        await ensureImageModelAvailable(requestConfig.model, requestConfig);
        const model = modelOptionName(requestConfig.model);
        const inputDataUrls = preparedImageEditReferenceDataUrls.get(references) || (await Promise.all(references.map((image) => imageToDataUrl(image))));
        const inputImages = preparedImageEditReferenceBlobs.get(references) || inputDataUrls.map(dataUrlToBlob);
        const maskImage = mask ? dataUrlToBlob(await imageToDataUrl(mask)) : undefined;
        const task = await submitImageEditTask(
            requestConfig,
            {
                model,
                model_display_name: model,
                prompt: withSystemPrompt(requestConfig, requestPrompt),
                ...(quality ? { quality } : {}),
                ...(requestSize ? { size: requestSize } : {}),
                ...image26FormFields(config, image26, image26.includeComplexity),
                n: String(n),
            },
            inputImages,
            maskImage,
            options,
        );
        return await waitForImageTask(task, requestConfig.apiKey, options, image26.format);
    } catch (error) {
        throw new Error(readAxiosError(error, "请求失败"));
    }
}

function isSameOriginMediaConfig(config: Pick<AiConfig, "baseUrl">, selectedModel: string) {
    if (selectedModel.startsWith("default::")) return true;
    try {
        return new URL(config.baseUrl, window.location.origin).origin === window.location.origin;
    } catch {
        return false;
    }
}

export async function requestImageQuestion(config: AiConfig, messages: AiTextMessage[], onDelta: (text: string) => void, options?: RequestOptions) {
    const selectedModel = config.model || config.textModel;
    const requestConfig = resolveModelRequestConfig(config, selectedModel);
    const script = resolveModelScript(config, selectedModel);
    try {
        if (script) {
            const channel = resolveModelChannel(config, selectedModel);
            const answer = await runModelPlugin<string>({ capability: "text", script, config: { ...requestConfig, baseUrl: channel.baseUrl }, messages: withSystemMessage(requestConfig, messages), signal: options?.signal, onDelta });
            if (answer) onDelta(answer);
            return answer || "没有返回内容";
        }
        if (requestConfig.apiFormat === "gemini") {
            const answer = (await requestGeminiStreamingResponse(requestConfig, toGeminiBody(requestConfig, messages), onDelta, options)).content || "没有返回内容";
            if (answer === "没有返回内容") onDelta(answer);
            return answer;
        }
        const answer =
            (
                await requestStreamingResponse(
                    requestConfig,
                    selectedModel,
                    {
                        model: requestConfig.model,
                        input: toResponseInput(withSystemMessage(requestConfig, messages)),
                    },
                    onDelta,
                    options,
                )
            ).content || "没有返回内容";
        if (answer === "没有返回内容") onDelta(answer);
        return answer;
    } catch (error) {
        throw new Error(readAxiosError(error, "请求失败"));
    }
}

export async function fetchImageModels(config: Pick<AiConfig, "baseUrl" | "apiKey" | "apiFormat">) {
    try {
    const response = await axios.get<unknown>("/v1/models", { headers: sameOriginHeaders(config.apiKey), params: { media_type: "image" }, withCredentials: true });
        if (!isRecord(response.data) || response.data.object !== "list" || !Array.isArray(response.data.data)) throw new Error("模型接口返回格式无效");
        imageModelAvailability.clear();
        for (const raw of response.data.data) {
            if (!isRecord(raw)) continue;
            const item: Record<string, unknown> = raw;
            const model = typeof item.id === "string" ? item.id.trim() : "";
            if (model) imageModelAvailability.add(model);
        }
        return Array.from(imageModelAvailability).sort((a, b) => a.localeCompare(b));
    } catch (error) {
        throw new Error(readAxiosError(error, "读取模型失败"));
    }
}

export async function fetchChannelModels(channel: ModelChannel) {
    if (channel.apiFormat === "gemini") return fetchGeminiChannelModels(channel);
    return fetchImageModels({ baseUrl: channel.baseUrl, apiKey: channel.apiKey, apiFormat: channel.apiFormat });
}

async function fetchGeminiChannelModels(channel: ModelChannel) {
    try {
        const response = await axios.get<GeminiPayload>(geminiApiUrl({ baseUrl: channel.baseUrl, model: "" }), { headers: geminiHeaders({ apiKey: channel.apiKey }), withCredentials: true });
        const models = response.data?.models
            ?.map((item) => geminiModelName(item.name || ""))
            .filter(Boolean)
            .sort((a, b) => a.localeCompare(b)) || [];
        if (!models.length) throw new Error("Gemini 模型接口返回格式无效");
        return Array.from(new Set(models));
    } catch (error) {
        throw new Error(readAxiosError(error, "读取 Gemini 模型失败"));
    }
}

const defaultGeminiConfig: Pick<AiConfig, "baseUrl" | "apiKey" | "apiFormat" | "model" | "systemPrompt"> = {
    baseUrl: "https://generativelanguage.googleapis.com",
    apiKey: "",
    apiFormat: "gemini",
    model: "",
    systemPrompt: "",
};
