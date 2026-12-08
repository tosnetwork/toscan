import { afterEach, expect, it, vi } from "vitest";
import { initialLocale } from "./index";

afterEach(() => { vi.unstubAllGlobals(); });

it("starts in English whatever the browser language, and keeps a language the visitor picked", () => {
  for (const language of ["ja-JP", "zh-CN", "zh-TW", "fr-FR"]) {
    vi.stubGlobal("navigator", { language });
    expect(initialLocale(null), language).toBe("en");
  }
  expect(initialLocale("ja")).toBe("ja");
  expect(initialLocale("zh-CN")).toBe("zh-CN");
  expect(initialLocale("fr")).toBe("en");
  expect(initialLocale("")).toBe("en");
});
