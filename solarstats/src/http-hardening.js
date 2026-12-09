/**
 * HTTP settings for running behind Caddy, and JSON for every /api error.
 */

/** Node must keep idle upstream sockets open longer than Caddy (2 min default). */
export const KEEP_ALIVE_TIMEOUT_MS = 125_000;

/**
 * Behind Caddy, keep idle upstream sockets open longer than Caddy does, so
 * Caddy never reuses a socket that Node is closing at the same moment. With
 * Node's 5 s default the two can cross: Caddy writes a request into a socket
 * Node has just closed, gets "read: connection reset by peer" and answers
 * 502 — and cannot retry a POST such as /api/garage/open.
 */
export function hardenServer(server, log = console) {
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = KEEP_ALIVE_TIMEOUT_MS + 1000;
  server.on("clientError", (err, socket) => {
    log.warn(`[http] client error ${err?.code || ""}: ${err?.message || err}`);
    if (socket.writable && !socket.writableEnded && err?.code !== "ECONNRESET") {
      const body = JSON.stringify({ error: "bad_request" });
      socket.end(
        `HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      );
    } else {
      socket.destroy();
    }
  });
  return server;
}

/** Express error handler: errors on /api routes get JSON, never the HTML page. */
export function apiJsonErrors(err, req, res, next) {
  if (!req.path.startsWith("/api/")) return next(err);
  const status = err?.status || err?.statusCode || 500;
  console.warn(`[api] ${req.method} ${req.path} -> ${status}: ${err?.type || err?.message || err}`);
  if (res.headersSent) return res.end();
  const error =
    err?.type === "entity.parse.failed"
      ? "bad_json"
      : err?.type === "entity.too.large"
        ? "too_large"
        : status < 500
          ? "bad_request"
          : "server_error";
  return res.status(status).json({ error });
}
