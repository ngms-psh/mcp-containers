// e-Boks, the mail from companies. It is opened with the login to Digital Post, and must know us as a device,
// which takes the password for mobile access once.
import { z } from "zod";

import { toEBoksFolders, toName } from "./digitalpost-mcp/data.ts";
import { E_BOKS_API, deviceRequest, eBoksTokenRequest, newDevice, passwordRequest, userTokenRequest } from "./digitalpost-mcp/requests.ts";
import { failed, parsed } from "./http.mjs";
import { Refused } from "./refused.mjs";

const SKEW = 30_000; // ms. A token lasts about five minutes
const userTokens = z.object({ userToken: z.string().min(1) });
const tokens = z.object({ access_token: z.string().min(1), expires_in: z.number().positive().nullish() });

export function eBoks({ login, http, secrets, now = Date.now }) {
  let token; // { value, until, from }, where `from` is the login and the device it came with
  let trading;
  let registering;
  let looked = false; // whether there is a password to use in the key vault

  /** A user token works once, so everyone who asks at the same time shares it. */
  async function trade(deviceId, from) {
    let access = await login.access();
    let answer = await http.send(userTokenRequest(access), "e-Boks user token");
    if (answer.status === 401) {
      access = await login.access(access);
      answer = await http.send(userTokenRequest(access), "e-Boks user token");
    }
    if (!answer.ok) throw failed(answer, "e-Boks user token");
    const { userToken } = await parsed(answer, "e-Boks user token", userTokens.parse);
    const got = await http.send(eBoksTokenRequest(userToken, deviceId, secrets), "e-Boks token");
    if (!got.ok) throw failed(got, "e-Boks token");
    const found = await parsed(got, "e-Boks token", tokens.parse);
    return (token = { value: found.access_token, until: now() + (found.expires_in ?? 300) * 1_000, from });
  }

  async function access(device) {
    const from = `${await login.current()} ${device.id}`;
    if (token?.from === from && token.until - now() > SKEW) return token.value;
    if (trading?.from !== from) {
      const work = trade(device.id, from).finally(() => (trading = trading?.work === work ? undefined : trading));
      trading = { from, work };
    }
    return (await trading.work).value;
  }

  /** Safe to do again if it stopped halfway: the device is the same, and the password is removed last. */
  async function register(password) {
    const since = login.disconnects();
    let device = await login.device();
    if (!device) await login.changeDevice((device = newDevice()), since);
    const value = await access(device);
    const verified = await http.send(passwordRequest(password, value), "e-Boks password");
    if ([400, 401, 403].includes(verified.status)) {
      await login.password.remove(); // so it is not tried again and again
      await login.changeDevice({ ...device, refused: true }, since);
      throw new Refused(409, "password_refused", `e-Boks password answered ${verified.status}`);
    }
    if (!verified.ok) throw failed(verified, "e-Boks password");
    const registered = await http.send(deviceRequest(device, value), "e-Boks device");
    if (!registered.ok) throw failed(registered, "e-Boks device");
    device = { id: device.id, privateKey: device.privateKey, activated: true };
    await login.changeDevice(device, since);
    await login.password.remove();
    return device;
  }

  /** Registers us when it has not been done yet, or there is a new password. */
  async function ready() {
    await login.access(); // without a login there is nothing to register with
    const device = await login.device();
    if (device?.activated && looked) return device;
    registering ??= (async () => {
      const password = await login.password.read();
      if (!password && !device?.activated) throw new Refused(409, device?.refused ? "password_refused" : "not_set_up");
      const known = password ? await register(password) : device;
      looked = true;
      return known;
    })().finally(() => (registering = undefined));
    return registering;
  }

  /** The device we had still works when a new password does not. */
  const known = () =>
    ready().catch(async (error) => {
      const device = await login.device();
      if (error.answer?.error === "login_required" || !device?.activated) throw error;
      return device;
    });

  async function ask(path, what, parse) {
    const device = await known();
    let answer = await http.get(`${E_BOKS_API}${path}`, await access(device), what);
    if (answer.status === 401) {
      token = undefined;
      answer = await http.get(`${E_BOKS_API}${path}`, await access(device), what);
    }
    if (!answer.ok) throw failed(answer, what);
    return parsed(answer, what, parse);
  }

  // There is one, and e-Boks has no number for it.
  const mailboxes = async () => [{ id: "e-boks", ownerType: "CITIZEN", ownerName: await ask("/user/profile", "e-Boks profile", toName) }];

  return {
    current: login.current,
    status: login.status,
    about: { readOnly: false, note: "e-Boks marks a letter as read when its content is read." },
    ready,
    mailboxes,
    async folders() {
      const [[mailbox], folders] = await Promise.all([mailboxes(), ask("/mail/folders", "e-Boks folders", toEBoksFolders)]);
      return { mailbox, folders };
    },
    /** Also when we are a device already, for the person can have removed it at e-Boks. */
    async savePassword(password) {
      await registering?.catch(() => {}); // it removes the password it used, and that must not be this one
      await login.password.save(password);
      looked = false;
    },
  };
}
