import { expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import LoadState from "./LoadState.vue";

it("shows a page's own empty title alone, and the generic line only without one", () => {
  const own = mount(LoadState, { props: { loading: false, empty: true, emptyTitle: "No assets discovered yet" }, global: { stubs: { RouterLink: true } } });
  expect(own.text()).toBe("No assets discovered yet");
  own.unmount();
  const generic = mount(LoadState, { props: { loading: false, empty: true }, global: { stubs: { RouterLink: true } } });
  expect(generic.text()).toContain("Nothing here yet");
  expect(generic.text()).toContain("No indexed records match this view.");
  generic.unmount();
});
