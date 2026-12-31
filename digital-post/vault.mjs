// The app's own Azure Key Vault. It has the login in one secret, and the password for mobile access to
// e-Boks in another, until it has been used.

/** With words of our own only, so they can be logged. */
export class VaultError extends Error {}

export function keyVault(vault, env = process.env, waitMs = 1_000) {
  const base = new URL(vault).origin;
  let token = { value: "", until: 0 };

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

  /** Until then, someone with the right to it can still get a deleted secret back. */
  async function purge(name) {
    for (let tries = 0; tries < 20; tries += 1) {
      // Not found or a conflict: the vault is still working on the deletion.
      if ((await ask("DELETE", `deletedsecrets/${name}`, [404, 409])).ok) return;
      await new Promise((again) => setTimeout(again, waitMs));
    }
    throw new VaultError("a secret was deleted, but not purged");
  }

  return {
    /** Null when there is none. */
    async read(name) {
      const answer = await ask("GET", `secrets/${name}`, [404]);
      return answer.ok ? (await answer.json()).value : null;
    },
    async write(name, value) {
      const put = (expected) => ask("PUT", `secrets/${name}`, expected, { value });
      if ((await put([409])).ok) return;
      await purge(name); // deleted, but the app turned off before it was purged
      await put([]);
    },
    /** With every earlier version of it. */
    async remove(name) {
      if ((await ask("DELETE", `secrets/${name}`, [404])).ok) await purge(name);
      else await ask("DELETE", `deletedsecrets/${name}`, [404, 409]); // left from the last time
    },
  };
}
