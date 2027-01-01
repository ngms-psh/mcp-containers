// Whether a person is logged in to a site, and logging off again. The recipe comes from ../mitid/services.mjs.

/** True, false, or null when the site does not say. Asks it from its own page. `check` is a path that answers with JSON, and the field that is true. */
export const loggedIn = (page, check) =>
  page
    .evaluate(async ({ path, field }) => {
      const answer = await fetch(path, { headers: { Accept: "application/json" } });
      return answer.ok ? (await answer.json())[field] : null; // an error says nothing about it
    }, check)
    .catch(() => null); // the page is on its way somewhere

/** `path` is the site's own address that logs off. True when the site agrees, and null when nobody knows. */
export async function logOff(page, { check, logOff: path }, ms, signal) {
  if (!path) return null;
  const going = page.goto(new URL(path, page.url()).href, { waitUntil: "domcontentloaded", timeout: 10_000 }).catch(() => {});
  await Promise.race([going, new Promise((stop) => signal?.addEventListener("abort", stop, { once: true }))]);
  if (!check) return null;
  return until(async () => (await loggedIn(page, check)) === false, ms, signal);
}

/** False when it takes too long, or `signal` stops it. */
export async function until(look, ms, signal) {
  for (const end = Date.now() + ms; !signal?.aborted; await new Promise((again) => setTimeout(again, 200))) {
    if (await look()) return true;
    if (Date.now() > end) break;
  }
  return false;
}
