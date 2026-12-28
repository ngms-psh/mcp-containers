# browser

[Playwright MCP](https://github.com/microsoft/playwright-mcp) from Microsoft with our settings. All traffic goes to the [tunnel](../tunnel) in the same app, and the browser has no other way out:

- Addresses inside the container also go to the tunnel, which refuses them.
- WebRTC does not use UDP, because it would go around the tunnel. The test in `tunnel/browser_test.go` shows it, and also that no name is looked up outside.

The containers in an app share a network, so this is a setting in the browser and not a firewall. Run nothing else in the app that reaches the internet.

The server answers on port 8931 at `/mcp`. It has no login of its own, so the app must have one in front.
