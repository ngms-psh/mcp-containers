// A proxy for one login. The browser only knows this one, and it only lets the login's own
// addresses through to the tunnel. A redirect, a script or a frame can't get past it.
import http from "node:http";
import net from "node:net";

export const within = (host, names) =>
  names.some((name) => host === name || host.endsWith(`.${name}`));

/** Only HTTPS to `allowed` is let through. */
export async function openGate(allowed, tunnel) {
  const open = new Set();
  const track = (socket) => {
    open.add(socket);
    socket.on("close", () => open.delete(socket));
    socket.on("error", () => socket.destroy());
  };
  const server = http.createServer((_, response) => response.writeHead(403).end());
  server.on("connection", track);
  server.on("connect", (request, browser, head) => {
    const [host, port] = request.url.toLowerCase().split(":");
    if (port !== "443" || !within(host, allowed)) {
      browser.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const { hostname, port: tunnelPort } = new URL(tunnel);
    const out = net.connect(Number(tunnelPort), hostname);
    track(out);
    out.on("connect", () => {
      out.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n\r\n`);
      if (head.length) out.write(head);
      browser.pipe(out).pipe(browser); // the tunnel's own answer goes to the browser as it is
    });
    out.on("close", () => browser.destroy());
    browser.on("close", () => out.destroy());
  });
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  return {
    address: `http://127.0.0.1:${server.address().port}`,
    close() {
      server.close();
      for (const socket of open) socket.destroy();
    },
  };
}

/** Whether the tunnel says that the home network is up. */
export function tunnelIsUp(tunnel) {
  const { hostname, port } = new URL(tunnel);
  return new Promise((resolve) => {
    const request = http.get(
      { host: hostname, port, path: "http://tunnel.invalid/status", timeout: 8_000 },
      (response) => {
        response.resume();
        resolve(response.statusCode === 200);
      },
    );
    request.on("timeout", () => request.destroy());
    request.on("error", () => resolve(false));
  });
}
