import { afterEach, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";

const api = vi.hoisted(() => ({ getTransaction: vi.fn() }));
vi.mock("@/api/explorer", () => ({ getTransaction: api.getTransaction }));
vi.mock("vue-router", () => ({ useRoute: () => ({ params: { account: "-1:aa", lt: "537321000001", hash: "h" } }) }));

import TransactionDetailView from "./TransactionDetailView.vue";

afterEach(() => { api.getTransaction.mockReset(); });

it("shows the exact fee and message values a transaction recorded", async () => {
  // Values from a live transaction: the fee must not be shortened to 0.0245 or 0.0007.
  api.getTransaction.mockResolvedValue({
    account: "-1:aa", lt: "537321000001", hash: "h", time: 1796719457, block: null,
    raw: {
      transaction_type: "ordinary", fee: "24595018", aborted: false,
      in_msg: { hash: "m1", kind: "internal", value: "767000" },
      out_msgs: [{ hash: "m2", kind: "internal", value: "1" }],
    },
  });
  const wrapper = mount(TransactionDetailView, { global: { stubs: { RouterLink: { template: "<a><slot /></a>" }, LoadState: { template: "<div><slot /></div>" }, PageHeading: true, CopyButton: true, AppIcon: true } } });
  await flushPromises();
  const text = wrapper.text();
  expect(text).toContain("Total fee0.024595018 TOS");
  expect(text).toContain("Value0.000767 TOS");
  expect(text).toContain("internal · 0.000000001 TOS");
  wrapper.unmount();
});
