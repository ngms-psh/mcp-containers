// The calls that read transactions. Those that BankMCP has too give the same fields as there, and some more.
import { z } from "zod";

import { daysAgo, findOwnTransfers, isoDate, matchesQuery, round2, simplifyTransactions, totalsByMonth } from "./bankmcp/data.ts";
import { findRecurring } from "./recurring.mjs";
import { Refused } from "./refused.mjs";

const MOST_PAGES = 50; // for one account
const FAR_BACK = 400; // days, so a payment twice a year is there three times
const PENDING = new Set(["PDNG", "HOLD", "SCHD"]);

const day = z.iso.date().optional();
const amount = z.number().nonnegative().optional();
const refresh = z.boolean().default(false);
const account = z.string().min(1).max(200);

const newestFirst = (x, y) => (y.date > x.date ? 1 : y.date < x.date ? -1 : 0);
const sum = (list, sign) => round2(list.filter((t) => t.amount * sign > 0).reduce((all, t) => all + t.amount, 0));
export const nameOf = (a) => a.label ?? a.name ?? a.uid;

/** By currency. */
function totals(list) {
  const all = {};
  for (const { currency, amount } of list) all[currency] = round2((all[currency] ?? 0) + amount);
  return all;
}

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
    const got = { session, uid: found.uid, fetched_at, raw, next, transactions };
    // Not when the consent ended while the bank answered.
    if ((await read()).accounts[found.uid]?.session_id === session) {
      // New numbers take the place of the older ones of every period, and never the other way.
      if (refresh) for (const [other, { uid, fetched_at: at }] of known) if (uid === found.uid && at < fetched_at) known.delete(other);
      if (!(known.get(key)?.fetched_at > fetched_at)) known.set(key, got);
      transactions.forEach((simple, n) => byId.set(JSON.stringify([found.uid, simple.id]), { session, simple, raw: raw[n], fetched_at }));
    }
    return got;
  }

  /** Every transaction of the accounts, or of them all. One that can't be read is told about in `checked`. */
  async function fetchAcross(name, refs, { from, otherwise, to, refresh }) {
    const accounts = refs?.length ? await Promise.all(refs.map(find)) : Object.values((await read()).accounts);
    if (!accounts.length) throw new Refused(409, "not_connected");
    const unique = [...new Map(accounts.map((a) => [a.uid, a])).values()];
    let failed;
    const all = await Promise.all(
      unique.map(async (one) => {
        const about = { account: nameOf(one), uid: one.uid, from, to };
        const look = () => fetchPages(one, { from: about.from, to, most: MOST_PAGES, refresh });
        try {
          const got = await look().catch((error) => {
            if (!otherwise || error.answer?.error !== "wrong_period") throw error;
            about.from = otherwise;
            return look();
          });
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

  /** Both sides of the transfers between the person's own accounts. */
  async function ownTransfers(transactions) {
    const own = Object.values((await read()).accounts).flatMap((a) => [a.iban, a.other_id].filter(Boolean));
    return findOwnTransfers(transactions, own);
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
        const pending = matches.filter((t) => PENDING.has(t.status));
        return { query, count: matches.length, totals: totals(matches), pending: { count: pending.length, totals: totals(pending) }, complete: checked.every((one) => one.complete), checked, transactions: matches };
      },
    ],
    monthly_summary: [
      { accounts: z.array(account).max(100).optional(), from: day, to: day, refresh },
      async ({ accounts, from = daysAgo(90), to = isoDate(), refresh }) => {
        const { transactions, checked } = await fetchAcross("monthly_summary", accounts, { from, to, refresh });
        const transfers = await ownTransfers(transactions);
        const moved = [...transfers].filter((t) => t.amount < 0).map((t) => ({ ...t, amount: -t.amount }));
        return {
          months: totalsByMonth(transactions, transfers),
          pending: totalsByMonth(transactions.filter((t) => PENDING.has(t.status)), transfers), // in the months too
          transfers_excluded: { transactions: transfers.size, amount_moved: totals(moved) },
          complete: checked.every((one) => one.complete),
          checked,
        };
      },
    ],
    list_recurring_payments: [
      { accounts: z.array(account).max(100).optional(), refresh },
      async ({ accounts, refresh }) => {
        const { transactions, checked } = await fetchAcross("list_recurring_payments", accounts, {
          from: daysAgo(FAR_BACK),
          otherwise: daysAgo(90), // many banks go no further back
          to: isoDate(),
          refresh,
        });
        const transfers = await ownTransfers(transactions);
        const payments = findRecurring(transactions.filter((t) => t.amount < 0 && !transfers.has(t)), isoDate());
        const names = new Map(checked.map((one) => [one.uid, one.account]));
        return {
          count: payments.length,
          per_month: totals(payments.map((one) => ({ currency: one.currency, amount: one.per_month }))),
          complete: checked.every((one) => one.complete),
          checked,
          recurring: payments.map((one) => ({ account: names.get(one.account_uid), ...one })),
        };
      },
    ],
    // Everything the bank says about a transaction that get_transactions or search_transactions has given.
    get_transaction: [
      { account, id: z.string().min(1).max(500) },
      async ({ account, id }) => {
        const found = await find(account);
        const one = byId.get(JSON.stringify([found.uid, id]));
        if (one?.session !== found.session_id) throw new Refused(404, "unknown_transaction");
        // Many banks have no more than what was in the list. If the rest can't be read, the list is still an answer.
        let more, details_error; // prettier-ignore
        if (one.raw.transaction_id) {
          try {
            more = await ask(found.session_id, (eb) => eb.getTransaction(found.uid, one.raw.transaction_id));
          } catch (error) {
            if (!(error instanceof Refused) || error.answer.error === "consent_lost") throw error;
            details_error = error.answer.error;
            log(JSON.stringify({ call: "get_transaction", error: details_error, cause: error.cause }));
          }
        }
        const said = (all) => Object.fromEntries(Object.entries(all ?? {}).filter(([, value]) => value !== null));
        return { account: nameOf(found), uid: found.uid, ...one.simple, fetched_at: one.fetched_at, details_error, details: { ...said(one.raw), ...said(more) } };
      },
    ],
  };
  return { calls, forget };
}
