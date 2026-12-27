import fs from "node:fs";
import http from "node:http";
import net from "node:net";

type Rule = { host: string; port: number; literal: boolean };

const USAGE = `usage: proxy serve <socket> <host>[:<port>]...
       proxy run <port> <socket> [--] <command> [<arg>]...`;

const NAME = /^[a-z0-9-]+(\.[a-z0-9-]+)*$/;
const LITERAL = /^[0-9a-f:.]+$/;
const PORT = /^[0-9]{1,5}$/;

function usage(): never {
  console.error(USAGE);
  process.exit(2);
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function exitWithParent(code: number) {
  const parent = process.ppid;
  setInterval(() => process.ppid !== parent && process.exit(code), 1000).unref();
}

function address(host: string, port: string | undefined, canonical: (ip: string) => string): Rule | null {
  if (port === undefined || !PORT.test(port) || Number(port) < 1 || Number(port) > 65535) return null;
  host = host.toLowerCase().replace(/\.$/, "");
  if (LITERAL.test(host) && net.isIP(host)) return { host: canonical(host), port: Number(port), literal: true };
  return NAME.test(host) ? { host, port: Number(port), literal: false } : null;
}

function split(authority: string, canonical: (ip: string) => string, fallback?: string): Rule | null {
  const bracketed = /^\[([^\]]*)\](?::(.*))?$/.exec(authority);
  if (bracketed) return address(bracketed[1], bracketed[2] ?? fallback, canonical);
  if (authority.startsWith("[")) return null;
  const parts = authority.split(":");
  if (parts.length > 2) return null;
  return address(parts[0], parts[1] ?? fallback, canonical);
}

function allowed(rules: Rule[], found: Rule) {
  return rules.some(
    (rule) =>
      rule.port === found.port &&
      (found.host === rule.host || (!rule.literal && found.host.endsWith(`.${rule.host}`))),
  );
}

function refuse(socket: net.Socket, status: string, reason: string) {
  socket.end(`HTTP/1.1 ${status}\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${reason}\n`);
}

function splice(a: net.Socket, b: net.Socket) {
  const close = () => {
    a.destroy();
    b.destroy();
  };
  for (const socket of [a, b]) {
    socket.on("error", close);
    socket.on("close", close);
  }
  a.pipe(b);
  b.pipe(a);
}

async function serve(path: string, entries: string[]) {
  const ipaddr = (await import("ipaddr.js@2.2.0")).default;
  const canonical = (ip: string) => ipaddr.parse(ip).toString();
  const rules = entries.map(
    (entry) => split(entry, canonical, "443") ?? fail(`bad host ${JSON.stringify(entry)}: use <host> or <host>:<port>`),
  );
  const server = http.createServer({ maxHeaderSize: 16384 }, (_request, response) => {
    response.writeHead(405, { "Content-Type": "text/plain", Connection: "close" });
    response.end("the sandbox proxy only tunnels HTTPS with CONNECT\n");
  });
  server.headersTimeout = 30_000;
  server.requestTimeout = 30_000;
  server.on("clientError", (error: NodeJS.ErrnoException, socket: net.Socket) => {
    if (!socket.writable) return socket.destroy();
    if (error.code === "HPE_INVALID_URL") refuse(socket, "403 Forbidden", "not on the sandbox allow-list");
    else socket.destroy();
  });
  server.on("connect", (request: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
    socket.on("error", () => socket.destroy());
    const target = request.url ?? "";
    const found = split(target, canonical);
    if (!found || !allowed(rules, found)) return refuse(socket, "403 Forbidden", `not on the sandbox allow-list: ${target}`);
    const upstream = net.connect({ host: found.host, port: found.port, timeout: 15_000 });
    const unreachable = (reason: string) => {
      upstream.destroy();
      refuse(socket, "502 Bad Gateway", `cannot reach ${found.host}:${found.port}: ${reason}`);
    };
    upstream.once("timeout", () => unreachable("timed out"));
    upstream.once("error", (error) => unreachable(error.message));
    upstream.once("connect", () => {
      upstream.removeAllListeners("timeout").removeAllListeners("error").setTimeout(0);
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      splice(socket, upstream);
    });
  });
  exitWithParent(0);
  process.on("SIGTERM", () => process.exit(0));
  server.listen(path, () => fs.chmodSync(path, 0o600));
}

function forward(port: number, path: string) {
  const server = net.createServer((client) => {
    const upstream = net.connect(path);
    upstream.once("error", () => client.destroy());
    upstream.once("connect", () => splice(client, upstream));
  });
  server.listen(port, "127.0.0.1", () => {
    fs.writeSync(1, "ready\n");
    fs.closeSync(1);
  });
  exitWithParent(0);
}

async function run(port: string, path: string, command: string[]) {
  const forwarder = Bun.spawn([process.execPath, import.meta.path, "forward", port, path], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    detached: true,
  });
  const ready = await new Response(forwarder.stdout).text();
  if (ready !== "ready\n") fail(`cannot listen on 127.0.0.1:${port}`);
  forwarder.unref();
  const file = Bun.which(command[0]) ?? fail(`cannot run ${command[0]}: No such file or directory`);
  process.execve!(file, command, process.env);
}

const [mode, ...rest] = process.argv.slice(2);
if (mode === "serve" && rest.length >= 2) {
  await serve(rest[0], rest.slice(1));
} else if (mode === "forward" && rest.length === 2) {
  forward(Number(rest[0]), rest[1]);
} else if (mode === "run" && rest.length >= 3 && PORT.test(rest[0])) {
  const command = rest[2] === "--" ? rest.slice(3) : rest.slice(2);
  if (command.length === 0) usage();
  await run(rest[0], rest[1], command);
} else {
  usage();
}
