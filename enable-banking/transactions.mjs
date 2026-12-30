// The calls that read transactions. The two that BankMCP has give the same fields as there, and some more.
import { z } from "zod";

import { daysAgo, isoDate, matchesQuery, round2, simplifyTransactions } from "./bankmcp/data.ts";
import { Refused } from "./refused.mjs";

const MOST_PAGES = 50; // for one account
const PENDING = new Set(["PDNG", "HOLD"]);

const day = z.iso.date().optional();
const amount = z.number().nonnegative().optional();
const refresh = z.boolean().default(false);
const account = z.string().min(1).max(200);

const newestFirst = (x, y) => (y.date > x.date ? 1 : y.date < x.date ? -1 : 0);
const sum = (list, sign) => round2(list.filter((t) => t.amount * sign > 0).reduce((all, t) => all + t.amount, 0));
const nameOf = (a) => a.label ?? a.name ?? a.uid;

/** Also a part of a word, so "forsikring" finds "Bilforsikring". A number must be whole, or 45 would find 1450. */
function fits(transaction, query) {
  const part = query.trim().toLowerCase();
  if (!part || matchesQuery(transaction, query)) return true;
  return /\p{L}/u.test(part) && [transaction.counterparty, transaction.description].some((text) => text?.toLowerCase().includes(part));
}

/** `read`, `find` and `ask` are from server.mjs: the consent, an account by its name, and a question to the bank. */
export function transactionCalls({ read, find, ask, log }) {
  const known = new Map(); // what has been fetched, by account and dates. Only in memory, as the balances
  const byId = new Map(); // each transaction, for its details

  function forget(sessionId) {
    for (const map of [known, byId]) for (const [key, { session }] of map) if (session === sessionId) map.delete(key);
  }

  /** `next` is where to go on, when there is more than was asked for. */
  async function fetchPages(found, { from, to, start, most, refresh }) {
    const session = found.session_id;
    const key = JSON.stringify([found.uid, from, to, start, most]);
    const before = known.get(key);
    if (before?.session === session && !refresh) return before;
    const fetched_at = new Date().toISOString();
    const raw = [];
    let next = start;
    let pages = 0;
    do {
      const page = await ask(session, (eb) => eb.getTransactionPage(found.uid, { dateFrom: from, dateTo: to, continuationKey: next }));
      raw.push(...page.transactions);
      next = page.continuation_key || undefined;
      pages += 1;
    } while (next && pages < most);
    const type = ({ bank_transaction_code: code }) => code?.description || [code?.code, code?.sub_code].filter(Boolean).join("-") || undefined;
    const transactions = simplifyTransactions(raw).map((t, n) => ({ ...t, transaction_type: type(raw[n]) }));
    const got = { session, fetched_at, raw, next, transactions };
    // Not when the consent ended while the bank answered.
    if ((await read()).accounts[found.uid]?.session_id === session) {
      known.set(key, got);
      transactions.forEach((simple, n) => byId.set(JSON.stringify([found.uid, simple.id]), { session, simple, raw: raw[n] }));
    }
    return got;
  }

  /** Every transaction of the accounts, or of them all. One that can't be read is told about in `checked`. */
  async function fetchAcross(name, refs, { from, to, refresh }) {
    const accounts = refs?.length ? await Promise.all(refs.map(find)) : Object.values((await read()).accounts);
    if (!accounts.length) throw new Refused(409, "not_connected");
    const unique = [...new Map(accounts.map((a) => [a.uid, a])).values()];
    let failed;
    const all = await Promise.all(
      unique.map(async (one) => {
        const about = { account: nameOf(one), uid: one.uid, from, to };
        try {
          const got = await fetchPages(one, { from, to, most: MOST_PAGES, refresh });
          const checked = { ...about, transactions: got.transactions.length, complete: !got.next, fetched_at: got.fetched_at };
          return { checked, transactions: got.transactions.map((t) => ({ ...t, account_uid: one.uid })) };
        } catch (error) {
          if (!(error instanceof Refused)) throw error;
          failed ??= error;
          log(JSON.stringify({ call: name, error: error.answer.error, cause: error.cause }));
          return { checked: { ...about, transactions: 0, complete: false, error: error.answer.error }, transactions: [] };
        }
      }),
    );
    if (all.every((one) => one.checked.error)) throw failed;
    return { transactions: all.flatMap((one) => one.transactions), checked: all.map((one) => one.checked) };
  }

  const calls = {
    get_transactions: [
      {
        account,
        from: day,
        to: day,
        continuation: z.string().min(1).max(4_000).optional(),
        max_pages: z.int().min(1).max(MOST_PAGES).default(10),
        include_raw: z.boolean().default(false),
        refresh,
      },
      async ({ account, from = daysAgo(30), to = isoDate(), continuation, max_pages, include_raw, refresh }) => {
        const found = await find(account);
        const { raw, next, transactions, fetched_at } = await fetchPages(found, { from, to, start: continuation, most: max_pages, refresh });
        const pending = transactions.filter((t) => PENDING.has(t.status));
        return {
          account: nameOf(found),
          uid: found.uid,
          currency: found.currency,
          from,
          to,
          count: transactions.length,
          total_in: sum(transactions, 1),
          total_out: sum(transactions, -1),
          pending: { count: pending.length, total_in: sum(pending, 1), total_out: sum(pending, -1) }, // in the totals too
          complete: !next && !continuation,
          continuation: next,
          fetched_at,
          transactions: transactions.toSorted(newestFirst),
          ...(include_raw && { raw }),
        };
      },
    ],
    search_transactions: [
      { query: z.string().max(200).default(""), min_amount: amount, max_amount: amount, accounts: z.array(account).max(100).optional(), from: day, to: day, refresh },
      async ({ query, min_amount, max_amount, accounts, from = daysAgo(90), to = isoDate(), refresh }) => {
        if (!query.trim() && min_amount === undefined && max_amount === undefined) throw new Refused(400, "invalid_input");
        const { transactions, checked } = await fetchAcross("search_transactions", accounts, { from, to, refresh });
        const names = new Map(checked.map((one) => [one.uid, one.account]));
        const between = ({ amount }) => Math.abs(amount) >= (min_amount ?? 0) && Math.abs(amount) <= (max_amount ?? Infinity);
        const matches = transactions
          .filter((t) => fits(t, query) && between(t))
          .sort(newestFirst)
          .map(({ account_uid, ...t }) => ({ account: names.get(account_uid), account_uid, ...t }));
        const totals = {};
        for (const { currency, amount } of matches) totals[currency] = round2((totals[currency] ?? 0) + amount);
        return { query, count: matches.length, totals, complete: checked.every((one) => one.complete), checked, transactions: matches };
      },
    ],
    // Everything the bank says about one of those that the other two have given.
    get_transaction: [
      { account, id: z.string().min(1).max(500) },
      async ({ account, id }) => {
        const found = await find(account);
        const one = byId.get(JSON.stringify([found.uid, id]));
        if (one?.session !== found.session_id) throw new Refused(404, "unknown_transaction");
        // Few banks have more than what was in the list. Then that is the answer.
        const more =
          one.raw.transaction_id &&
          (await ask(found.session_id, (eb) => eb.getTransaction(found.uid, one.raw.transaction_id)).catch((error) => {
            if (!(error instanceof Refused) || error.answer.error === "consent_lost") throw error;
          }));
        const details = Object.fromEntries(Object.entries({ ...one.raw, ...more }).filter(([, value]) => value !== null));
        return { account: nameOf(found), uid: found.uid, ...one.simple, details };
      },
    ],
  };
  return { calls, forget };
}
