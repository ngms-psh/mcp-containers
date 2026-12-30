// Finds the payments that come again and again: at least three to the same one, about as far apart.
import { round2 } from "./bankmcp/data.ts";

const DAY = 86_400_000;
/** The fewest and most days between two. Often to the same one looks like shopping, so there the amount must be the same too. */
const FREQUENCIES = [
  { name: "weekly", least: 6, most: 8, perMonth: 52 / 12, sameAmount: true },
  { name: "every two weeks", least: 12, most: 16, perMonth: 26 / 12, sameAmount: true },
  { name: "monthly", least: 25, most: 37, perMonth: 1 },
  { name: "every two months", least: 54, most: 68, perMonth: 1 / 2 },
  { name: "quarterly", least: 82, most: 100, perMonth: 1 / 3 },
  { name: "twice a year", least: 170, most: 196, perMonth: 1 / 6 },
];
const ALIKE = 3; // a bill can double, but the same shop for 45 and 612 is shopping
const MONTHS = /(?<!\p{L})(jan(uary?)?|feb(ruary?)?|mar(ts|ch)?|apr(il)?|maj|june?|juni|july?|juli|aug(ust)?|sept?(ember)?|o[kc]t(ober)?|nov(ember)?|de[cz](ember)?)(?!\p{L})/gu;

const days = (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / DAY);
const apart = (a, b) => Math.abs(a.amount - b.amount);
const alike = (a, b) => a.amount / b.amount <= ALIKE && b.amount / a.amount <= ALIKE;

/** Without numbers, signs and months, because many banks put a date or a number after the name. */
function recipient(t) {
  const text = (t.counterparty ?? t.description ?? "").toLowerCase().trim();
  return text.replace(MONTHS, " ").replace(/[^\p{L}]+/gu, " ").trim() || text;
}

/** From the latest payment and back, each time to the one with the closest amount. One may have been left out. */
function chain(latest, before, { least, most }) {
  const found = [latest];
  let skipped = 0;
  for (;;) {
    const next = found[0];
    const closest = (times) =>
      before
        .filter((t) => alike(t, next) && days(t.date, next.date) >= least * times && days(t.date, next.date) <= most * times)
        .toSorted((a, b) => apart(a, next) - apart(b, next))[0];
    const one = closest(1) ?? (skipped ? undefined : closest(2));
    if (!one) break;
    if (days(one.date, next.date) > most) skipped += 1;
    found.unshift(one);
  }
  return found.length - 1 - skipped >= 2 ? found : [];
}

/** The same amount every time, but it may have changed once. */
function fixed(payments) {
  const changes = payments.filter((t, i) => i && t.amount !== payments[i - 1].amount).length;
  return changes <= 1 && payments.length - 1 - changes >= 2;
}

/** A bill that varies. Where there are many other payments to the same one, it is shopping. */
function bill(payments, left) {
  if (!payments.length) return false;
  const others = left.filter((t) => !payments.includes(t) && t.date >= payments[0].date && t.date <= payments.at(-1).date);
  return others.length <= payments.length / 3;
}

/** Each payment belongs to one of them only, so two to the same recipient are told apart. */
function chains(list) {
  const found = [];
  let left = list.toSorted((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const take = (frequencies, isOne) => {
    for (const latest of left.toReversed()) {
      if (!left.includes(latest)) continue;
      const before = left.filter((t) => t.date < latest.date);
      const [best] = frequencies
        .map((frequency) => ({ frequency, payments: chain(latest, before, frequency) }))
        .filter((one) => isOne(one.payments, left))
        .sort((a, b) => b.payments.length - a.payments.length);
      if (!best) continue;
      left = left.filter((t) => !best.payments.includes(t));
      // One that ended before another began is the same payment at an earlier time.
      if (!found.some((one) => latest.date < one.payments[0].date)) found.push(best);
    }
  };
  take(FREQUENCIES, fixed);
  take(FREQUENCIES.filter((one) => !one.sameAmount), bill); // prettier-ignore
  // The same amount again and again, such as a coffee each day, is shopping too.
  const amount = (one) => one.payments.at(-1).amount;
  return found.filter((one) => found.filter((other) => amount(other) === amount(one)).length <= (one.frequency.sameAmount ? 1 : 2));
}

/** `list` has only money out, without transfers between own accounts. One that has stopped is not there. */
export function findRecurring(list, today) {
  const recipients = new Map();
  for (const t of list) {
    if (!t.date || !recipient(t)) continue;
    const key = JSON.stringify([t.account_uid, t.currency, recipient(t)]);
    recipients.set(key, [...(recipients.get(key) ?? []), t]);
  }
  return [...recipients.values()]
    .flatMap(chains)
    .filter(({ frequency, payments }) => days(payments.at(-1).date, today) <= frequency.most * 1.5)
    .map(({ frequency, payments }) => {
      const [before, latest] = payments.slice(-2);
      const changed = before.amount !== latest.amount;
      return {
        account_uid: latest.account_uid,
        recipient: latest.counterparty ?? latest.description,
        frequency: frequency.name,
        latest_amount: latest.amount,
        currency: latest.currency,
        latest_date: latest.date,
        ...(changed && { previous_amount: before.amount, change: latest.amount < before.amount ? "costs more" : "costs less" }),
        payments: payments.length,
        per_month: round2(latest.amount * frequency.perMonth),
      };
    })
    .sort((a, b) => a.per_month - b.per_month);
}
