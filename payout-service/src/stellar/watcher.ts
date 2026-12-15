import { rpc } from "@stellar/stellar-sdk";
import { getKv, setKv, type Db } from "../db.js";
import { recordTransfer } from "../payouts.js";
import type { StellarToken } from "../tokens.js";
import { parseTransferEvent, payoutTransferFilter } from "./transferEvents.js";

// Polls Stellar RPC for stablecoin transfers into the payout account and records
// each one. The RPC cursor is saved after every page, so a restart resumes
// where it stopped (recording is idempotent, so an overlap is harmless).

const CURSOR_KEY = "events_cursor";

export interface WatcherOptions {
  db: Db;
  rpcUrl: string;
  tokens: readonly StellarToken[];
  payoutAccount: string;
  startLedger?: number;
}

/** Fetches every new page of events. Returns how many new transfers were recorded. */
export async function pollTransfers(options: WatcherOptions, server = new rpc.Server(options.rpcUrl)): Promise<number> {
  const filters = [payoutTransferFilter(options.tokens, options.payoutAccount)];
  let recorded = 0;

  for (;;) {
    const cursor = getKv(options.db, CURSOR_KEY);
    const page = cursor
      ? await server.getEvents({ cursor, filters, limit: 100 })
      : await server.getEvents({
          startLedger: options.startLedger ?? (await server.getLatestLedger()).sequence,
          filters,
          limit: 100,
        });

    for (const event of page.events) {
      const transfer = parseTransferEvent(
        {
          id: event.id,
          txHash: event.txHash,
          ledger: event.ledger,
          contractId: event.contractId?.contractId() ?? "",
          topic: event.topic,
          value: event.value,
        },
        options.tokens,
      );
      if (transfer && recordTransfer(options.db, transfer)) recorded++;
    }

    setKv(options.db, CURSOR_KEY, page.cursor);
    if (page.events.length < 100) return recorded;
  }
}
