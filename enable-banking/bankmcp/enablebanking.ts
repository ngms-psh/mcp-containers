// From BankMCP 0.1.17 (src/enablebanking.ts), see ../LICENSE.bankmcp. Thin typed client for the Enable Banking
// API. Every request carries an RS256 JWT (see https://enablebanking.com/docs/api/quick-start/).
//
// Ours differs in this: the JWT is signed by someone else, because this program can't read the private key.
// Every request says that the person is there (the PSU headers), and none waits forever.
// What the bank answers is checked before it is used, and errors never carry the bank's own text.
import { z } from "zod";

export interface Amount {
  currency: string;
  amount: string;
}

export interface Aspsp {
  name: string;
  country: string;
  psu_types?: string[];
  maximum_consent_validity?: number;
  beta?: boolean;
}

export interface AccountResource {
  uid: string;
  account_id?: { iban?: string; other?: { identification?: string; scheme_name?: string } };
  name?: string;
  product?: string;
  currency: string;
  cash_account_type?: string;
  identification_hash: string;
}

export interface Balance {
  name?: string;
  balance_amount: Amount;
  balance_type: string;
  reference_date?: string;
  last_change_date_time?: string;
}

export interface Transaction {
  entry_reference?: string;
  transaction_id?: string;
  transaction_amount: Amount;
  credit_debit_indicator: "CRDT" | "DBIT";
  status: string;
  booking_date?: string;
  value_date?: string;
  transaction_date?: string;
  creditor?: { name?: string };
  debtor?: { name?: string };
  creditor_account?: { iban?: string; other?: { identification?: string } };
  debtor_account?: { iban?: string; other?: { identification?: string } };
  remittance_information?: string[];
  bank_transaction_code?: { code?: string; sub_code?: string; description?: string };
  merchant_category_code?: string;
  balance_after_transaction?: Amount;
  note?: string;
}

export interface TransactionPage {
  transactions: Transaction[];
  continuation_key?: string | null;
}

export interface Session {
  session_id: string;
  accounts: AccountResource[];
  aspsp: { name: string; country: string };
  psu_type: string;
  access: { valid_until: string };
}

/** Enable Banking error codes that say the bank consent behind a session can no longer be used. */
const CONSENT_GONE_CODES = new Set(["EXPIRED_SESSION", "CLOSED_SESSION", "REVOKED_SESSION", "SESSION_DOES_NOT_EXIST"]);

