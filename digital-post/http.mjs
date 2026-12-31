// Asks Digital Post and e-Boks, and tells the ways it can go wrong apart.
import { Refused } from "./refused.mjs";

const AGAIN = [429, 500, 502, 503, 504];

export const failed = (answer, what) =>
  new Refused(502, answer.status === 429 ? "rate_limited" : "service_unavailable", `${what} answered ${answer.status}`);

/** What an answer has, or `service_changed` when it is not as we know it. Never with what was in it. */
export async function parsed(answer, what, parse) {
  let text;
  try {
    text = await answer.text();
  } catch {
    throw new Refused(502, "service_unavailable", `${what} stopped in the middle`);
  }
  try {
    return parse(JSON.parse(text));
  } catch {
    throw new Refused(502, "service_changed", what);
  }
}

export function requests({ fetch, timeoutMs, waitMs }) {
  /** Once only, for what may not be sent twice. */
  async function send({ url, ...init }, what) {
    try {
      return await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      throw new Refused(502, "service_unavailable", `${what} did not answer`);
    }
  }

  /** Again when the service is busy or down, but only for a moment, for someone is waiting on the phone. */
  async function get(url, token, what) {
    for (let tries = 1; ; tries += 1) {
      const answer = await send({ url, headers: { authorization: `Bearer ${token}`, accept: "application/json" } }, what);
      if (!AGAIN.includes(answer.status) || tries === 3) return answer;
      await answer.body?.cancel();
      await new Promise((again) => setTimeout(again, waitMs * tries));
    }
  }

  return { send, get };
}
