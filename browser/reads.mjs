// What can be read with an open login, as the site's own pages fetch it. The addresses are fixed here, and nobody who
// calls can add one. Each part of sundhed.dk has an API of its own, and its page sets up what that API needs, so the page
// is opened first and the headers of its own first call are used again.
// The page, the address and the way to the headers are from SundhedMCP (https://github.com/manas-katyal/sundhedmcp),
// MIT License, Copyright (c) 2026 Manas Singh Katyal. We have not seen an answer from the real site yet.
import { until } from "./site.mjs";

const sundhed = (page, app, path) => ({
  host: "www.sundhed.dk",
  page: `/borger/min-side/min-sundhedsjournal/${page}/`,
  api: `/app/${app}/api/`,
  path: (now) => `/app/${app}/api/v1/${typeof path === "string" ? path : path(now)}`,
});

const day = (time) => time.toLocaleDateString("sv", { timeZone: "Europe/Copenhagen" }); // as 2027-01-31
/** The last twelve months. */
const results = (now) => {
  const from = new Date(now);
  from.setUTCFullYear(from.getUTCFullYear() - 1);
  return `svaroversigt?${new URLSearchParams({ fra: `${day(from)}T00:00:00`, til: `${day(now)}T23:59:59`, source: "RegionaleProevesvar", omraade: "Alle" })}`;
};

export const READS = {
  medicine_card: sundhed("medicinkortet", "medicinkort2borger", "ordinations/?orderBy=StartDate&sortBy=desc&status=active"),
  prescriptions: sundhed("medicinkortet", "medicinkort2borger", "prescriptions/?connected=true&status=open"),
  test_results: sundhed("laboratoriesvar", "proevesvarportal", results),
  vaccinations: sundhed("vaccinationer", "vaccination", "effectuatedvaccinations/?onlyDeletedVaccines=false&orderBy=desc&sortBy=EffectuatedDateTime"),
  referrals: sundhed("henvisninger", "DenNationaleHenvisningsformidling", "henvisninger"),
};

// Those that the browser sets itself.
const BROWSERS = /^(:.*|accept|accept-encoding|accept-language|user-agent|referer|origin|cookie|host|connection|content-length|content-type|priority|sec-.*)$/i;

/** `{ data }` or `{ error }`, and `status` from the site when it gave one. `page` is one that nobody else uses. `at` is
 *  told each step, so the log can say where it failed. */
export async function read(page, { host, page: path, api, path: wanted }, ms, at = () => {}) {
  let headers = null;
  const look = (request) => {
    const { host: to, pathname } = new URL(request.url());
    if (to !== host || !pathname.toLowerCase().startsWith(api.toLowerCase()) || headers) return;
    headers = Object.fromEntries(Object.entries(request.headers()).filter(([name]) => !BROWSERS.test(name)));
  };
  page.on("request", look);
  at("page");
  await page.goto(`https://${host}${path}`, { waitUntil: "domcontentloaded", timeout: ms });
  at("headers");
  const seen = (await until(() => headers, ms / 2)) ? {} : { no_call_seen: true }; // it may not need any of its own
  page.off("request", look);
  if (new URL(page.url()).host !== host) return { error: "sent_away" }; // such as to log in again
  at("fetch");
  const { status, text } = await page.evaluate(
    async ({ url, headers, ms }) => {
      const answer = await fetch(url, { headers: { Accept: "application/json", ...headers }, signal: AbortSignal.timeout(ms) });
      return { status: answer.status, text: await answer.text() };
    },
    { url: `https://${host}${wanted(new Date())}`, headers, ms },
  );
  if (status !== 200) return { error: "refused", status, ...seen };
  try {
    return { data: JSON.parse(text), status, ...seen };
  } catch {
    return { error: "not_json", status, ...seen };
  }
}

// A name of a field is only shown when each word in it is one of these. Any other could be the name of a medicine.
const WORDS = new Set(
  `active activity administration amount api by can cause changed code comment count created current data date description
  details dosage dose drug end ended external for form free from has id identifier indication instruction is items issued issuer
  last latest list local long max medication medicine min modified name note number of open ordination ordinations organisation
  organization package page paused period prescription prescriptions reason result results route short size source start started
  status stop stopped strength structured substance substances substitution text time title to total treatment type unit unstructured
  updated url valid value version warning
  address allowed analysis answer batch booster city clinic connected correction covered delivery department disease diseases
  dispensed dispensing dispensings doctor effectuated expires group history hospital interval laboratory lot normal orderer
  person pharmacy place planned program programme range reference referral referrals remaining report requester sample self specialty
  test unread vaccination vaccinations vaccine vaccines week year
  afdeling afsender aktiv analyse analyser analysetype besked beskrivelse enhed gruppe henvisende henvisning henvisninger hospital
  klinik laboratorie laboratorieresultater laboratoriesvar liste modtager oprettet overskrift producent proeve proevenummer proevesvar
  proevetagning reference region rekvirent rekvisition resultat resultatdato resultater speciale svar svaroversigt titel udloeb
  undersoegelse vaerdi vurdering
  aarsag aktivt antal dato dosering form id kode laegemiddel navn slut start status stof styrke tekst type`.split(/\s+/),
);

const shown = (name) => {
  const words = name.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|./gs) ?? [""];
  return words.every((word) => WORDS.has(word.toLowerCase())) ? name : "?";
};

/** The names of the fields, and never what is in them, so the log shows when the site changes. "?" is a name that we don't know. */
export function fields(data, depth = 5) {
  if (!depth || data === null || typeof data !== "object") return [];
  if (Array.isArray(data)) return [...new Set(data.flatMap((item) => fields(item, depth)))];
  return [...new Set(Object.entries(data).flatMap(([name, value]) => [shown(name), ...fields(value, depth - 1).map((more) => `${shown(name)}.${more}`)]))];
}