export class EnableBankingError extends Error {
  status: number;
  readonly #body: string;
  /** The `error` field of Enable Banking's error response, e.g. ASPSP_RATE_LIMIT_EXCEEDED. */
  code?: string;
  /** Seconds from a Retry-After header, when the response had one. */
  retryAfterSeconds?: number;
  constructor(status: number, body: string, retryAfter?: string | null) {
    super(`Enable Banking API ${status}`);
    this.status = status;
    this.#body = body;
    try {
      const parsed = JSON.parse(body) as { error?: unknown } | null;
      if (typeof parsed?.error === "string") this.code = parsed.error;
    } catch {
      // not JSON: no code
    }
    // Whole seconds only, and at most a week: anything else is not a wait anyone should be told to plan for.
    if (retryAfter && /^\d{1,6}$/.test(retryAfter.trim()) && Number(retryAfter) <= 7 * 86_400) this.retryAfterSeconds = Number(retryAfter);
  }
  /** True when Enable Banking refuses because the application has not been activated yet. */
  get applicationInactive(): boolean {
    return this.status === 403 && /not active/i.test(this.#body);
  }
  /** True when the bank, or Enable Banking on its behalf, refuses because too many requests were made. The consent is untouched. */
  get rateLimited(): boolean {
    return this.status === 429 || this.code === "ASPSP_RATE_LIMIT_EXCEEDED";
  }
  /**
   * True when Enable Banking says outright that the session is over. Decided by its error code, never by words in
   * the message: a bank's rate-limit text can say "consent" while the consent is fine. An error without such a
   * code may still mean a lost consent; `sessionLost` settles that by asking for the session's status.
   */
  get consentGone(): boolean {
    return !this.rateLimited && this.code !== undefined && CONSENT_GONE_CODES.has(this.code);
  }
  /** Status and code only. Safe to log: the body can carry the bank's own text. */
  get summary(): string {
    const known = this.code !== undefined && /^[A-Z]+(_[A-Z]+)+$/.test(this.code);
    return `${this.status}${known ? ` ${this.code}` : ""}`;
  }
}

// --- JWT ---

const b64url = (input: Buffer | string) => Buffer.from(input).toString("base64url");

/** Signs `<header>.<payload>` with RS256 and gives the signature. */
export type Sign = (text: string) => Promise<Buffer>;

async function signJwt(appId: string, sign: Sign, now: number): Promise<string> {
  const header = b64url(JSON.stringify({ typ: "JWT", alg: "RS256", kid: appId }));
  const payload = b64url(JSON.stringify({ iss: "enablebanking.com", aud: "api.enablebanking.com", iat: now, exp: now + 3600 }));
  return `${header}.${payload}.${b64url(await sign(`${header}.${payload}`))}`;
}

// --- What the bank answers. Only what is used is checked, and the rest is let through ---

const amount = z.looseObject({ currency: z.string(), amount: z.string().refine((s) => s.trim() !== "" && Number.isFinite(Number(s))) });
const bank = z.looseObject({ name: z.string(), country: z.string() });
const BALANCES = z.looseObject({ balances: z.array(z.looseObject({ balance_amount: amount, balance_type: z.string() })) });
const TRANSACTION = z.looseObject({ transaction_amount: amount, credit_debit_indicator: z.string(), status: z.string() });
const TRANSACTIONS = z.looseObject({ transactions: z.array(TRANSACTION), continuation_key: z.string().nullish() });
const BANKS = z.looseObject({ aspsps: z.array(bank) });
const AUTH = z.looseObject({ url: z.url({ protocol: /^https$/ }) });
// One that the bank has closed or blocked can be without a uid, and nothing can be read from it.
const account = z.looseObject({ uid: z.string(), currency: z.string(), identification_hash: z.string() });
const SESSION = z.looseObject({
  session_id: z.string(),
  accounts: z.array(z.unknown()).transform((all) => all.flatMap((one) => account.safeParse(one).data ?? [])),
  aspsp: bank,
  psu_type: z.string(),
  access: z.looseObject({ valid_until: z.iso.datetime({ offset: true }) }),
});
const STATUS = z.looseObject({ status: z.string() });

// --- HTTP ---

export interface Options {
  base: string;
  appId: string;
  sign: Sign;
  /** The address of the person's own computer, which is the server that asks. */
  psuIp: string;
  timeoutMs?: number;
}

export function enableBanking({ base, appId, sign, psuIp, timeoutMs = 60_000 }: Options) {
  let cached: { value: Promise<string>; exp: number } | undefined;

  function jwt(now = Math.floor(Date.now() / 1000)): Promise<string> {
    if (cached && cached.exp - now > 300) return cached.value;
    const value = signJwt(appId, sign, now);
    cached = { value, exp: now + 3600 };
    value.catch(() => (cached = undefined));
    return value;
  }

  async function api<T>(shape: z.ZodType, method: string, path: string, body?: unknown, query?: Record<string, string>): Promise<T> {
    const url = new URL(path, base);
    for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, v);
    const authorization = `Bearer ${await jwt()}`;
    let status: number, text: string, retryAfter: string | null;
    try {
      const res = await fetch(url, {
        method,
        headers: {
          Authorization: authorization,
          Accept: "application/json",
          // The bank's limit on reads a day is for reads without the person (https://enablebanking.com/docs/faq).
          "Psu-Ip-Address": psuIp,
          "Psu-User-Agent": "Morbot",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      [status, text, retryAfter] = [res.status, await res.text(), res.headers.get("retry-after")];
    } catch {
      throw new EnableBankingError(504, "");
    }
    if (status < 200 || status > 299) throw new EnableBankingError(status, text, retryAfter);
    try {
      return shape.parse(JSON.parse(text)) as T;
    } catch {
      throw new EnableBankingError(502, "");
    }
  }

  const id = encodeURIComponent;
  return {
    listAspsps: async (country: string) => (await api<{ aspsps: Aspsp[] }>(BANKS, "GET", "/aspsps", undefined, { country })).aspsps,

    startAuthorization: (input: { aspsp: Aspsp; state: string; redirectUrl: string; validUntil: Date; psuType: string }) =>
      api<{ url: string }>(AUTH, "POST", "/auth", {
        access: { valid_until: input.validUntil.toISOString() },
        aspsp: { name: input.aspsp.name, country: input.aspsp.country },
        state: input.state,
        redirect_url: input.redirectUrl,
        psu_type: input.psuType,
      }),

    createSession: (code: string) => api<Session>(SESSION, "POST", "/sessions", { code }),
    deleteSession: (sessionId: string) => api<unknown>(z.unknown(), "DELETE", `/sessions/${id(sessionId)}`),
    getSession: (sessionId: string) => api<{ status: string }>(STATUS, "GET", `/sessions/${id(sessionId)}`),

    getBalances: async (accountUid: string) => (await api<{ balances: Balance[] }>(BALANCES, "GET", `/accounts/${id(accountUid)}/balances`)).balances,

    getTransactionPage: (accountUid: string, opts: { dateFrom: string; dateTo: string; continuationKey?: string }) =>
      api<TransactionPage>(TRANSACTIONS, "GET", `/accounts/${id(accountUid)}/transactions`, undefined, {
        date_from: opts.dateFrom,
        date_to: opts.dateTo,
        ...(opts.continuationKey && { continuation_key: opts.continuationKey }),
      }),

    getTransaction: (accountUid: string, transactionId: string) =>
      api<Transaction>(TRANSACTION, "GET", `/accounts/${id(accountUid)}/transactions/${id(transactionId)}`),
  };
}

export type EnableBanking = ReturnType<typeof enableBanking>;

/**
 * Whether a failed bank call means the consent is lost, and if so the session's status. A consent is only called
 * lost when Enable Banking says so: by its error code, or by the session's own status when asked. A rate limit, an
 * inactive application or an outage is never a lost consent, so nobody is sent through a bank login for nothing.
 */
export async function sessionLost(eb: EnableBanking, sessionId: string, err: EnableBankingError): Promise<string | undefined> {
  if (err.rateLimited || err.applicationInactive || err.status < 400 || err.status >= 500) return undefined;
  try {
    const live = (await eb.getSession(sessionId)).status;
    if (live !== "AUTHORIZED") return live;
  } catch (e) {
    // Enable Banking no longer knows the session at all.
    if (e instanceof EnableBankingError && (e.consentGone || e.status === 404)) return "EXPIRED";
  }
  return err.consentGone ? "EXPIRED" : undefined;
}
