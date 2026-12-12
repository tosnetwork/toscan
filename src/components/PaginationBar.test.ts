import { expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import PaginationBar from "./PaginationBar.vue";

type Props = { total: number; offset: number; rows?: number; totalIsLowerBound?: boolean; nextCursor?: string | null };
const range = (props: Props) => {
  const bar = mount(PaginationBar, { props: { limit: 50, complete: true, cursorMode: true, ...props } });
  const text = bar.find("p span").text();
  const next = bar.find('button[aria-label="Next page"]').attributes("disabled") === undefined;
  bar.unmount();
  return { text, next };
};

it("counts a page past a lower-bound total from the rows it shows, and keeps going by cursor", () => {
  // A busy account counted only up to the paging limit, 200 pages in.
  expect(range({ total: 10_000, totalIsLowerBound: true, offset: 10_000, rows: 50, nextCursor: "c" }))
    .toEqual({ text: "10001–10050 of 10,050+", next: true });
  expect(range({ total: 10_000, totalIsLowerBound: true, offset: 0, rows: 50, nextCursor: "c" }))
    .toEqual({ text: "1–50 of 10,000+", next: true });
  // An exact total reads as before, including a short last page.
  expect(range({ total: 120, offset: 100, rows: 20, nextCursor: null })).toEqual({ text: "101–120 of 120", next: false });
  expect(range({ total: 120, offset: 50 })).toEqual({ text: "51–100 of 120", next: false });
});
