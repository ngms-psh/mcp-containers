# browser

[Playwright MCP](https://github.com/microsoft/playwright-mcp) from Microsoft with our settings. All traffic goes to the [tunnel](../tunnel) in the same app, and the browser has no other way out:

- Addresses inside the container also go to the tunnel, which refuses them.
- WebRTC does not use UDP, because it would go around the tunnel. The test in `tunnel/browser_test.go` shows it, and also that no name is looked up outside.

The containers in an app share a network, so this is a setting in the browser and not a firewall. Run nothing else in the app that reaches the internet.

Playwright MCP has no login of its own, and `browser_run_code_unsafe` is always on. It runs code in the server itself, outside the browser, so it can go around the tunnel. That is why `front.mjs` stands in front of it.

## The app

Three containers in the same app. Only `front` is reached from outside:

| Container | Image and command | |
| --- | --- | --- |
| `front` | this one, with `/app/front/front.mjs` | Checks who calls and what they ask for. Port 8080 |
| `browser` | this one, as it is | Playwright MCP on `127.0.0.1:8931`, and the program that holds an open login on `127.0.0.1:8932` |
| `tunnel` | [`tunnel`](../tunnel) | The way out. `127.0.0.1:3128` |

Keep it to one of each, because the pages are in its memory and a WireGuard server has one connection for each key. The image removes `IDENTITY_HEADER` before it starts, so a page that breaks out of the browser can't ask Azure for the app's identity, which can read the WireGuard file.

## front

| | Needs | |
| --- | --- | --- |
| `POST`, `GET`, `DELETE /mcp` | `browse` | Playwright MCP, but only with the tools below. Each session has its own empty browser |
| `GET /status` | `browse` | `200` when a page can be opened, `502` when the browser has not started yet, and `503` when the home network is down. The browser shows the same error for that as for a site that is down |
| `DELETE /login` | `hand_over` | Ends the open login, if there is one. `200` when a new one can come |
| `POST /login` | `hand_over` | An open login from [`mitid`](../mitid). Gives its `id`, or `null` when the site does not accept it here |
| `POST`, `GET`, `DELETE /login/{id}/mcp` | `browse` | Playwright MCP on the open login, with the same tools but `browser_close`. All sessions share its page |
| `GET /login/{id}` | `browse` | `stopped` is the whole address when the site sent the browser to `stop`, or `null`. It can hold a secret, so keep it from a log and an LLM. The text of the tools can hold it too |
| `GET /login/{id}/read/{what}` | `browse` | `medicine_card`, `medicine?id=`, `prescriptions`, `prescription?id=`, `test_results?from=&to=` (the last twelve months without dates), `vaccinations`, `vaccination?id=` or `referrals` from sundhed.dk, without CPR numbers and empty fields: `data`, or `error`, which is `logged_off` or `sent_away` when the person must log in again. `reads.mjs` has the fixed addresses, and only the names of the fields are logged |
| `DELETE /login/{id}` | `browse` | Logs off and closes the browser |
| `POST /check` | `check` | The tunnel's own [test of the file](../tunnel#does-the-file-work) |
| `GET /health` | | `200` |

| Tool | With |
| --- | --- |
| `browser_navigate` | `url`, only `https` and without a user or password in it. Where a page sends the browser afterwards is up to the tunnel, which only reaches public addresses |
| `browser_snapshot` | |
| `browser_click` | `target`, only an element from the snapshot and not a selector, and `element` |
| `browser_wait_for` | `time`, at most 10 seconds |
| `browser_close` | |

Any other tool or argument is refused, whoever asks. The list is in `front.mjs`.

| Variable | |
| --- | --- |
| `TENANT_ID` | The Entra ID tenant that callers come from |
| `CLIENT_ID` | The app registration of this app. It must use version 2 tokens |
| `CALLERS` | What each identity may do, by its object ID: `{"<object id>": ["browse", "check"]}`. Everyone else gets `403` |
| `MCP`, `LOGINS`, `TUNNEL`, `CHECK` | Where the others are, if not at the addresses above |

### An open login

- **A browser of its own,** which is never used for other pages and only reaches the addresses that came with the login. `gate.mjs` stops all others, also redirects.
- **One at a time, and only in memory.** It is logged off and closed after 3 minutes without a call, after `longest_minutes` in all, which Container App MitID sends with the login (1 to 480, 120 if not set), when a new one comes, and when the app stops.
- **The same as it was:** cookies, local storage, IndexedDB, session storage of the page's own site, and the address.
- It runs in the same container as the browser for other pages, so a page that breaks out of that one could reach it.

`access.mjs` checks the signature, issuer, audience, tenant and time of the token with [jose](https://github.com/panva/jose). Entra ID in front of the app must check it too, so one mistake is not enough to get in. [`mitid`](../mitid) uses the same file.

Nothing about the sites is logged, only which tool was called, how it went and how long it took.

## Tests

```bash
docker build -t browser .
docker run --rm -u root -v "$PWD:/tests:ro" --entrypoint sh browser -c 'cd /app/front && cp /tests/*.mjs . && node --test'
```

## License

Playwright is under the Apache License 2.0. The text is in the image, at `/app/node_modules/playwright-core/LICENSE`. jose is under the MIT License, at `/app/front/node_modules/jose/LICENSE.md`.
