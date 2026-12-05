import { afterEach, expect, it, vi } from "vitest";
import { getContractIndexProgress, getExplorerStatus } from "./explorer";
import { HttpClient } from "./http";
import { TransportError } from "./jsonRpc";
import { runtime } from "@/stores/runtime";

afterEach(() => { vi.restoreAllMocks(); runtime.useLive(); });

it("never switches the explorer to preview data when the progress read fails", async () => {
  vi.spyOn(HttpClient.prototype, "get").mockRejectedValue(new TransportError("network down"));
  await expect(getContractIndexProgress()).rejects.toThrow("network down");
  expect(runtime.mode.value).toBe("live");
  // The general status read, by contrast, falls back to preview data.
  await getExplorerStatus();
  expect(runtime.mode.value).toBe("preview");
});

it("reads the progress from the status, and nothing in preview", async () => {
  vi.spyOn(HttpClient.prototype, "get").mockResolvedValue({ ok: true, result: { contract_index: { masterchain_indexed: 1, masterchain_head: 400, masterchain_lag: 399, observed_at: 2 } } });
  await expect(getContractIndexProgress()).resolves.toMatchObject({ masterchain_lag: 399 });
  runtime.usePreview("test");
  await expect(getContractIndexProgress()).resolves.toBeNull();
});
