import { afterEach, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";

const api = vi.hoisted(() => ({ search: vi.fn(), suggest: vi.fn(), replace: vi.fn() }));
vi.mock("vue-router", () => ({
  useRoute: () => ({ query: { q: "XT" } }),
  useRouter: () => ({ replace: api.replace }),
}));
vi.mock("@/api/explorer", () => ({ searchExplorer: api.search, getSearchSuggestions: api.suggest }));
import SearchView from "./SearchView.vue";

afterEach(() => { vi.clearAllMocks(); });

const render = async () => {
  const wrapper = mount(SearchView, { global: { stubs: { GlobalSearch: true, RouterLink: { props: ["to"], template: "<a :href=\"to\"><slot /></a>" } } } });
  await flushPromises();
  await flushPromises();
  return wrapper;
};

it("offers prefix matches when nothing matches exactly", async () => {
  api.search.mockResolvedValue(null);
  api.suggest.mockResolvedValue([
    { kind: "asset", title: "Explorer Test Token Alpha (XTA)", subtitle: "token", value: "0:aa", route: "/token/0:aa" },
    { kind: "asset", title: "Explorer Test Token Beta (XTB)", subtitle: "token", value: "0:bb", route: "/token/0:bb" },
  ]);
  const wrapper = await render();
  expect(api.suggest).toHaveBeenCalledWith("XT", 10);
  expect(wrapper.find("h1").text()).toBe("Possible matches");
  expect(wrapper.findAll(".search-candidates a").map((link) => link.attributes("href"))).toEqual(["/token/0:aa", "/token/0:bb"]);
  expect(wrapper.text()).toContain("Explorer Test Token Alpha (XTA)");
  expect(api.replace).not.toHaveBeenCalled();
  wrapper.unmount();
});

it("says nothing was found when there are no matches, or suggestions fail", async () => {
  api.search.mockResolvedValue(null);
  api.suggest.mockResolvedValue([]);
  let wrapper = await render();
  expect(wrapper.find("h1").text()).toBe("No indexed result");
  wrapper.unmount();
  api.suggest.mockRejectedValue(new Error("down"));
  wrapper = await render();
  expect(wrapper.find("h1").text()).toBe("No indexed result");
  wrapper.unmount();
});

it("goes straight to an exact hit without asking for suggestions", async () => {
  api.search.mockResolvedValue({ kind: "asset", result: { address: "0:aa" } });
  const wrapper = await render();
  expect(api.replace).toHaveBeenCalledWith({ name: "token", params: { address: "0:aa" } });
  expect(api.suggest).not.toHaveBeenCalled();
  wrapper.unmount();
});
