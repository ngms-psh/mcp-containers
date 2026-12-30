// From BankMCP 0.1.17 (src/store.ts), see ../LICENSE.bankmcp. Ours keeps the state as one secret in a key
// vault instead of a file (../vault.mjs), has no watches, and remembers one bank login at a time.
import type { Session } from "./enablebanking.ts";

export interface StoredSession {
  id: string;
  bank: { name: string; country: string };
  psu_type: string;
  valid_until: string;
  created: string;
  /** Last status reported by Enable Banking, if we have checked. */
  status?: string;
}

export interface StoredAccount {
  uid: string;
  session_id: string;
  name?: string;
  product?: string;
  iban?: string;
  other_id?: string;
  currency: string;
  cash_account_type?: string;
  identification_hash: string;
  /** The person's own name for the account, e.g. "Savings". */
  label?: string;
}

export interface Pending {
  state: string;
  bank: { name: string; country: string };
  started: string;
}

export interface State {
  app_id?: string;
  pending?: Pending;
  sessions: Record<string, StoredSession>;
  accounts: Record<string, StoredAccount>;
}

/** How long a started-but-unfinished bank login can still be finished. */
const PENDING_MS = 60 * 60 * 1000;

export const isLive = (p: Pending, now = Date.now()): boolean => Date.parse(p.started) >= now - PENDING_MS;

export function addSession(d: State, session: Session): void {
  d.sessions[session.session_id] = {
    id: session.session_id,
    bank: { name: session.aspsp.name, country: session.aspsp.country },
    psu_type: session.psu_type,
    valid_until: session.access.valid_until,
    created: new Date().toISOString(),
    status: "AUTHORIZED",
  };
  for (const a of session.accounts) {
    // A re-consent returns the same account under a new uid; carry the label over and drop the stale entry.
    const previous = Object.values(d.accounts).find((x) => x.identification_hash === a.identification_hash && x.uid !== a.uid);
    if (previous) delete d.accounts[previous.uid];
    d.accounts[a.uid] = {
      uid: a.uid,
      session_id: session.session_id,
      name: a.name,
      product: a.product,
      iban: a.account_id?.iban,
      other_id: a.account_id?.other?.identification,
      currency: a.currency,
      cash_account_type: a.cash_account_type,
      identification_hash: a.identification_hash,
      label: (previous ?? d.accounts[a.uid])?.label,
    };
  }
  // Sessions that no longer own any account are dead weight.
  for (const s of Object.values(d.sessions)) {
    if (s.id !== session.session_id && !Object.values(d.accounts).some((a) => a.session_id === s.id)) delete d.sessions[s.id];
  }
}
