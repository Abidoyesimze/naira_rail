import { describe, expect, it } from "vitest";
import { parseBankAddress } from "../src/bankAddress.js";
import { listBankAccounts, registerBankAccount, RegistrationError } from "../src/bankAccounts.js";
import { fakeRail, GTBANK, makeDeps, OWNER, PAYOUT } from "./helpers.js";

function register(deps = makeDeps(), input: Partial<{ owner: string; bankCode: string; accountNumber: string }> = {}) {
  return registerBankAccount(
    { ...deps, payoutAccount: PAYOUT },
    { owner: OWNER, bankCode: GTBANK.code, accountNumber: "0123456789", ...input },
  );
}

describe("registering a bank account", () => {
  it("verifies the name with the bank and returns its Stellar address", async () => {
    const account = await register();
    expect(account).toMatchObject({
      owner: OWNER,
      bankCode: "058",
      bankName: "Guaranty Trust Bank",
      accountNumber: "0123456789",
      accountName: "TOLU ADEYEMI",
    });
    expect(parseBankAddress(account.address)).toEqual({ payoutAccount: PAYOUT, muxedId: account.id });
  });

  it("registering the same account again returns the same address", async () => {
    const deps = makeDeps();
    const first = await register(deps);
    const second = await register(deps);
    expect(second.address).toBe(first.address);
    expect(listBankAccounts(deps.db, OWNER)).toHaveLength(1);
  });

  it("accepts any bank on the rail's list, refuses others", async () => {
    await expect(register(makeDeps(), { bankCode: "999" })).rejects.toThrow("isn't supported");
  });

  it("refuses an account the bank can't find", async () => {
    const { rail } = fakeRail({
      verifyAccount: async () => {
        throw new Error("not found");
      },
    });
    await expect(register(makeDeps({ rail }))).rejects.toBeInstanceOf(RegistrationError);
  });

  it.each([
    ["owner isn't a contract address", { owner: PAYOUT }],
    ["account number isn't 10 digits", { accountNumber: "12345" }],
  ])("refuses when the %s", async (_case, input) => {
    await expect(register(makeDeps(), input)).rejects.toBeInstanceOf(RegistrationError);
  });

  it("refuses wallets not created through NairaRail", async () => {
    await expect(register(makeDeps({ isRegistered: () => false }))).rejects.toThrow("wasn't created through NairaRail");
  });
});
