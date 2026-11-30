import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { createTradeHandlers } from "../../backend/trading-http.mjs";

const directory = process.argv[2];
if (!directory) throw new Error("Pass a temporary directory for synthetic trading data");

function read(key) {
  try { return JSON.parse(readFileSync(join(directory, key), "utf8")); }
  catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

const { live } = createTradeHandlers({
  async check() {},
  async read(key) { return read(key); },
  async write(key, state, etag) {
    // The compare and replace are synchronous within this single test server.
    if (read(key)?.etag !== etag) return false;
    const file = join(directory, key);
    writeFileSync(file + ".tmp", JSON.stringify({ state, etag: randomUUID() }));
    renameSync(file + ".tmp", file);
    return true;
  },
});
const server = createServer((request, response) => {
  if (request.url === "/v1/live") void live(request, response);
  else response.writeHead(404).end();
});
server.listen(0, "127.0.0.1", () => process.send(server.address().port));
