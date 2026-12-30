// Whether a person is logged in to a site, and logging off again. The recipe comes from ../mitid/services.mjs.

/** Asks the site itself, from its own page. `check` is a path that answers with JSON, and the field that is true. */
export const loggedIn = (page, check) =>
  page
    .evaluate(async ({ path, field }) => {
      const answer = await fetch(path, { headers: { Accept: "application/json" } });
      return answer.ok && (await answer.json())[field] === true;
    }, check)
    .catch(() => null); // the page is on its way somewhere

/** `names` is what the button can say. True when the site agrees, and null when nobody knows. */
export async function logOff(page, { check, logOff: names }, ms, signal) {
  if (!names) return null;
  const name = new RegExp(`^(${names.map((one) => one.replace(/\W/g, "\\$&")).join("|")})$`, "i");
  const off = ["link", "button"].map((role) => page.getByRole(role, { name }));
  await off[0].or(off[1]).first().click({ timeout: 5_000 }).catch(() => {}); // prettier-ignore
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
