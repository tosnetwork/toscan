import { describe, expect, it } from "vitest";
import { ExplorerFailure, HttpStatusError, failureKind, failureMessage, orNotFound, rememberFailure, rememberedFailureKind } from "./failure";
import { RpcError, TransportError } from "./jsonRpc";
import { isAddress, parseSeqno, requireHash } from "./identifiers";
import { resolveSearch } from "@/utils/search";

const typed = (reason: string, retryable: boolean) => ({ schema_version: 1, reason, retryable });

describe("failure classification", () => {
  it.each([
    [new HttpStatusError("search query is required", 400), "invalid"],
    [new HttpStatusError("URI too long", 414), "invalid"],
    [new HttpStatusError("message hash is not indexed", 404, true), "not_found"],
    [new HttpStatusError("The explorer data service refused this request (HTTP 404).", 404, false), "unavailable"],
    [new HttpStatusError("this key names more than one validator", 409, true), "invalid"],
    [new RpcError("Rate limit exceeded (per-IP)", -32005, typed("RATE_LIMITED", true)), "unavailable"],
    [new RpcError("pruned", -32004, typed("BLOCK_UNAVAILABLE", false)), "not_found"],
    [new HttpStatusError("query service unavailable", 500), "unavailable"],
    [new HttpStatusError("projection has not completed", 503), "unavailable"],
    [new RpcError("Invalid address", -32602, typed("INVALID_ARGUMENT", false)), "invalid"],
    [new RpcError("Smart contract is not a Token or NFT", -32006, typed("CONTRACT_KIND_UNSUPPORTED", false)), "not_found"],
    [new RpcError("upstream timeout", -32603, typed("UPSTREAM_UNAVAILABLE", true)), "unavailable"],
    [new TransportError("TOS RPC is unavailable"), "unavailable"],
    [new ExplorerFailure("bad", "invalid"), "invalid"],
    [new Error("anything else"), "unavailable"],
    ["not an error", "unavailable"],
  ])("classifies %s as %s", (error, kind) => {
    expect(failureKind(error)).toBe(kind);
  });

  it("does not trust an untyped error body as a reason", () => {
    expect(failureKind(new RpcError("x", -32603, { reason: "NOT_FOUND" }))).toBe("unavailable");
  });

  it("restates only not-found answers", async () => {
    await expect(orNotFound(Promise.reject(new HttpStatusError("contract is not indexed under this kind", 404, true)), "No Task is indexed here."))
      .rejects.toMatchObject({ message: "No Task is indexed here.", kind: "not_found" });
    const outage = new HttpStatusError("query service unavailable", 503);
    await expect(orNotFound(Promise.reject(outage), "unused")).rejects.toBe(outage);
    await expect(orNotFound(Promise.resolve(7), "unused")).resolves.toBe(7);
  });

  it("never shows node internals", () => {
    expect(failureMessage(new RpcError("Rate limit exceeded (per-IP)", -32005, typed("RATE_LIMITED", true)))).toMatch(/^The explorer is handling many requests/);
    expect(failureMessage(new RpcError("getTransactions: [Error : -400 : boom]", -32603, typed("INTERNAL_ERROR", false)))).toBe("The TOS node could not answer this request right now. This page retries automatically.");
    expect(failureMessage(new HttpStatusError("search query is required", 400, true))).toBe("search query is required");
  });

  it("falls back to an outage for a message seen with two kinds", () => {
    rememberFailure("shared text", "not_found");
    rememberFailure("shared text", "unavailable");
    expect(rememberedFailureKind("shared text")).toBe("unavailable");
  });

  it("remembers the kind a message was raised with, within a bound", () => {
    rememberFailure("first", "not_found");
    expect(rememberedFailureKind("first")).toBe("not_found");
    expect(rememberedFailureKind("never raised")).toBe("unavailable");
    for (let index = 0; index < 200; index += 1) rememberFailure(`filler ${index}`, "invalid");
    expect(rememberedFailureKind("first")).toBe("unavailable");
    expect(rememberedFailureKind("filler 199")).toBe("invalid");
  });
});

describe("identifier checks", () => {
  it("accepts raw and user-friendly addresses only", () => {
    expect(isAddress(`-1:${"ab".repeat(32)}`)).toBe(true);
    expect(isAddress(`0:${"AB".repeat(32)}`)).toBe(true);
    expect(isAddress("EQCD39VS5jcptHL8vMjEXrzGaRcCVYto7HUn4bpAOg8xqB2N")).toBe(true);
    for (const bad of ["", "-1:abcd", "' OR 1=1--", "<script>alert(1)</script>", "😀漢字", "a".repeat(5000), `-1:${"zz".repeat(32)}`]) {
      expect(isAddress(bad), bad.slice(0, 20)).toBe(false);
    }
  });

  it("bounds block numbers to the node's seqno range", () => {
    expect(parseSeqno("0")).toBe(0);
    expect(parseSeqno("2147483647")).toBe(2147483647);
    expect(parseSeqno("+5")).toBe(5);
    expect(parseSeqno("00000000001")).toBe(1);
    for (const bad of ["2147483648", "99999999999999999999999999", "-1", "1.5", "1e3", "abc", ""]) expect(parseSeqno(bad), bad).toBeNull();
  });

  it("accepts hex and base64 hashes", () => {
    expect(requireHash("ab".repeat(32))).toBe("ab".repeat(32));
    expect(requireHash(` ${"ab".repeat(32)} `)).toBe("ab".repeat(32));
    expect(requireHash("iuCAHpN8Ta8abrIPqXVzIDsfCliUmf2v4Y4aTs9TqWk=")).toBeTruthy();
    expect(requireHash("iuCAHpN8Ta8abrIPqXVzIDsfCliUmf2v4Y4aTs9TqWk")).toBeTruthy();
    expect(() => requireHash("ab")).toThrow(ExplorerFailure);
  });

  it("does not route an out-of-range number to a block page", () => {
    expect(resolveSearch("2147483647")).toMatchObject({ name: "block" });
    expect(resolveSearch("99999999999999999999999999")).toEqual({ name: "search", query: { q: "99999999999999999999999999" } });
  });
});
