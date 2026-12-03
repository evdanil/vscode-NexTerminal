import type { Duplex } from "node:stream";

/**
 * Pipes a tunnel client and the stream carrying it into each other, and takes
 * the pair down together.
 *
 * `pipe()` alone forwards only a clean end. A client that resets, or a stream
 * that errors, leaves its partner open: on a shared tunnel the SSH channel of
 * a reset client stayed open on the pooled connection, its remote target kept
 * streaming into nowhere, until the tunnel stopped; and a local socket whose
 * channel had closed stayed half-open, out of the tunnel's reach, holding
 * Stop until the client hung up.
 *
 * So once one side is closed for good, the other is destroyed too. A side
 * that errored or closed without a clean end is abrupt: its partner goes at
 * once, as nothing it holds can still be delivered. A side that ended cleanly
 * has already ended its partner through the pipe; the partner is destroyed
 * only once it has written out what it holds, so a graceful close never
 * truncates the last bytes still on their way. An end alone (a half-close)
 * destroys nothing: until that side closes, the other may keep sending.
 */
export function joinStreams(a: Duplex, b: Duplex): void {
  a.pipe(b);
  b.pipe(a);
  const afterClose = (closed: Duplex, partner: Duplex) => (): void => {
    if (!closed.readableEnded || partner.writableFinished) {
      partner.destroy();
      return;
    }
    partner.once("finish", () => partner.destroy());
  };
  a.once("close", afterClose(a, b));
  b.once("close", afterClose(b, a));
  // Listening also keeps a reset from surfacing as an unhandled 'error'.
  a.on("error", () => b.destroy());
  b.on("error", () => a.destroy());
}
