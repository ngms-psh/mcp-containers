// What an AI gets of an answer from sundhed.dk: no CPR numbers, nothing that is empty, and text that can be read.
// From SundhedMCP (https://github.com/manas-katyal/sundhedmcp), MIT License, Copyright (c) 2026 Manas Singh Katyal.

/** Fields with a CPR number. They are left out. */
const CPR_KEYS = /^(cpr|cprnumber|cprnr|personidentifier|patientcpr|selectedcpr)$/i;
/** DDMMYY-SSSS or DDMMYYSSSS, and not a part of a longer number. */
const CPR = /(?<!\d)(\d{2})(\d{2})\d{2}[- ]?\d{4}(?!\d)/g;
/** What one thing is asked for by. It can look like a CPR number, and then it could not be used. */
const IDS = /^(ordinationid|prescriptionid|vaccinationidentifier)$/i;
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

// A replacement number has 60 more in the day.
const isDate = (day, month) => month >= 1 && month <= 12 && ((day >= 1 && day <= 31) || (day >= 61 && day <= 91));
const point = (code, whole) => (code <= 0x10ffff ? String.fromCodePoint(code) : whole);

const text = (value) =>
  value
    .replace(/&#(\d+);/g, (whole, code) => point(Number(code), whole))
    .replace(/&#x([0-9a-f]+);/gi, (whole, code) => point(parseInt(code, 16), whole))
    .replace(/&([a-z]+);/gi, (whole, name) => ENTITIES[name.toLowerCase()] ?? whole)
    .replace(CPR, (whole, day, month) => (isDate(Number(day), Number(month)) ? "[CPR]" : whole))
    .trim();

/** `undefined` when nothing is left. False and 0 mean something, so they stay. */
export function clean(value) {
  if (value === null) return undefined;
  if (typeof value === "string") return text(value) || undefined;
  if (Array.isArray(value)) {
    const items = value.map(clean).filter((item) => item !== undefined);
    return items.length ? items : undefined;
  }
  // As a number it has lost a 0 in front.
  if (Number.isInteger(value) && text(String(value).padStart(10, "0")) === "[CPR]") return "[CPR]";
  if (typeof value !== "object") return value;
  const left = Object.entries(value).flatMap(([name, held]) => {
    const kept = CPR_KEYS.test(name) ? undefined : IDS.test(name) ? (held ?? undefined) : clean(held);
    return kept === undefined ? [] : [[name, kept]];
  });
  return left.length ? Object.fromEntries(left) : undefined;
}
