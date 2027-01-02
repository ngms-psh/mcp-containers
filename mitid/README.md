# mitid

Logs a person in with MitID and a code display, in our own [browser](../browser), on the sites in `services.mjs`. For now that is sundhed.dk, Nordea and e-Boks. The pages of the last two have not been seen yet, and for Nordea only the way to MitID has a recipe. All of the browser's traffic goes through the [tunnel](../tunnel) in the same app.

Sundhed.dk also has a way without a browser (`login_http.mjs`), which sends the requests that MitID's own page would send. The caller chooses the way for each login, or lets it begin without a browser and go on with one (`auto` below).

The person gives the code from the code display while the login waits. The user ID and the password come from the key vault. It then either logs off again and tells whether it worked, or hands the open login over to the [browser](../browser), which can go on with it. The login at e-Boks does neither: it ends at an address of an app, and only the one-time code in it is given to [`digital-post`](../digital-post).

- **Only its own sites.** The addresses are fixed in `services.mjs`. A small proxy in front of the tunnel ([`gate.mjs`](../browser/gate.mjs)) stops everything else, also redirects.
- **The addresses decide.** A login begins at the site's own fixed address, and where we have seen the way to MitID (`way` in `services.mjs`), any other host on it stops the login. Something is only typed when the address is MitID's own, which is checked again before every field. What the page says the site is called is only written in the log.
- **At most two codes and one password.** Three wrong codes in a row lock a code display for a while.
- **It never works around MitID.** If MitID wants a QR code, refuses the browser or shows a page we do not know, the login stops.
- **Nobody logs in as a company.** When NemLog-in asks who the person logs in as, their own identity is chosen. If it is not certain which one that is, the login stops. The log has `identities`: what kind each one was and the names of NemLog-in's own fields for it, and never what it said.
- **New terms are for the person to accept.** When MitID has new terms, the caller asks the person, and only their yes accepts them, each kind once. A no or no answer stops the login, and it never goes on another way. What the terms say is passed on as text, and is not in the log. The document is only fetched from MitID's own addresses, without anything from the login. The real one has never been seen in a login.
- **An open login goes to one place, once.** Only the app at `BROWSER_URL` gets it. The caller gets an ID, never the login itself, and it is only in memory. The user ID, the password and the code are not in it. If it can't be handed over, it is logged off.
- **A one-time code goes to the app that began the login, once.** Only that app has the other half, so the code alone opens nothing. What it gives is never seen here, and the caller only learns whether it worked.
- **What was typed is never written down.** The log and the answers have the reason, the step, the time and MitID's own words, but nothing else from the page. The log also has `hosts` that the login passed, `blocked`, the hosts that a page wanted something from and did not get, `terms`, MitID's names for the new terms that the person was asked about, `errors`, MitID's own code and number for each error, and `programs`: the address and the checksum of MitID's own program for each step, such as the code and the password, or what about them was not as expected. A login without a browser also has `combinations`, MitID's names for the ways the person can log in, and `unexpected` or `error`, which name what was not as it should be. When it stops, the log also has what was expected and what was seen: the host and path, without anything that can be an ID, and the headings and buttons of a page from before anything was typed. After that only the status, the names of the parts of MitID's page and the IDs of buttons, never what a page says, because it can have the person's name. No pictures are taken.
- **It checks who calls.** [`access.mjs`](../browser/access.mjs) checks the signature, issuer, audience, tenant and time of the token from Entra ID, and what that identity may do. Entra ID in front of the app must check it too, so one mistake is not enough to get in.

Keep it to one container, because it holds one login at a time.

## Settings

| Variable | |
| --- | --- |
| `VAULT_URL` | The Azure Key Vault with the secret `mitid`: `{"user": "...", "password": "..."}`. It is read for each login with the container app's managed identity |
| `TENANT_ID` | The Entra ID tenant that callers come from |
| `CLIENT_ID` | The app registration of this container. It must use version 2 tokens |
| `CALLERS` | What each identity may do, by its object ID: `{"<object id>": ["login", "check"]}`. Everyone else gets `403` |
| `BROWSER_URL`, `BROWSER_RESOURCE` | The app with [`browser`](../browser), and its app ID URI. It must give the identity of this app `hand_over`. Without them no login can be kept open |
| `DIGITAL_POST_URL`, `DIGITAL_POST_RESOURCE` | The app with [`digital-post`](../digital-post), and its app ID URI. It must give the identity of this app `finish_login`. Without them there is no login to e-Boks |
| `TUNNEL` | The address of the tunnel. `http://127.0.0.1:3128` if not set |
| `CHECK` | Where the tunnel tests its WireGuard file. `http://127.0.0.1:8081/check` if not set |

