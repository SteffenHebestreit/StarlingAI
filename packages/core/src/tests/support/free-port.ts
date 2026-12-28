import { createServer } from "node:net";

/**
 * A TCP port on 127.0.0.1 that is free right now, as the OS hands one out for port 0. A test that
 * starts a gateway or a stub server takes its port here, not as a random number in a fixed range: such
 * ranges overlap between files that run at the same time and meet ports still held from an earlier
 * test (EADDRINUSE), and on Windows they can fall into a range the system reserves.
 */
export function freeTestPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close((err) => {
        if (err) reject(err);
        else if (port > 0) resolve(port);
        else reject(new Error("the OS handed out no port"));
      });
    });
  });
}
