import { Asset, BASE_FEE, Horizon, Keypair, Memo, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { tokenBySymbol, type StellarToken, type TokenSymbol } from "../tokens.js";

// Moves a received stablecoin (USDC or USDT0) from the payout account into the rail's deposit
// address (CowryPay's Stellar deposit address + this account's memo), as a
// plain classic payment: the shape CowryPay's deposit scanner credits.

export interface Forwarder {
  // Returns the transaction hash once the payment is in a ledger.
  forward(token: TokenSymbol, amount: string, target: { address: string; memo: string }): Promise<string>;
}

export function createForwarder(options: {
  horizonUrl: string;
  passphrase: string;
  payout: Keypair;
  tokens: readonly StellarToken[];
}): Forwarder {
  const horizon = new Horizon.Server(options.horizonUrl);

  return {
    async forward(token, amount, target) {
      const { symbol, issuer } = tokenBySymbol(options.tokens, token);
      const asset = new Asset(symbol, issuer);
      const source = await horizon.loadAccount(options.payout.publicKey());
      const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: options.passphrase })
        .addOperation(Operation.payment({ destination: target.address, asset, amount }))
        // CowryPay memos are numeric (MEMO_ID).
        .addMemo(Memo.id(target.memo))
        .setTimeout(60)
        .build();
      tx.sign(options.payout);
      const result = await horizon.submitTransaction(tx);
      return result.hash;
    },
  };
}
