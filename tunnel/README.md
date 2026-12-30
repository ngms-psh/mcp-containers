# tunnel

An HTTP proxy that sends everything through a home network over WireGuard. It runs as a sidecar beside a [browser](../browser), so sites see the address of the home network. The browser only knows the address of the proxy.

- One client of the WireGuard server for each running container. Two with the same key interrupt each other.
- Names are looked up through the tunnel, by [Quad9](https://www.quad9.net). Only the address of the home network itself is looked up outside it.
- Only public IPv4 addresses are reached, on port 80, 443 and from 1024 up. The home's own public address is refused. The address that was checked is the one connected to.
- If the home network is down, nothing goes another way. A page fails after 6 seconds, and connections that are already open are closed.
- The address of the home network is looked up once, when the container starts. Start it again if the address changes.
- Nothing about the sites is logged.

It is a userspace program and needs no special rights.

## Settings

| Variable | |
| --- | --- |
| `WIREGUARD_CONFIG` | The client's WireGuard file. It is a key, so give it as a secret and only to this container. `DNS` and `AllowedIPs` are ignored |
| `CHECK_VAULT_URL` | Turns the image into the server that [tests a file](#does-the-file-work). The other two are then not used |
| `LISTEN` | Where the proxy listens. `127.0.0.1:3128` if not set, so only containers in the same app reach it |

## Is it us or the site?

A browser shows the same error for a site that is down and a home network that is down. Open `http://tunnel.invalid/status` in the browser to tell them apart: it answers `200 up` or `503 down`.

A refused address gives `403`, and one that does not answer gives `502`.

## Does the file work?

With `CHECK_VAULT_URL` set, the same image is instead a small server on port 8080 that tests a file. It has no login of its own, so put one in front.

`POST /check` reads the secret `wireguard` from that Azure Key Vault with the container app's managed identity, opens the tunnel, asks a site which address it sees and closes it again. A file in the body is tested instead of the one in the key vault. Someone else using the same file at that moment is interrupted.

```json
{"works": false, "reason": "no_answer", "same_address": false}
```

| `reason` | |
| --- | --- |
| `no_file`, `bad_file` | There is no file, or it is not a WireGuard file |
| `no_address` | The name of the home network in the file was not found |
| `no_answer` | The WireGuard server did not answer. It is off, or it does not know the key |
| `no_internet` | The WireGuard server answers, but Quad9 is not reached through it. Most likely a firewall lets nothing out |
| `no_page` | The internet is reached, but the site did not answer |

## Tests

`go test .` starts a made-up home network in the same process. The test of both images together needs Docker:

```bash
docker build -t tunnel . && docker build -t browser ../browser
go test -tags browser .
```
