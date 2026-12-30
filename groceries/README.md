# groceries

[handle-mcp](https://github.com/NJohansen/handle-mcp), which searches in Danish grocery stores and fills the cart, behind HTTP. `server.py` is ours. It:

- answers on port 8080 at `/mcp`, and at `/health`, which needs no token.
- checks the signature, issuer, audience, tenant and time of the token from Entra ID with [PyJWT](https://github.com/jpadilla/pyjwt), and that it belongs to `CALLER`. Entra ID in front of the app must check it too, so one mistake is not enough to get in.
- only has the tools in `TOOLS`: search, the cart and past orders. handle-mcp can neither order nor pay.
- reads the login of each store in `HANDLE_STORES` from the key vault in `VAULT_URL` with the app's managed identity. The secret has the name of the store, and is `{"email": "...", "password": "..."}`. A new password works within a minute.
- never writes what is searched for, or what the store answers, to the log.

| Variable | |
| --- | --- |
| `TENANT_ID` | The Entra ID tenant that the caller comes from |
| `CLIENT_ID` | The app registration of this app. It must use version 2 tokens |
| `CALLER` | The object ID of the only identity that may use the tools. Everyone else gets `403` |
| `VAULT_URL` | The Azure Key Vault with the logins |
| `HANDLE_STORES` | The stores, with a comma between them |

It does not start without the first three.

Usage counts to the publisher are off. handle-mcp logs in to a person's account, so read what has changed in it before every update. Version 1.19.0 has been read.

handle-mcp is under the MIT License. The text is in the image, at `/app/LICENSE.handle-mcp`. The other packages have theirs in `/app/.venv/lib/python3.13/site-packages/*.dist-info`.
