// A stand-in for the `BROWSER` binding: the real Puppeteer client drives a real
// local Chromium, and every host name resolves to one synthetic HTTPS server.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";

export interface Answer {
  redirect?: string;
  status?: number;
  html?: string;
  /** Accepts the request and never answers it. */
  silent?: boolean;
}

/** A key and certificate for this process only. Chromium is told to accept it. */
function certificate(directory: string): { key: Bun.BunFile; cert: Bun.BunFile } {
  const [key, cert] = [join(directory, "key.pem"), join(directory, "cert.pem")];
  const made = Bun.spawnSync(
    ["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1"].concat(
      ["-nodes", "-days", "2", "-subj", "/CN=synthetic.invalid", "-keyout", key, "-out", cert],
    ),
  );
  if (!made.success) throw new Error("openssl could not make a test certificate");
  return { key: Bun.file(key), cert: Bun.file(cert) };
}

async function debuggerAddress(stderr: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let seen = "";
  for await (const chunk of stderr) {
    seen += decoder.decode(chunk, { stream: true });
    const address = /DevTools listening on (ws:\S+)/u.exec(seen)?.[1];
    if (address) return address;
  }
  throw new Error("Chromium ended before it listened");
}

export function browserRun(
  answer: (method: string, url: string, body: string, userAgent: string) => Answer,
) {
  const directory = mkdtempSync(join(tmpdir(), "yodobashi-browser-"));
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    tls: certificate(directory),
    async fetch(request) {
      const { redirect, status, html, silent } = answer(
        request.method,
        request.url.replace(`:${server.port}/`, "/"),
        await request.text(),
        request.headers.get("user-agent") ?? "",
      );
      if (silent) return new Promise<Response>(() => {});
      const headers = { "cache-control": "no-store", "content-type": "text/html; charset=utf-8" };
      return redirect
        ? new Response(null, { status: status ?? 302, headers: { ...headers, location: redirect } })
        : new Response("<!doctype html><meta charset=utf-8>" + html, {
            status: status ?? 200,
            headers,
          });
    },
  });
  const running = new Set<Bun.Subprocess>();
  let launched = 0;

  async function connect(): Promise<WebSocket & { accept(): void }> {
    const browser = Bun.spawn(
      [
        process.env["CHROMIUM_PATH"] ?? chromium.executablePath(),
        "--headless",
        "--no-sandbox",
        "--disable-gpu",
        "--disable-background-networking",
        "--disable-component-update",
        "--no-first-run",
        // Never the real provider, not even through a proxy of the environment.
        "--no-proxy-server",
        "--remote-debugging-port=0",
        "--ignore-certificate-errors",
        `--host-resolver-rules=MAP * 127.0.0.1:${server.port}`,
        `--user-data-dir=${join(directory, String(launched++))}`,
      ],
      { stdout: "ignore", stderr: "pipe" },
    );
    running.add(browser);
    void browser.exited.then(() => running.delete(browser));
    const socket = new WebSocket(await debuggerAddress(browser.stderr));
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve);
      socket.addEventListener("error", reject);
    });
    return Object.assign(socket, { accept() {} });
  }

  return {
    binding: {
      // Puppeteer posts for a new session, then opens its WebSocket.
      fetch: async (_url: string, init?: RequestInit) =>
        init?.method === "POST"
          ? Response.json({ sessionId: "synthetic" })
          : { status: 101, webSocket: await connect() },
    } as unknown as BrowserRun,
    /** Resolves once every browser a session opened has ended. */
    async closed() {
      await Promise.all([...running].map((browser) => browser.exited));
    },
    async stop() {
      for (const browser of running) browser.kill();
      await Promise.all([...running].map((browser) => browser.exited));
      await server.stop(true);
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
