// Digital Post, the mail from public authorities. Reading a letter here does not mark it as read.
import { toFolders, toMailboxes } from "./digitalpost-mcp/data.ts";
import { MAIL_API } from "./digitalpost-mcp/requests.ts";
import { failed, parsed } from "./http.mjs";
import { Refused } from "./refused.mjs";

export function digitalPost({ login, http }) {
  async function ask(path, what, parse) {
    const url = `${MAIL_API}${path}`;
    let token = await login.access();
    let answer = await http.get(url, token, what);
    if (answer.status === 401) {
      token = await login.access(token);
      answer = await http.get(url, token, what);
    }
    if (!answer.ok) throw failed(answer, what);
    return parsed(answer, what, parse);
  }

  /** Without those of companies. If another person has shared theirs, we can't tell which one is whose. */
  const mailboxes = async () => {
    const own = (await ask("/mailboxes/?size=100", "mailboxes", toMailboxes)).filter((one) => one.ownerType === "CITIZEN");
    if (own.length > 1) throw new Refused(409, "several_mailboxes");
    return own;
  };

  return {
    current: login.current,
    status: login.status,
    about: { readOnly: true, note: "Reading a letter in Digital Post does not mark it as read." },
    mailboxes,
    async folders() {
      const [mailbox] = await mailboxes();
      if (!mailbox) throw new Refused(404, "no_mailbox");
      return { mailbox, folders: await ask(`/mailboxes/${encodeURIComponent(mailbox.id)}/folders/?size=1000`, "folders", toFolders) };
    },
  };
}
