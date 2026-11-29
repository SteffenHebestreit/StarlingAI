/**
 * THE AUTOMATION BROWSER'S WAY OUT REFUSES PRIVATE ADDRESSES, WHEN EACH CONNECTION OPENS.
 *
 * Pages in the agent's Chrome load scripts, images and frames and post forms from inside the
 * stack; the gateway's checks saw only where a navigation went. Every request now goes through
 * docker/browser-egress: a host is resolved once, refused when any of its addresses is private,
 * and the connection goes to the address that was checked. Listed names pass.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import net from "node:net";
// @ts-expect-error — plain .mjs, no types
import { allowList, isPrivateAddress, pickTarget } from "../../../../docker/browser-egress/policy.mjs";
// @ts-expect-error — plain .mjs, no types
import { createEgressProxy, parseAuthority } from "../../../../docker/browser-egress/server.mjs";

type Resolved = Array<{ address: string; family: number }>;

describe("isPrivateAddress", () => {
  it("refuses the ranges a page must not reach, in both families", () => {
    for (const address of ["10.1.2.3", "172.20.0.5", "192.168.1.1", "127.0.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255",
      "::1", "::", "fd00::1", "fe80::1", "ff02::1", "::ffff:192.168.1.1", "64:ff9b::a00:1", "2002:c0a8:101::1", "not-an-address"]) {
      expect(isPrivateAddress(address), address).toBe(true);
    }
  });

  it("lets public addresses through", () => {
    for (const address of ["93.184.215.14", "1.1.1.1", "2606:4700:4700::1111", "::ffff:93.184.215.14"]) {
      expect(isPrivateAddress(address), address).toBe(false);
    }
  });
});

describe("pickTarget", () => {
  const resolver = (table: Record<string, Resolved>) => async (host: string) => table[host] ?? [];

  it("connects to the address it checked, and refuses a name that also resolves privately", async () => {
    const resolve = resolver({
      "shop.example.com": [{ address: "93.184.215.14", family: 4 }],
      "rebind.example.com": [{ address: "93.184.215.14", family: 4 }, { address: "192.168.1.1", family: 4 }],
      "router.example.com": [{ address: "192.168.1.1", family: 4 }],
    });

    expect(await pickTarget("shop.example.com", allowList(""), resolve)).toEqual({ address: "93.184.215.14", family: 4 });
    expect(await pickTarget("rebind.example.com", allowList(""), resolve)).toMatchObject({ refused: expect.stringMatching(/private/) });
    expect(await pickTarget("router.example.com", allowList(""), resolve)).toMatchObject({ refused: expect.stringMatching(/private/) });
    expect(await pickTarget("192.168.1.1", allowList(""), resolve)).toMatchObject({ refused: expect.stringMatching(/private/) });
    expect(await pickTarget("[::1]", allowList(""), resolve)).toMatchObject({ refused: expect.stringMatching(/private/) });
    expect(await pickTarget("nowhere.example.com", allowList(""), resolve)).toMatchObject({ refused: expect.stringMatching(/does not resolve/) });
  });

  it("lets a listed name through whatever it resolves to", async () => {
    const resolve = resolver({ gateway: [{ address: "172.30.0.4", family: 4 }] });

    expect(await pickTarget("Gateway", allowList("gateway, www.shop.test"), resolve)).toEqual({ address: "172.30.0.4", family: 4 });
  });

  it("reads CONNECT authorities, IPv6 included", () => {
    expect(parseAuthority("shop.example.com:443")).toEqual({ host: "shop.example.com", port: 443 });
    expect(parseAuthority("[2606:4700::1111]:443")).toEqual({ host: "[2606:4700::1111]", port: 443 });
    expect(parseAuthority("shop.example.com")).toBeUndefined();
    expect(parseAuthority("shop.example.com:99999")).toBeUndefined();
  });
});

describe("the proxy", () => {
  let site: http.Server;
  let echo: net.Server;
  let proxy: http.Server;
  let sitePort = 0;
  let echoPort = 0;
  let proxyPort = 0;
  const refusals: string[] = [];

  beforeAll(async () => {
    site = http.createServer((req, res) => res.end(`site saw ${req.headers.host}${req.url}`));
    echo = net.createServer((socket) => socket.pipe(socket));
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
    sitePort = (site.address() as net.AddressInfo).port;
    echoPort = (echo.address() as net.AddressInfo).port;
    // "allowed.test" stands for a listed name (the gateway); "lan.test" for a page's LAN target.
    const resolve = async (host: string): Promise<Resolved> => ({
      "allowed.test": [{ address: "127.0.0.1", family: 4 }],
      "lan.test": [{ address: "192.168.1.1", family: 4 }],
    } as Record<string, Resolved>)[host] ?? [];
    proxy = createEgressProxy({ allowed: allowList("allowed.test"), resolve, log: (line: string) => refusals.push(line) });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    proxyPort = (proxy.address() as net.AddressInfo).port;
  });

  afterAll(async () => {
    for (const server of [proxy, site, echo]) await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  /** Sends a CONNECT for `authority`, then `payload` through the tunnel; resolves with everything the client got back. */
  const tunnel = (authority: string, payload: string) => new Promise<string>((resolve) => {
    const socket = net.connect(proxyPort, "127.0.0.1", () => socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`));
    let received = "";
    socket.on("data", (chunk) => {
      received += chunk.toString();
      if (received.includes("200 Connection Established") && !received.includes(payload)) socket.write(payload);
      if (received.includes(payload)) socket.end();
    });
    socket.on("close", () => resolve(received));
  });

  it("tunnels to a listed name, and answers 403 to a private one without connecting", async () => {
    expect(await tunnel(`allowed.test:${echoPort}`, "hello through the tunnel")).toContain("hello through the tunnel");

    const refused = await tunnel("lan.test:80", "never sent");
    expect(refused).toMatch(/^HTTP\/1\.1 403/);
    expect(refused).not.toContain("never sent");
    expect(refusals.some((line) => line.includes("lan.test"))).toBe(true);
  });

  it("proxies plain http to a listed name with its Host, and refuses a private one", async () => {
    const get = (url: string) => new Promise<{ status: number; body: string }>((resolve) => {
      http.get({ host: "127.0.0.1", port: proxyPort, path: url, headers: { host: new URL(url).host } }, (res) => {
        let body = "";
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      });
    });

    expect(await get(`http://allowed.test:${sitePort}/status?id=7`)).toEqual({ status: 200, body: `site saw allowed.test:${sitePort}/status?id=7` });
    expect((await get("http://lan.test/admin")).status).toBe(403);
  });
});
