import { afterEach, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createMemoryHistory, createRouter } from "vue-router";

const api = vi.hoisted(() => ({ search: vi.fn(), suggest: vi.fn() }));
vi.mock("@/api/explorer", () => ({ searchExplorerDetailed: api.search, getSearchSuggestions: api.suggest }));
import SearchView from "./SearchView.vue";

afterEach(() => { vi.clearAllMocks(); });

const asset = (byte: string, title: string) => ({ kind: "asset", title, subtitle: "token", value: `0:${byte}`, route: `/token/0:${byte}` });

async function render(q: string) {
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: "/search", name: "search", component: SearchView },
    { path: "/token/:address", name: "token", component: { template: "<p>token</p>" } },
  ] });
  await router.push({ name: "search", query: { q } });
  await router.isReady();
  const wrapper = mount({ template: "<router-view />" }, { global: { plugins: [router], stubs: { GlobalSearch: true } } });
  await flushPromises();
  return { wrapper, router };
}
const links = (wrapper: Awaited<ReturnType<typeof render>>["wrapper"]) => wrapper.findAll(".search-candidates a").map((link) => link.attributes("href"));

it("lists tokens sharing the exact symbol first, then prefix matches without duplicates", async () => {
  api.search.mockResolvedValue({ hit: null, candidates: [asset("aa", "Copy One (DUP)"), asset("bb", "Copy Two (DUP)")] });
  api.suggest.mockResolvedValue([asset("bb", "Copy Two (DUP)"), { kind: "domain", title: "dup1.tos", subtitle: "active", value: "0:dd", route: "/domain/dup1.tos" }]);
  const { wrapper } = await render("DUP");
  expect(wrapper.find("h1").text()).toBe("Possible matches");
  expect(links(wrapper)).toEqual(["/token/0:aa", "/token/0:bb", "/domain/dup1.tos"]);
  wrapper.unmount();
});

it("keeps exact candidates for a one-character symbol, which has no prefix suggestions", async () => {
  api.search.mockResolvedValue({ hit: null, candidates: [asset("aa", "One (X)"), asset("bb", "Two (X)")] });
  api.suggest.mockResolvedValue([]);
  const { wrapper } = await render("X");
  expect(links(wrapper)).toEqual(["/token/0:aa", "/token/0:bb"]);
  wrapper.unmount();
});

it("says nothing was found when there are no matches, or suggestions fail", async () => {
  api.search.mockResolvedValue({ hit: null, candidates: [] });
  api.suggest.mockRejectedValue(new Error("down"));
  const { wrapper } = await render("zz");
  expect(wrapper.find("h1").text()).toBe("No indexed result");
  wrapper.unmount();
});

it("goes straight to an exact hit without asking for suggestions", async () => {
  api.search.mockResolvedValue({ hit: { kind: "asset", result: { address: "0:aa" } }, candidates: [] });
  const { wrapper, router } = await render("XTA");
  await flushPromises();
  expect(router.currentRoute.value.fullPath).toBe("/token/0:aa");
  expect(api.suggest).not.toHaveBeenCalled();
  wrapper.unmount();
});

it("drops a reply to an earlier visit of the same query", async () => {
  api.search.mockResolvedValue({ hit: null, candidates: [] });
  const pending: ((value: unknown) => void)[] = [];
  api.suggest.mockImplementation(() => new Promise((resolve) => pending.push(resolve)));
  const { wrapper, router } = await render("AA");
  await router.push({ name: "search", query: { q: "BB" } }); await flushPromises();
  await router.push({ name: "search", query: { q: "AA" } }); await flushPromises();
  expect(pending).toHaveLength(3);
  pending[2]!([asset("cc", "current-AA")]); await flushPromises();
  pending[0]!([asset("00", "old-AA")]); await flushPromises();
  pending[1]!([asset("bb", "old-BB")]); await flushPromises();
  expect(links(wrapper)).toEqual(["/token/0:cc"]);
  wrapper.unmount();
  // A reply arriving after unmount changes nothing and does not throw.
});
