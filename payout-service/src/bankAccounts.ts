import { StrKey } from "@stellar/stellar-sdk";
import { bankAddress, newMuxedId } from "./bankAddress.js";
import type { Db } from "./db.js";
import type { PayoutRail } from "./rail/types.js";

// Registering a bank account: check it exists with the bank (Nomba's name
// lookup through CowryPay), give it a muxed ID, and hand back its Stellar
// address for the owner to approve on the agent's allowlist.

export interface BankAccount {
  id: string;
  owner: string;
  bankCode: string;
  bankName: string;
  accountNumber: string;
  accountName: string;
  createdAt: string;
}

export class RegistrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RegistrationError";
  }
}

export async function registerBankAccount(
  deps: { db: Db; rail: PayoutRail; payoutAccount: string; isRegistered: (owner: string) => boolean },
  input: { owner: string; bankCode: string; accountNumber: string },
): Promise<BankAccount & { address: string }> {
  if (!StrKey.isValidContract(input.owner)) throw new RegistrationError("owner must be the agent wallet's C... address");
  if (!deps.isRegistered(input.owner)) throw new RegistrationError("This wallet wasn't created through NairaRail.");
  if (!/^\d{10}$/.test(input.accountNumber)) throw new RegistrationError("Nigerian account numbers (NUBAN) are 10 digits.");

  // Same account registered again by the same owner: same address.
  const existing = deps.db
    .prepare("select * from bank_accounts where owner = ? and bank_code = ? and account_number = ?")
    .get(input.owner, input.bankCode, input.accountNumber) as Record<string, unknown> | undefined;
  if (existing) {
    const account = toBankAccount(existing);
    return { ...account, address: bankAddress(deps.payoutAccount, account.id) };
  }

  const bank = (await deps.rail.listBanks()).find((b) => b.code === input.bankCode);
  if (!bank) throw new RegistrationError("That bank isn't supported for payouts.");

  let accountName: string;
  try {
    accountName = await deps.rail.verifyAccount(input.bankCode, input.accountNumber);
  } catch {
    throw new RegistrationError("Couldn't verify that account with the bank. Check the number and bank.");
  }

  const id = newMuxedId();
  deps.db
    .prepare(
      `insert into bank_accounts (id, owner, bank_code, bank_name, account_number, account_name)
       values (?, ?, ?, ?, ?, ?)`,
    )
    .run(id, input.owner, bank.code, bank.name, input.accountNumber, accountName);
  const account = findBankAccount(deps.db, id)!;
  return { ...account, address: bankAddress(deps.payoutAccount, id) };
}

export function findBankAccount(db: Db, id: string): BankAccount | null {
  const row = db.prepare("select * from bank_accounts where id = ?").get(id) as Record<string, unknown> | undefined;
  return row ? toBankAccount(row) : null;
}

export function listBankAccounts(db: Db, owner: string): BankAccount[] {
  const rows = db
    .prepare("select * from bank_accounts where owner = ? order by created_at")
    .all(owner) as Record<string, unknown>[];
  return rows.map(toBankAccount);
}

function toBankAccount(row: Record<string, unknown>): BankAccount {
  return {
    id: row.id as string,
    owner: row.owner as string,
    bankCode: row.bank_code as string,
    bankName: row.bank_name as string,
    accountNumber: row.account_number as string,
    accountName: row.account_name as string,
    createdAt: row.created_at as string,
  };
}
