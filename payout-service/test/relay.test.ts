import { Address, Contract, Keypair, nativeToScVal, Operation, StrKey, xdr } from "@stellar/stellar-sdk";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.js";
import { decide } from "../src/relay.js";
import { ensureWalletTable, ipKey, isRegisteredWallet, recordWallet } from "../src/wallets.js";

const WASM = "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1";
const USDC = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";
const WALLET = StrKey.encodeContract(randomBytes(32));
const STRANGER = StrKey.encodeContract(randomBytes(32));

function setup() {
  const db = openDb(":memory:");
  return {
    db,
    accountWasmHash: WASM,
    allowedTargets: [USDC],
    isRegistered: (w: string) => w === WALLET,
    walletsPerIp: 1,
    maxNewWalletsPerDay: 3,
  };
}

function hostFn(op: xdr.Operation): xdr.HostFunction {
  return xdr.HostFunction.fromXDR((op.body.value as { hostFunction: xdr.HostFunction }).hostFunction.toXDR("base64"), "base64");
}

function create(wasm: string) {
  return hostFn(
    Operation.createCustomContract({
      address: new Address(Keypair.random().publicKey()),
      wasmHash: Buffer.from(wasm, "hex"),
      salt: Buffer.alloc(32, 1),
    }),
  );
}

function call(contract: string, fn = "transfer") {
  return hostFn(new Contract(contract).call(fn, nativeToScVal(1n, { type: "i128" })));
}

function authBy(address: string, v2 = false): xdr.SorobanAuthorizationEntry {
  const creds = new xdr.SorobanAddressCredentials({
    address: new Address(address).toScAddress(),
    nonce: xdr.Int64.fromString("1"),
    signatureExpirationLedger: 100,
    signature: xdr.ScVal.scvVoid(),
  });
  return new xdr.SorobanAuthorizationEntry({
    credentials: v2 ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(creds) : xdr.SorobanCredentials.sorobanCredentialsAddress(creds),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({ contractAddress: new Address(USDC).toScAddress(), functionName: "transfer", args: [] }),
      ),
      subInvocations: [],
    }),
  });
}

describe("relayer: what it pays fees for", () => {
  const IP = ipKey("secret", "203.0.113.7")!;

  it("creates a NairaRail wallet for a new IP", () => {
    expect(decide(setup(), create(WASM), [], IP)).toEqual({ kind: "create", ipKey: IP });
  });

  it("refuses other WASM, or a request with no IP", () => {
    expect(decide(setup(), create("00".repeat(32)), [], IP).kind).toBe("refuse");
    expect(decide(setup(), create(WASM), [], null).kind).toBe("refuse");
  });

  it("allows one wallet per IP", () => {
    const opts = setup();
    recordWallet(opts.db, WALLET, IP);
    expect(decide(opts, create(WASM), [], IP)).toMatchObject({ kind: "refuse", reason: expect.stringMatching(/already created/) });
    expect(decide(opts, create(WASM), [], ipKey("secret", "198.51.100.1")).kind).toBe("create");
  });

  it("stops new wallets for everyone once the daily cap is reached", () => {
    const opts = setup();
    for (let i = 0; i < 3; i++) recordWallet(opts.db, StrKey.encodeContract(randomBytes(32)), ipKey("secret", `198.51.100.${i}`));
    expect(decide(opts, create(WASM), [], IP)).toMatchObject({ kind: "refuse", reason: expect.stringMatching(/today's limit/) });
  });

  it("pays for a registered wallet's call to a NairaRail contract or to itself", () => {
    const opts = setup();
    expect(decide(opts, call(USDC), [authBy(WALLET)], null)).toEqual({ kind: "invoke", wallets: [WALLET] });
    expect(decide(opts, call(WALLET, "execute"), [authBy(WALLET)], null).kind).toBe("invoke");
  });

  it("accepts V2 address credentials, which simulation now returns", () => {
    const opts = setup();
    expect(decide(opts, call(WALLET, "add_context_rule"), [authBy(WALLET, true)], null)).toEqual({ kind: "invoke", wallets: [WALLET] });
    expect(decide(opts, call(USDC), [authBy(STRANGER, true)], null).kind).toBe("refuse");
  });

  it("refuses source-account credentials (they'd be signed by the fee payer)", () => {
    const entry = authBy(WALLET);
    const sourceAuth = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: entry.rootInvocation,
    });
    expect(decide(setup(), call(USDC), [sourceAuth], null).kind).toBe("refuse");
  });

  it("refuses calls from wallets not created through NairaRail", () => {
    const opts = setup();
    expect(decide(opts, call(USDC), [authBy(STRANGER)], null).kind).toBe("refuse");
    expect(decide(opts, call(USDC), [authBy(WALLET), authBy(STRANGER)], null).kind).toBe("refuse");
  });

  it("refuses calls with no wallet authorization (someone else's free ride)", () => {
    expect(decide(setup(), call(USDC), [], null).kind).toBe("refuse");
  });

  it("refuses a registered wallet calling an unrelated contract", () => {
    const other = StrKey.encodeContract(randomBytes(32));
    expect(decide(setup(), call(other), [authBy(WALLET)], null).kind).toBe("refuse");
  });
});

describe("wallets and IPs", () => {
  it("counts IPv4, IPv4-mapped IPv6 and one IPv6 /64 each as one address", () => {
    expect(ipKey("k", "203.0.113.7")).toBe(ipKey("k", "::ffff:203.0.113.7"));
    expect(ipKey("k", "2001:db8:1:2::1")).toBe(ipKey("k", "2001:db8:1:2:aaaa:bbbb:cccc:dddd"));
    expect(ipKey("k", "2001:db8:1:2::1")).not.toBe(ipKey("k", "2001:db8:1:3::1"));
    expect(ipKey("k", "203.0.113.7")).not.toBe(ipKey("k", "203.0.113.8"));
  });

  it("never stores the IP itself, and needs a real IP", () => {
    expect(ipKey("k", "203.0.113.7")).toMatch(/^[0-9a-f]{64}$/);
    expect(ipKey("k", "203.0.113.7")).not.toBe(ipKey("other key", "203.0.113.7"));
    expect(ipKey("k", undefined)).toBeNull();
    expect(ipKey("k", "not an ip")).toBeNull();
  });

  it("keeps wallets created with the old invite codes registered", () => {
    const db = openDb(":memory:");
    db.exec("create table invites (code text primary key, wallet text unique, note text, created_at text not null default 'x', redeemed_at text)");
    db.prepare("insert into invites (code, wallet) values ('NR-AAAA-BBBB', ?), ('NR-CCCC-DDDD', null)").run(WALLET);
    ensureWalletTable(db);
    expect(isRegisteredWallet(db, WALLET)).toBe(true);
    expect(isRegisteredWallet(db, STRANGER)).toBe(false);
  });
});
