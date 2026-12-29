# groceries

[handle-mcp](https://github.com/NJohansen/handle-mcp), which searches in Danish grocery stores and fills the cart, behind HTTP. `server.py` is ours. It:

- answers on port 8080 at `/mcp`, and at `/health`. It has no login of its own, so the app must have one in front.
- only has the tools in `TOOLS`: search, the cart and past orders. handle-mcp can neither order nor pay.
- reads the login of each store in `HANDLE_STORES` from the key vault in `VAULT_URL` with the app's managed identity. The secret has the name of the store, and is `{"email": "...", "password": "..."}`. A new password works within a minute.
- never writes what is searched for, or what the store answers, to the log.

Usage counts to the publisher are off. handle-mcp logs in to a person's account, so read what has changed in it before every update. Version 1.19.0 has been read.

handle-mcp is under the MIT License. The text is in the image, at `/app/LICENSE.handle-mcp`. The other packages have theirs in `/app/.venv/lib/python3.13/site-packages/*.dist-info`.
