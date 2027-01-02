# digital-post

Reads a person's mail in [Digital Post](https://www.digitalpost.dk) and [e-Boks](https://www.e-boks.com), over HTTP. It is not an MCP server: our own program calls it, and gives the answers to the language model. So far it logs in and lists mailboxes and folders.

- **There is no official way in for a person's own program.** It logs in as the official e-Boks app does, so Digital Post or e-Boks can close it at any time. It has not been tried with the real services yet.
- **One login opens both.** The person logs in with MitID once, and after that the login is renewed when it is used. How long it can be renewed is not known.
- **The key vault has what opens the mail**: the login, and the key of the device that e-Boks knows us as. Access tokens are only in memory. The password for mobile access to e-Boks is purged as soon as it has been used.
- **Mail is never saved.** Mailboxes and folders are kept in memory for a minute. The log has the name of the call, how it went and how long it took. After a login it also has whether each of them lets us in, as the number of mailboxes.
- **Only the person's own mail.** Mailboxes of companies are left out. If another person has shared theirs in Digital Post, we can't tell whose is whose, and nothing is shown.
- **It checks who calls.** [`access.mjs`](../browser/access.mjs) checks the token from Entra ID, and `CALLERS` has a list for each identity. Entra ID in front of the app must check it too, so one mistake is not enough to get in.

Keep it to one container, because it alone writes the login.

## Settings

| Variable | |
| --- | --- |
| `VAULT_URL` | The Azure Key Vault. The app's managed identity must be able to read, write, delete and purge secrets. The secrets are `digital-post` and, until it has been used, `e-boks-password` |
| `DIGITAL_POST_CLIENT_SECRET`, `E_BOKS_CLIENT_SECRET` | What the official e-Boks app says that it is. They are the same for everyone and open nothing by themselves |
| `TENANT_ID` | The Entra ID tenant that callers come from |
| `CLIENT_ID` | The app registration of this app. It must use version 2 tokens |
| `CALLERS` | What each identity may do, by its object ID: `{"<object id>": ["get_status", "list_folders"]}`. Everyone else gets `403` |

## Use

Each call is a `POST` to port 8080 with JSON. `/health` needs no token. `source` is `digital-post` or `e-boks`, and both are asked when it is left out.

| | |
| --- | --- |
| `/get_status` | `{"source": "e-boks"}`. For each: whether it is logged in, when the login was last renewed, and the mailbox. `status` is `ok`, `anonymous` before the first login, or `login_required`. `username` is always `null`, because MitID does not tell it |
| `/list_folders` | `{"source": "e-boks"}`. For each: the mailbox and its folders. A folder has `parentFolderId` when it is in another |
| `/connection_status` | `{}`. How it is connected, without a name or any mail |
| `/save_password` | `{"password": "..."}`, for mobile access to e-Boks. It is used at once when there is a login, and otherwise right after it. Also needed if the person removed the device at e-Boks. A wrong one does not harm a device that works |
| `/start_login` | `{}`. Gives the `url` where the person logs in with MitID. It ends at `eboksdk://ngdpoidc/callback`, which a browser can't open |
| `/finish_login` | `{"state": "...", "code": "..."}`, from that last address. It works once, for the last login that was started, within 15 minutes. `e_boks_error` says why e-Boks is not ready, but Digital Post is |
| `/disconnect` | `{}`. Forgets the login, the device and the password. The device is still in the list at e-Boks, where the person can remove it |

An answer with `sources` has one for each. When one of them fails, it has an `error`, and the others still answer. When all of a call goes wrong, the answer is `{"error": "..."}`. `401`, `403` and an unknown call have no body:

| `error` | |
| --- | --- |
| `login_required` | The person must log in again. No other error is helped by that |
| `login_failed` | The login could not be finished, and must be started again |
| `unknown_login` | It is finished, too old or not the last one that was started |
| `not_set_up` | e-Boks needs the password for mobile access |
| `password_refused` | It was wrong, and is not tried again. Save another |
| `no_mailbox` | The person has none in Digital Post |
| `several_mailboxes` | Another person has shared theirs, and we can't tell which one is whose |
| `rate_limited`, `service_unavailable` | Try again later |
| `service_changed` | The answer was not as we know it, so the code must be changed |
| `invalid_input` | The call does not look as above |
| `key_vault_unavailable`, `failed` | Something is wrong here and not at the services |

## digitalpost-mcp

`digitalpost-mcp` has code from [digitalpost-mcp](https://github.com/kjaerhusm/digitalpost-mcp), commit `49b05ae`, and the top of each file says what we have changed. `parity.test.mjs` asks the same made-up services through digitalpost-mcp itself and through this, and every field must be the same here. Mailboxes of companies are left out, `readOnly` and `note` are for each source, and in e-Boks `type` and `parentId` of a folder are called `folderType` and `parentFolderId`, as in Digital Post. digitalpost-mcp is only installed for that test and is not in the image. Once a week `.github/upstream_changes.sh` looks for new commits in it and makes an issue if its code has changed, but not for its login with MitID, which we don't use. Read what has changed before taking a new version.

## Tests

```bash
docker build -t browser ../browser
docker build -t digital-post .
docker run --rm -u root -v "$PWD:/tests:ro" digital-post sh -c 'cp -r /tests /tmp/t && cd /tmp/t && npm ci --ignore-scripts && node --test'
```

`fake.mjs` is a made-up Digital Post, e-Boks and key vault. How they answer is taken from what others have seen, and not from the real ones.
