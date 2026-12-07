import { afterEach, expect, it, vi } from "vitest";
import { getContractVerification } from "./explorer";
import { HttpClient } from "./http";
import { runtime } from "@/stores/runtime";

afterEach(() => { vi.restoreAllMocks(); runtime.useLive(); });

it("reads an address without an attestation as no verification, and keeps a found one", async () => {
  const get = vi.spyOn(HttpClient.prototype, "get").mockResolvedValue({ ok: true, result: null });
  await expect(getContractVerification(`0:${"ee".repeat(32)}`)).resolves.toBeNull();
  get.mockResolvedValue({ ok: true, result: { address: `0:${"dd".repeat(32)}`, compiler: "func" } });
  await expect(getContractVerification(`0:${"dd".repeat(32)}`)).resolves.toMatchObject({ compiler: "func" });
  expect(runtime.mode.value).toBe("live");
});
