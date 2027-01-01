// What can be read with an open login, as the site's own pages fetch it. The addresses are fixed here, and nobody who
// calls can add one. Each part of sundhed.dk has an API of its own, and its page sets up what that API needs, so the page
// is opened first and the headers of its own first call are used again.
// The page, the address and the way to the headers are from SundhedMCP (https://github.com/manas-katyal/sundhedmcp),
// MIT License, Copyright (c) 2026 Manas Singh Katyal. We have not seen an answer from the real site yet.
import { until } from "./site.mjs";

export const READS = {
  medicine_card: {
    host: "www.sundhed.dk",
    page: "/borger/min-side/min-sundhedsjournal/medicinkortet/",
    api: "/app/medicinkort2borger/api/",
    path: "/app/medicinkort2borger/api/v1/ordinations/?orderBy=StartDate&sortBy=desc&status=active",
  },
};

// Those that the browser sets itself.
const BROWSERS = /^(:.*|accept|accept-encoding|accept-language|user-agent|referer|origin|cookie|host|connection|content-length|content-type|priority|sec-.*)$/i;

/** `{ data }` or `{ error }`, and `status` from the site when it gave one. `page` is one that nobody else uses. */
export async function read(page, { host, page: path, api, path: wanted }, ms) {
  let headers = null;
  const look = (request) => {
    const { host: to, pathname } = new URL(request.url());
    if (to !== host || !pathname.startsWith(api) || headers) return;
    headers = Object.fromEntries(Object.entries(request.headers()).filter(([name]) => !BROWSERS.test(name)));
  };
  page.on("request", look);
  await page.goto(`https://${host}${path}`, { waitUntil: "domcontentloaded", timeout: ms });
  if (!(await until(() => headers, ms))) return { error: "page_changed" };
  page.off("request", look);
  const { status, text } = await page.evaluate(
    async ({ wanted, headers, ms }) => {
      const answer = await fetch(wanted, { headers: { Accept: "application/json", ...headers }, signal: AbortSignal.timeout(ms) });
      return { status: answer.status, text: await answer.text() };
    },
    { wanted, headers, ms },
  );
  if (status !== 200) return { error: "refused", status };
  try {
    return { data: JSON.parse(text), status };
  } catch {
    return { error: "not_json", status };
  }
}

/** The names of the fields, two levels down, and never what is in them. So a change at the site can be seen in the log. */
export function fields(data, depth = 2) {
  const first = Array.isArray(data) ? data[0] : data;
  if (first === null || typeof first !== "object") return [];
  const own = Object.entries(first).filter(([name]) => /^[A-Za-z]{1,40}$/.test(name));
  return own.flatMap(([name, value]) => [name, ...(depth > 1 ? fields(value, depth - 1).map((more) => `${name}.${more}`) : [])]);
}