## Use

It answers on port 8080, and at `/health`, which needs no token. `/check` needs `check`, and the rest needs `login`.

| | |
| --- | --- |
| `POST /login` | `{"service": "sundhed"}`. Gives an `id`, and stops the login that was going on. `429` after 3 in a minute or 30 in an hour, and `423` for ten minutes after two refused codes in a row, also when they were in different logins, because three lock the MitID for a while. The counts are in memory, so they start over with the container |
| ...with `"method": "http"` | Logs in without a browser. Only for a service with `http` in `services.mjs`, and not with `keep`. `browser` if not set. The log has the `method` |
| ...with `"method": "auto"` | The same, but it goes on with a browser, once, when a site did not answer or answered in a way that we do not know. Only before the person is asked for a code, and never when the site refused. It counts as one login. `method` in the answer and the log is the one that was used, and `switched` in the log tells why |
| ...with `"keep": true` | Hands the open login over instead of logging off. `stop` is an address, outside the site's own, where the site sends the person when all is done. The browser stops there and tells the address. Not for e-Boks |
| ...with `"longest_minutes": 120` | Only with `keep`: so long the login stays open at most, however much it is used, from 1 to 480. 120 if not set |
| ...with `"answer_minutes": 3` | So long the person has to type a code or to answer about new terms, from 1 to 10. 3 if not set, or if it is anything else |
| ...with `start` | Another first address, for a site that gives a new one each time. Its host must be in `starts` in `services.mjs`, and a site without an address of its own can't do without it |
| ...with `"terms": true` | The caller can ask the person about new terms. Without it, they stop the login |
| `GET /login/{id}` | How it goes. The login stops when nobody has asked for a minute |
| `POST /login/{id}/code` | `{"code": "123456"}`, when `state` is `code` |
| `GET /login/{id}/terms` | When `state` is `terms`: `title`, `summary`, `consent`, which is what the person says yes to, and `document`, which is fetched now: a PDF as `{"type", "data"}` in Base64, a page as `{"type", "text"}`, or null when it can't be read, and then the log tells why. The person's time to answer begins again |
| `POST /login/{id}/terms` | `{"accept": true}` or `false`, when `state` is `terms` |
| `DELETE /login/{id}` | Stops it, also when it has been handed over |
| `POST /check` | Is passed on to the tunnel, with the answer as it is. The tunnel only answers inside the app |

`state` is `starting`, `code` (MitID is ready for a code, and waits `answer_minutes` for it), `terms` (the person must accept new terms, within the same time), `checking` or `done`. `terms_accepted` is how many times MitID has taken a yes to new terms. With `code` comes `attempt`, and `last` is why the code before was refused. With `done` comes `ok`, `logged_off`, `held`, which is the ID in the browser of a login that was handed over, and `reason`, which is one of `REASONS` in `login.mjs`, or `no_login` when the key vault has none. `error_code` is MitID's own, with the reason `unknown_error`, and `site` tells whose site it was, `mitid` or `service`, with `no_page` and `changed`. For a site without `check`, `ok` only means that the person came back to the site, and for e-Boks that `digital-post` could use the one-time code. `times` has the seconds until the browser had started, the tunnel was up and the first page was there (only with `browser`), until MitID was ready for the code and until the person was logged in.

## Tests

`fake.mjs` is a made-up MitID with the same words and order as the real one, and `fake_api.mjs` has its answers to the login without a browser. `proof.test.mjs` has numbers worked out in Python. `hand_over.test.mjs` goes all the way through both apps. The tests run in the image, with the browser it has:

```bash
docker build -t browser ../browser
docker build -t mitid .
docker run --rm -u root -v "$PWD:/tests:ro" --entrypoint sh mitid -c 'cp /tests/*.mjs . && node --test'
```
