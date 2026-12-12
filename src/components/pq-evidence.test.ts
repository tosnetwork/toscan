import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import fixture from "@/api/fixtures/pq-native.json";
const { signatures, account, downloadJson, getNetworkSecurity } = vi.hoisted(() => ({ signatures: vi.fn(), account: vi.fn(), downloadJson: vi.fn(), getNetworkSecurity: vi.fn() }));
vi.mock("@/api/explorer", () => ({ pqExplorer: { signatures, account }, getNetworkSecurity }));
vi.mock("@/utils/download", () => ({ downloadJson }));
import BlockFinality from "./BlockFinality.vue";
import AccountCryptography from "./AccountCryptography.vue";
import ProtocolSecurity from "./ProtocolSecurity.vue";
afterEach(() => { vi.clearAllMocks(); vi.useRealTimers(); });
describe("PQ evidence presentation", () => {
  it.each([[0x04, "Admitted", "Not admitted"], [0x02, "Not admitted", "Admitted"]])(
    "keeps CP49 mask %i tied to algorithm names and distinguishes verifier evidence",
    async (consensusAdmission, mldsa65, mldsa87) => {
      getNetworkSecurity.mockResolvedValue({
        block: fixture.signature.id, version: 17, globalId: 1, chainTime: 0,
        capabilities: "0", authPolicy: null, consensusAdmission, sizeLimits: { presence: "absent", value: null },
      });
      const wrapper = mount(ProtocolSecurity, { global: { stubs: { RouterLink: true } } });
      await flushPromises();
      const cells = (name: string) => wrapper.findAll("tbody tr").find((entry) => entry.text().includes(name))?.findAll("td");
      expect(cells("ML-DSA-65")?.map((cell) => cell.text()).slice(0, 2)).toEqual(["5", "ML-DSA-65"]);
      expect(cells("ML-DSA-65")?.[3]?.text()).toBe("17");
      expect(cells("ML-DSA-65")?.[4]?.text()).toBe("Build support unverified");
      expect(cells("ML-DSA-65")?.[5]?.text()).toBe(mldsa65);
      expect(cells("ML-DSA-87")?.[0]?.text()).toBe("6");
      expect(cells("ML-DSA-87")?.[5]?.text()).toBe(mldsa87);
      wrapper.unmount();
    },
  );

  it("loads metadata once, fetches proofs on demand and reuses an identical observation", async () => {
    signatures.mockResolvedValue(fixture.signature);
    const wrapper = mount(BlockFinality, { props: { block: fixture.signature.id } }); await flushPromises();
    expect(wrapper.text()).toContain("Node verified · anchored finality");
    expect(wrapper.text()).toContain(fixture.signature.signatures[0]!.validator_id);
    expect(signatures).toHaveBeenCalledTimes(1);
    expect(signatures).toHaveBeenLastCalledWith(fixture.signature.id);
    const button = wrapper.findAll("button").find((b) => b.text() === "Download finality proof")!;
    await button.trigger("click"); await flushPromises();
    expect(signatures).toHaveBeenLastCalledWith(fixture.signature.id, true);
    expect(downloadJson).toHaveBeenCalledTimes(1);
    await button.trigger("click"); await flushPromises();
    expect(signatures).toHaveBeenCalledTimes(2);
    wrapper.unmount();
  });
  it("shows the verified suites in a mixed block and labels each signer", async () => {
    const suite44 = fixture.signature.signatures[0]!;
    const wide = { ...suite44, validator_id: btoa("W".repeat(32)), algorithm_id: 6, signature: btoa("s".repeat(4627)) };
    const suite65 = { ...suite44, validator_id: btoa("M".repeat(32)), algorithm_id: 5, signature: btoa("s".repeat(3309)) };
    signatures.mockResolvedValue({ ...fixture.signature, signatures: [suite44, wide, suite65] });
    const wrapper = mount(BlockFinality, { props: { block: fixture.signature.id } }); await flushPromises();
    expect(wrapper.findAll("dd")[0]?.text()).toBe("ML-DSA-44, ML-DSA-65, ML-DSA-87");
    expect(wrapper.findAll("tbody tr").map((row) => row.findAll("td")[1]?.text())).toEqual(["ML-DSA-44", "ML-DSA-87", "ML-DSA-65"]);
    wrapper.unmount();
  });
  it("exposes native Quantum roles and never falls back to local decoding on failure", async () => {
    const auth = fixture.accounts.find((a) => a.code_family === "quantum_wallet_v4")!;
    account.mockResolvedValue(auth);
    const wrapper = mount(AccountCryptography, { props: { address: "0:" + "00".repeat(32) } }); await flushPromises();
    expect(wrapper.text()).toContain("Quantum Wallet · Code hash matched");
    expect(wrapper.text()).toContain("ML-DSA-44");
    expect(wrapper.text()).toContain("SLH-DSA-SHA2-128s");
    expect(wrapper.text()).toContain("Disabled; inert V5 field is zero");
    account.mockRejectedValue(new Error("Invalid authenticated account proof"));
    await wrapper.setProps({ address: "0:" + "11".repeat(32) }); await flushPromises();
    expect(wrapper.text()).toContain("Invalid authenticated account proof");
    expect(wrapper.text()).not.toContain("Code hash matched");
    wrapper.unmount();
  });
  it("renders native self-pay roles and clears them after a failed account change", async () => {
    const auth = fixture.accounts.find((a) => a.code_family === "quantum_self_pay_v1")!;
    account.mockResolvedValue(auth);
    const wrapper = mount(AccountCryptography, { props: { address: "0:" + "00".repeat(32) } }); await flushPromises();
    expect(wrapper.text()).toContain("Quantum Self-pay Wallet · Code hash matched");
    expect(wrapper.text()).toContain("ML-DSA-44");
    expect(wrapper.text()).toContain("SLH-DSA-SHA2-128s");
    expect(wrapper.text()).toContain("Wallet balance (self-pay)");
    expect(wrapper.text()).toContain("18446744073709551615");
    expect(wrapper.text()).not.toContain("HSS/LMS");
    expect(wrapper.text()).not.toContain("module state init");
    account.mockRejectedValue(new Error("Invalid authenticated account proof"));
    await wrapper.setProps({ address: "0:" + "11".repeat(32) }); await flushPromises();
    expect(wrapper.text()).toContain("Invalid authenticated account proof");
    expect(wrapper.text()).not.toContain("Wallet balance (self-pay)");
    wrapper.unmount();
  });
  it("does not automatically retry PQ failures", async () => {
    vi.useFakeTimers(); signatures.mockRejectedValue(new Error("Busy"));
    const wrapper = mount(BlockFinality, { props: { block: fixture.signature.id } }); await flushPromises();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(signatures).toHaveBeenCalledTimes(1);
    expect(wrapper.text()).not.toContain("Node verified");
    wrapper.unmount();
  });
  it("discards proof exports after navigation", async () => {
    let resolve!: (value: unknown) => void;
    signatures.mockResolvedValueOnce(fixture.signature).mockImplementationOnce(() => new Promise((r) => { resolve = r; }));
    const wrapper = mount(BlockFinality, { props: { block: fixture.signature.id } }); await flushPromises();
    await wrapper.findAll("button").find((b) => b.text() === "Download finality proof")!.trigger("click");
    wrapper.unmount(); resolve(fixture.signature); await flushPromises();
    expect(downloadJson).not.toHaveBeenCalled();
  });
});
