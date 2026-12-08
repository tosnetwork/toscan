import { expect, it } from "vitest";
import { initialLocale } from "./index";

it("starts in English whatever the browser language, and keeps a language the visitor picked", () => {
  expect(initialLocale(null)).toBe("en");
  expect(initialLocale("ja")).toBe("ja");
  expect(initialLocale("zh-CN")).toBe("zh-CN");
  expect(initialLocale("fr")).toBe("en");
  expect(initialLocale("")).toBe("en");
});
