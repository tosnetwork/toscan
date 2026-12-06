import { mount, RouterLinkStub } from "@vue/test-utils";
import { expect, it } from "vitest";
import BlockRows from "./BlockRows.vue";
import type { BlockSummary } from "@/api/types";

const block = (workchain: number, seqno: number): BlockSummary => ({
  workchain, shard: "-9223372036854775808", seqno, root_hash: "ab".repeat(32), file_hash: "cd".repeat(32),
  time: 1796515552, txCount: 1, incomplete: false, keyBlock: false,
} as BlockSummary);

it("labels each block by its workchain", () => {
  const wrapper = mount(BlockRows, {
    props: { blocks: [block(-1, 189962), block(0, 214975), block(7, 3)] },
    global: { stubs: { RouterLink: RouterLinkStub } },
  });
  const labels = wrapper.findAll(".row-primary small").map((label) => label.text());
  expect(labels).toEqual(["Masterchain block", "Basechain block", "Workchain 7 block"]);
});
