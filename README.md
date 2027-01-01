# mcp-containers

Container images for MCP servers that we host ourselves, and for what they need to run. GitHub Actions builds each image that is changed and publishes it to GitHub Container Registry, and it is deployed by its digest.

| Image | |
| --- | --- |
| [`tunnel`](tunnel) | Sends the traffic of a browser through a home network over WireGuard |
| [`browser`](browser) | Microsoft's browser with an MCP server, which only reaches the internet through the tunnel |
| [`groceries`](groceries) | Searches in Danish grocery stores and fills the cart |
| [`mitid`](mitid) | Logs a person in with MitID and a code display |
| [`enable-banking`](enable-banking) | Reads a person's bank accounts |
| [`digital-post`](digital-post) | Reads a person's mail in Digital Post and e-Boks |

## Layout

Each server has its own folder with:

- a `Dockerfile`
- the server's version, pinned with a lockfile
- the original license text of the server and of anything copied from it, which is also included in the image
- our own code for that server, if any

## Updates

Dependabot looks for new versions once a week. An npm package must be seven days old first, unless the update fixes a vulnerability. Updates from Dependabot are tested in GitHub Actions. When the tests pass, small updates are merged and published automatically (`.github/small_update.sh`). Larger ones, and new versions of GitHub Actions and `handle-mcp`, wait for a person. BankMCP and digitalpost-mcp are not looked for. Instead, `.github/upstream_changes.sh` makes an issue when their code has changed, see [`enable-banking`](enable-banking) and [`digital-post`](digital-post).

The tag `main` is always the newest image that passed, and it is deployed without anyone looking at it first. A change here must therefore work with the programs that already use the container.

## One ID through all the logs

Send `X-Correlation-Id` with ten random lowercase letters to any of the apps but `tunnel`, and it is in the log line of the call as `correlation_id`. `mitid` sends it on to `browser` and `digital-post`. Then one search finds all that happened in one phone call. Anything else in the header is left out.

## Tests

A change is tested once, and only the images it is in. Our own changes are tested before the merge, on the computer where they are made. GitHub Actions doesn't test them again, neither on the pull request nor after the merge. There, the images that are changed are built, started and published.

```
.github/images.sh test
```

It finds the images that are not as on main, and runs their tests. Files that have passed are not tested again.

Write in the pull request what was tested. Don't merge a change that has not been.

## This repository is public

Never commit any of these, and never build them into an image or print them in a build log:

- passwords, tokens, API keys or certificates
- names, phone numbers, email addresses, postal addresses or health data
- names of cloud tenants, subscriptions or resources

Configuration is given to the container when it runs. Secrets come from the server's own key vault. Tests use made-up data.

Commits must use a `noreply` address. Merging a pull request on GitHub writes the account's address into the commit unless [Keep my email addresses private](https://docs.github.com/en/account-and-profile/how-tos/email-preferences/setting-your-commit-email-address) is on.

## License

The third-party servers keep their own licenses, found in their folders. No license has been chosen for our own code yet.
