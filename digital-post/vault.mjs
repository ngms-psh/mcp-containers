// The app's own Azure Key Vault. It has the login in one secret, and the password for mobile access to
// e-Boks in another, until it has been used.

/** With words of our own only, so they can be logged. */
export class VaultError extends Error {}

export function keyVault(vault, env = process.env, waitMs = 1_000) {
  const base = new URL(vault).origin;
  let token = { value: "", until: 0 };
  const turns = {}; // by name, so two never purge the same secret at once

  async function access() {
    if (Date.now() / 1_000 > token.until - 300) {
      const query = new URLSearchParams({ "api-version": "2019-08-01", resource: "https://vault.azure.net" });
      const answer = await fetch(`${env.IDENTITY_ENDPOINT}?${query}`, {
        headers: { "X-IDENTITY-HEADER": env.IDENTITY_HEADER },
        signal: AbortSignal.timeout(10_000),
      });
      if (!answer.ok) throw new VaultError("no token");
      const { access_token, expires_on } = await answer.json();
      token = { value: access_token, until: Number(expires_on) };
    }
    return token.value;
  }

  async function ask(method, path, expected, body) {
    const answer = await fetch(`${base}/${path}?api-version=7.4`, {
      method,
      headers: { Authorization: `Bearer ${await access()}`, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (!answer.ok && !expected.includes(answer.status)) throw new VaultError(`the key vault answered ${answer.status}`);
    return answer;
  }

  function inTurn(name, work) {
    const mine = (turns[name] ?? Promise.resolve()).then(work);
    turns[name] = mine.catch(() => {});
    return mine;
  }

  /** The vault works on a deletion for some seconds. `work` is done when it gives true. */
  async function until(work) {
    for (let tries = 0; tries < 20; tries += 1) {
      if (await work()) return;
      await new Promise((again) => setTimeout(again, waitMs));
    }
    throw new VaultError("a secret was deleted, but not purged");
  }
  const purge = (name) => ask("DELETE", `deletedsecrets/${name}`, [404, 409]);

  return {
    /** Null when there is none. */
    async read(name) {
      const answer = await ask("GET", `secrets/${name}`, [404]);
      return answer.ok ? (await answer.json()).value : null;
    },
    write: (name, value) =>
      inTurn(name, () =>
        until(async () => {
          if ((await ask("PUT", `secrets/${name}`, [409], { value })).ok) return true;
          await purge(name); // deleted, but the app turned off before it was purged
        }),
      ),
    /** With every earlier version of it. Until it is purged, someone with the right to it can get it back. */
    remove: (name) =>
      inTurn(name, async () => {
        const deleted = (await ask("DELETE", `secrets/${name}`, [404])).ok;
        await until(async () => {
          const { ok, status } = await purge(name);
          return ok || (!deleted && status === 404); // when we just deleted it, 404 only means not yet
        });
      }),
  };
}
