// The platform stops an idle container with SIGTERM. Node ignores it as PID 1
// unless it is handled, so exit code 0, not the signal, is what proves that the
// server handles it itself. A rollout sends SIGTERM too, and waits.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import net from "node:net";
import test from "node:test";
import { fileURLToPath } from "node:url";

const freePort = async () => {
  const probe = net.createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  probe.close();
  await once(probe, "close");
  return port;
};
const accepts = (port) =>
  new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });

async function start(context) {
  const port = await freePort();
  const server = spawn(
    process.execPath,
    [fileURLToPath(new URL("../container/server.mjs", import.meta.url))],
    { env: { PATH: process.env.PATH, PORT: String(port) }, stdio: "ignore" },
  );
  context.after(() => server.kill("SIGKILL"));
  const exited = once(server, "exit");
  while (!(await accepts(port))) {
    assert.equal(server.exitCode, null);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return { port, server, exited };
}

test("an idle server exits by itself on SIGTERM", { timeout: 30_000 }, async (context) => {
  const { server, exited } = await start(context);
  server.kill("SIGTERM");
  assert.deepEqual(await exited, [0, null]);
});

test("a server that is collecting answers first", { timeout: 30_000 }, async (context) => {
  const { port, server, exited } = await start(context);
  const request = http.request({ port, host: "127.0.0.1", path: "/collect", method: "POST" });
  const answered = once(request, "response");
  // The body is still arriving, so the request is under way.
  request.write("{");
  await new Promise((resolve) => setTimeout(resolve, 200));
  server.kill("SIGTERM");
  while (await accepts(port)) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(server.exitCode, null);
  // Not a valid request: it is refused before any browser starts.
  request.end();
  const [response] = await answered;
  let body = "";
  for await (const chunk of response) body += chunk;
  assert.match(body, /invalid|request-json/u);
  assert.deepEqual(await exited, [0, null]);
});
