// New terms at MitID, which the person must accept before the login goes on. The person decides, and the caller asks
// them. What the terms say was written by others, so it is only passed on as text, and never written in the log.
import { openGate, within } from "./gate.mjs";
import { client, decoded } from "./requests.mjs";

const MITID = ["mitid.dk"];
const LONGEST = { title: 300, consent: 1_000, summary: 10_000, document: 100_000 }; // characters
export const SESSION_ENDED = "CCL002"; // MitID's own number, when a login has waited too long

/** MitID gives a text by itself, or as an object that also has it for a screen reader. */
const text = (value, most) => {
  const given = typeof value === "string" ? value : value?.text;
  return typeof given === "string" ? given.trim().slice(0, most) : "";
};

/** `kind` is MitID's own name for the document, which it wants back. Null when the terms are not as we know them. */
export function termsOf(terms) {
  const { type, link } = terms ?? {};
  if (typeof type !== "string" || !/^[A-Za-z0-9_.-]{1,60}$/.test(type)) return null;
  return {
    kind: type,
    title: text(terms.title, LONGEST.title),
    summary: text(terms.summary, LONGEST.summary),
    consent: text(terms.consentText, LONGEST.consent),
    link: typeof link?.url === "string" ? link.url : "",
  };
}

const ours = (url) => url.protocol === "https:" && !url.port && !url.username && !url.password && within(url.hostname, MITID);

/** What a page says, without its menus. */
export function readable(html) {
  const main = /<main\b[^>]*>([\s\S]*)<\/main>/i.exec(html)?.[1] ?? html;
  const plain = main
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|nav|header|footer|template)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<(?:br|\/?(?:p|div|li|ul|ol|h[1-6]|tr|table|section|article))\b[^>]*>/gi, "\n")
    .replace(/<[^>]*>/g, "");
  return decoded(plain).replace(/[^\S\n]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
}

/** Gets the document that the terms link to, which is a PDF: `{type, data}` in Base64. A page is `{type, text}`. It is only from MitID's own addresses, also after a redirect, and nothing
 *  from the login goes with it. Null when it can't be read. */
export const documents = ({ tunnel, trust }) => async ({ link }, signal) => {
  if (!URL.canParse(link) || !ours(new URL(link))) return null;
  let gate, web;
  try {
    gate = await openGate(MITID, tunnel);
    const may = (url) => {
      if (!ours(url)) throw new Error("not MitID's own address");
    };
    web = client({ gate: gate.address, allowed: MITID, may, signal, trust });
    const { status, type = "", body, text: html } = await web.follow(await web.ask("GET", link, { headers: { Accept: "*/*" } }));
    if (status !== 200) return null;
    if (/^application\/pdf\b/i.test(type)) return { type: "application/pdf", data: body.toString("base64") };
    const said = /^text\/html\b/i.test(type) ? readable(html).slice(0, LONGEST.document) : "";
    return said ? { type: "text/plain", text: said } : null;
  } catch {
    return null;
  } finally {
    web?.close();
    gate?.close();
  }
};
