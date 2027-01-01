# enable-banking

Reads a person's bank accounts through [Enable Banking](https://enablebanking.com), over HTTP. It can only read. It is not an MCP server: our own program calls it, and gives the answers to the language model.

- **It only asks when it is asked.** Nothing is fetched in the background, and what the bank says is only used again while the app is on. `fetched_at` says when it was read, and `"refresh": true` reads it again. Every request tells the bank that the person is there, with `PSU_IP` as their address.
- **Nobody can read the private key.** It is a key in the app's own Azure Key Vault, which signs what Enable Banking needs. The app may use it, but not read it.
- **Amounts are never saved.** They are only in memory, and are forgotten when the app turns off or the consent ends. The key vault has the consent, the accounts and their labels in one secret. The log has the name of the call, how it went and how long it took.
- **It checks who calls.** [`access.mjs`](../browser/access.mjs) checks the token from Entra ID, and `CALLERS` has a list for each identity. Entra ID in front of the app must check it too, so one mistake is not enough to get in.

Keep it to one container, because it alone writes the secret.

## Settings

| Variable | |
| --- | --- |
| `VAULT_URL` | The Azure Key Vault. It has an RSA key and a secret, both named `enable-banking`. The app's managed identity may sign with the key and see its public part, and read and write the secret |
| `REDIRECT_URL` | Where the bank sends the person after the login. It must also be in the app at Enable Banking |
| `PSU_IP` | The IPv4 address that the person's own computer has on the internet |
| `TENANT_ID` | The Entra ID tenant that callers come from |
| `CLIENT_ID` | The app registration of this app. It must use version 2 tokens |
| `CALLERS` | What each identity may do, by its object ID: `{"<object id>": ["list_accounts", "get_balances"]}`. Everyone else gets `403` |

The app creates the secret when `/set_app` is called.

## Use

Each call is a `POST` to port 8080 with JSON. `/health` needs no token.

| | |
| --- | --- |
| `/list_accounts` | `{"include_balances": true}`, and `"refresh": true` for new numbers. An account that can't be read has `balance_error` instead |
| `/get_balances` | `{"account": "savings"}`, and `"refresh": true` for new numbers. The label, name, number or `uid`. `booked` is what is on the account when `booked_type` is `CLBD` or `ITBD`. Otherwise the bank gave no booked balance, and it can have credit in it, as `available` can |
| `/get_transactions` | `{"account": "savings", "from": "2026-12-01", "to": "2026-12-31"}`, the last 30 days if there are no dates. Newest first, and money out is negative. `pending` has its own sums, and those are also in `total_in` and `total_out`. When `complete` is false, there was more than `max_pages`, and `continuation` can be sent back to go on |
| `/search_transactions` | `{"query": "insurance"}`, `{"min_amount": 450, "max_amount": 450}` or both, for the last 90 days in every account, or `accounts`, `from` and `to`. A part of a word is enough, but a number must be whole. `checked` says what was read in each account |
| `/monthly_summary` | `{"from": "2026-10-01", "to": "2026-12-31"}`, the last 90 days if there are no dates. Money in and out for each month, without transfers between the person's own accounts. `accounts` picks some of them, but then a transfer to another is only known by its account number. `pending` is also in the months |
| `/list_recurring_payments` | `{}`, or `accounts`. At least three payments to the same recipient, about as far apart, in the last 400 days, or 90 in an account where the bank does not go further back. So one that comes once a year is never found, and with 90 days only those that come each month or more often. One that has stopped is not there, and neither is shopping often in the same shop. `previous_amount` is there when the last amount was another. `per_month` is what it comes to |
| `/get_transaction` | `{"account": "savings", "id": "..."}`, with an `id` from `/get_transactions` or `/search_transactions` since the app was turned on. `details` is everything the bank says. With `details_error`, it is only what was in the list |
| `/set_account_label` | `{"account": "u1", "label": "savings"}`. The label can be used instead of the `uid`. An empty one removes it |
| `/get_app` | The public key to make an app at Enable Banking with, the redirect URL to give it, and its `app_id` when that has been saved |
| `/set_app` | `{"app_id": "..."}`, from Enable Banking. It can't be changed while a bank is connected |
| `/list_banks` | `{"country": "DK"}`, and `"search": "nord"` for a part of the name |
| `/consent_status` | Each bank with its status, days left and accounts, but no balances. `checked` is false when Enable Banking did not answer, and the status is the last one we know |
| `/disconnect` | Ends the consent at Enable Banking and forgets the accounts, but not the app. If it could not be ended, it is kept. `{"force": true}` forgets it anyway |
| `/start_consent` | `{"bank": "Nordea", "country": "DK"}`, and `"customer_type": "business"` for a company. Gives the `url` where the person logs in, and the `redirect_url` where it ends |
| `/finish_consent` | `{"state": "...", "code": "..."}`, which the bank sent back with the person. It works once, for the last login that was started, within an hour. An older consent at the same bank is ended |

When it goes wrong, the answer is `{"error": "..."}`, sometimes with `bank`. `401`, `403` and an unknown call have no body:

| `error` | |
| --- | --- |
| `consent_lost` | The person must log in at the bank again |
| `rate_limited` | The bank has been asked too often. `retry_after_seconds` is there when the bank says it. It does not help to log in again |
| `bank_refused`, `bank_unavailable` | Try again later. It does not help to log in again |
| `login_failed` | The login could not be finished, and must be started again |
| `app_refused` | Enable Banking does not know the app, or it has another key |
| `app_inactive` | The app must be activated at Enable Banking |
| `not_set_up`, `not_connected` | There is no app, or no bank |
| `unknown_account`, `unknown_bank` | There is none with that name |
| `wrong_period` | The bank does not go that far back, or the dates are the wrong way round |
| `unknown_transaction` | Find it again first |
| `ambiguous_account` | More than one account fits |
| `unknown_login` | It is finished, too old or not the last one that was started |
| `connected` | The bank must be disconnected first |
| `label_taken` | Another account has that label |
| `invalid_input` | The call does not look as above |
| `key_vault_unavailable`, `failed` | Something is wrong here and not at the bank |

## BankMCP

`bankmcp` has code from [BankMCP](https://github.com/noskillish/bankmcp) 0.1.17, and the top of each file says what we have changed. `parity.test.mjs` asks the same made-up bank through BankMCP itself and through this, and every field of BankMCP must be the same here. BankMCP is only installed for that test and is not in the image. Once a week `.github/upstream_changes.sh` looks for new commits in it and makes an issue if its code has changed. Read what has changed before taking a new version.

## Tests

```bash
docker build -t browser ../browser
docker build -t enable-banking .
docker run --rm -u root -v "$PWD:/tests:ro" enable-banking sh -c 'cp -r /tests /tmp/t && cd /tmp/t && npm ci --ignore-scripts && node --test'
```

`fake.mjs` is a made-up Enable Banking and a made-up key vault.

## License

The code from BankMCP is under the MIT License. The text is in the image, at `/app/LICENSE.bankmcp`. The packages have theirs in `/app/node_modules`.
