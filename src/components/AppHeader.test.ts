import { expect, it, vi } from "vitest";

// The theme composable reads the colour-scheme preference when imported.
vi.hoisted(() => {
  Object.defineProperty(window, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }) });
});
import { flushPromises, mount } from "@vue/test-utils";
import { createMemoryHistory, createRouter } from "vue-router";
import AppHeader from "./AppHeader.vue";

const Page = { template: "<div />" };



it("shows the header search only once the route is known and is not the home page", async () => {
  let release!: () => void;
  const pending = new Promise<typeof Page>((resolve) => { release = () => resolve(Page); });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", name: "home", component: () => pending },
      { path: "/blocks", name: "blocks", component: Page },
    ],
  });
  void router.push("/");
  const wrapper = mount(AppHeader, { global: { plugins: [router], stubs: { GlobalSearch: { template: "<form data-search />" } } } });
  await flushPromises();
  // The home page's code is still loading: the route is not known yet.
  expect(wrapper.find(".header-search").exists()).toBe(false);
  await wrapper.get("button[aria-label='Toggle navigation']").trigger("click");
  expect(wrapper.find(".mobile-panel").exists()).toBe(true);
  expect(wrapper.find(".mobile-panel [data-search]").exists()).toBe(false);
  release();
  await flushPromises();
  expect(router.currentRoute.value.name).toBe("home");
  expect(wrapper.find(".header-search").exists()).toBe(false);
  await router.push("/blocks");
  await flushPromises();
  expect(wrapper.find(".header-search").exists()).toBe(true);
  wrapper.unmount();
});
