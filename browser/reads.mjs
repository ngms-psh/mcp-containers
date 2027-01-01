// What can be read with an open login, as the site's own pages fetch it. The addresses are fixed here, and the one who
// calls can only give an ID or dates. Each part of sundhed.dk has an API of its own, and its page sets up what that API needs, so the page
// is opened first and the headers of its own first call are used again.
// The page, the address and the way to the headers are from SundhedMCP (https://github.com/manas-katyal/sundhedmcp),
// MIT License, Copyright (c) 2026 Manas Singh Katyal. We have not seen an answer from the real site yet.
import { clean } from "./clean.mjs";
import { until } from "./site.mjs";

const JOURNAL = "min-sundhedsjournal/";
/** `path` gets what the caller gave, and what the path before it answered when there are two. */
const sundhed = (page, app, takes, ...paths) => ({
  host: "www.sundhed.dk",
  page: `/borger/min-side/${page}`,
  api: `/app/${app}/api/`,
  takes,
  paths: paths.map((path) => (...given) => `/app/${app}/api/v1/${path(...given)}`),
});
const medicine = (takes, path) => sundhed(`${JOURNAL}medicinkortet/`, "medicinkort2borger", takes, path);
const vaccination = (takes, ...paths) => sundhed(`${JOURNAL}vaccinationer/`, "vaccination", takes, ...paths);

const day = (time) => time.toLocaleDateString("sv", { timeZone: "Europe/Copenhagen" }); // as 2027-01-31
/** The last twelve months, when no dates are given. */
function results({ from, to = day(new Date()) }) {
  const start = new Date(`${to}T12:00:00Z`);
  start.setUTCFullYear(start.getUTCFullYear() - 1);
  return `svaroversigt?${new URLSearchParams({ fra: `${from ?? day(start)}T00:00:00`, til: `${to}T23:59:59`, source: "RegionaleProevesvar", omraade: "Alle" })}`;
}

export const READS = {
  medicine_card: medicine([], () => "ordinations/?orderBy=StartDate&sortBy=desc&status=active"),
  medicine: medicine(["id"], ({ id }) => `ordinations/${id}/details`),
  prescriptions: medicine([], () => "prescriptions/?connected=true&status=open"),
  prescription: medicine(["id"], ({ id }) => `prescriptions/${id}/`),
  test_results: sundhed(`${JOURNAL}laboratoriesvar/`, "proevesvarportal", ["from", "to"], results),
  vaccinations: vaccination([], () => "effectuatedvaccinations/?onlyDeletedVaccines=false&orderBy=desc&sortBy=EffectuatedDateTime"),
  // One that was corrected has more than one version, and the last is the one that counts.
  vaccination: vaccination(
    ["id"],
    ({ id }) => `effectuatedvaccinations/${id}/history`,
    ({ id }, versions) => `effectuatedvaccinations/${id}/history/${Math.max(...versions.map(({ Id }) => Number(Id)))}`,
  ),
  referrals: sundhed(`${JOURNAL}henvisninger/`, "DenNationaleHenvisningsformidling", [], () => "henvisninger"),
};
/** One for each site that has it. Asked for now and then, so the site does not log off while the person talks about what was read. */
export const STAYS = [sundhed("", "minsideportal", [], () => "GetLoginInfo")];

const TAKES = { id: /^(?!\.+$)[\w.:-]{1,64}$/, from: /^\d{4}-\d\d-\d\d$/, to: /^\d{4}-\d\d-\d\d$/ };
/** What the caller gave, or null when something is wrong or missing. Dates can be left out. */
export function given({ takes }, query) {
  const all = Object.fromEntries(query);
  const right = Object.entries(all).every(([name, value]) => takes.includes(name) && TAKES[name].test(value) && (name === "id" || !Number.isNaN(Date.parse(value))));
  return right && (!takes.includes("id") || all.id) && !(all.from > (all.to ?? day(new Date()))) ? all : null;
}

// Those that the browser sets itself.
const BROWSERS = /^(:.*|accept|accept-encoding|accept-language|user-agent|referer|origin|cookie|host|connection|content-length|content-type|priority|sec-.*)$/i;

/** Opens the page of a part of the site, and gives the headers that its own first call has. None when it makes no call. */
async function headersOf(page, { host, page: path, api }, ms) {
  let headers = null;
  const look = (request) => {
    const { host: to, pathname } = new URL(request.url());
    if (to !== host || !pathname.toLowerCase().startsWith(api.toLowerCase()) || headers) return;
    headers = Object.fromEntries(Object.entries(request.headers()).filter(([name]) => !BROWSERS.test(name)));
  };
  page.on("request", look);
  try {
    await page.goto(`https://${host}${path}`, { waitUntil: "domcontentloaded", timeout: ms });
    await until(() => headers, ms / 2);
  } finally {
    page.off("request", look);
  }
  return headers;
}

/** `{ data }` or `{ error }`, and `status` from the site when it gave one. `page` is one that nobody else uses, and `known`
 *  has the headers from before. `at` is told each step, so the log can say where it failed. */
export async function read(page, recipe, asked, known, ms, at = () => {}) {
  const { host, api, paths } = recipe;
  for (let again = known.has(api); ; again = false) {
    if (!again) {
      at("page");
      known.delete(api);
      const headers = await headersOf(page, recipe, ms);
      if (new URL(page.url()).host !== host) return { error: "sent_away" }; // such as to log in again
      known.set(api, headers);
    }
    at("fetch");
    const found = await get(page, recipe, asked, known.get(api) ?? {}, ms);
    // What the page set up can be too old, so it is opened once more.
    if (found.error && found.error !== "no_such" && again) continue;
    return { ...found, ...(!known.get(api) && { no_call_seen: true }) };
  }

  async function get(page, recipe, asked, headers, ms) {
    let data;
    let status;
    for (const [step, path] of paths.entries()) {
      if (step && !data?.length) return { error: "no_such", status };
      const answer = await page.evaluate(
        async ({ url, headers, ms }) => {
          const answer = await fetch(url, { headers: { Accept: "application/json", ...headers }, signal: AbortSignal.timeout(ms) });
          return { status: answer.status, text: await answer.text() };
        },
        { url: `https://${host}${path(asked, data)}`, headers, ms },
      );
      status = answer.status;
      if (status === 404 && asked.id) return { error: "no_such", status };
      if (status !== 200) return { error: "refused", status };
      try {
        data = JSON.parse(answer.text || "null");
      } catch {
        return { error: "not_json", status };
      }
    }
    return { data: clean(data) ?? [], status };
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
  aarsag aktivt antal dato dosering form id kode laegemiddel navn slut start status stof styrke tekst type
  aabnet kvitteret laest marked markeret new ny nye nyt opened read seen set ulaest unseen viewed vist`.split(/\s+/),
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
