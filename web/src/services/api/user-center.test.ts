import axios from "axios";
import { describe, expect, it, vi } from "vitest";

import { fetchPublicSettings } from "@/services/api/public-settings";
import { fetchProfile, usageLogTotalTokens } from "@/services/api/user-center";

vi.mock("axios", () => ({ default: { get: vi.fn() } }));

describe("媒体用户接口响应", () => {
    it("公开设置和用户中心拒绝返回 200 的画布页面", async () => {
        vi.mocked(axios.get).mockResolvedValue({ data: "<!doctype html><html></html>" });

        await expect(fetchPublicSettings()).rejects.toThrow();
        await expect(fetchProfile()).rejects.toThrow();
    });

    it("从 Sub2API 响应读取配置和本人余额", async () => {
        vi.mocked(axios.get)
            .mockResolvedValueOnce({ data: { code: 0, data: { registration_enabled: false } } })
            .mockResolvedValueOnce({ data: { code: 0, data: { id: 42, balance: 12 } } });

        await expect(fetchPublicSettings()).resolves.toMatchObject({ registrationEnabled: false });
        await expect(fetchProfile()).resolves.toMatchObject({ id: 42, balance: 12 });
    });

    it("拒绝返回 200 的错误设置 JSON", async () => {
        vi.mocked(axios.get).mockResolvedValueOnce({ data: { code: 502, message: "Gateway error" } });
        await expect(fetchPublicSettings()).rejects.toThrow();
    });
});

describe("usageLogTotalTokens", () => {
    it("sums input, output and both cache dimensions", () => {
        // 口径与 Sub2API 的 total_tokens 一致：不含缓存会让表格与统计卡互相矛盾。
        const log = { input_tokens: 100, output_tokens: 20, cache_creation_tokens: 30, cache_read_tokens: 7 };
        expect(usageLogTotalTokens(log)).toBe(157);
    });

    it("treats missing cache fields as zero", () => {
        // 用户端 DTO 的缓存字段是 omitempty，缺失时不能产生 NaN。
        const log = { input_tokens: 12, output_tokens: 3 };
        expect(usageLogTotalTokens(log)).toBe(15);
    });

    it("returns zero for an all-empty log", () => {
        expect(usageLogTotalTokens({ input_tokens: 0, output_tokens: 0 })).toBe(0);
    });
});
