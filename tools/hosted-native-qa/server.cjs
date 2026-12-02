const { fork } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const { createServer, request } = require("node:http");
const { join } = require("node:path");

const directory = process.argv[2];
const backend = fork(join(__dirname, "../release-qa/local-trading.mjs"), [directory]);
let client;
backend.once("message", (port) => {
  createServer((incoming, response) => {
    if (incoming.method === "GET" && incoming.url === "/qa-ready") {
      console.log(`readiness probe HTTP/${incoming.httpVersion} from ${incoming.socket.remoteAddress}`);
      response.writeHead(200, { "Content-Length": 5, Connection: "close" });
      return response.end("ready");
    }
    if (incoming.url !== "/v1/live") return response.writeHead(404).end();
    const auth = incoming.headers.authorization;
    if (!client && /^Bearer [a-f0-9]{64}$/.test(auth || "")) {
      client = auth;
      writeFileSync(join(directory, "client"), auth, { mode: 0o600 });
    }
    const target = request({ hostname: "127.0.0.1", port, method: incoming.method, path: incoming.url, headers: incoming.headers },
      (upstream) => { response.writeHead(upstream.statusCode, upstream.headers); upstream.pipe(response); });
    target.on("error", () => response.writeHead(502).end());
    incoming.pipe(target);
  }).listen(48937, "127.0.0.1", () => console.log("Listening on 127.0.0.1:48937"));
});
process.on("SIGTERM", () => { backend.kill(); process.exit(); });
