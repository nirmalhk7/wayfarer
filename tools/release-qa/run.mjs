import assert from "node:assert/strict";
import { fork, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

const backendScript = fileURLToPath(new URL("./local-trading.mjs", import.meta.url));
const mobile = fileURLToPath(new URL("../../mobile/", import.meta.url));

async function withBackend(directory, run) {
  const backend = fork(backendScript, [directory]);
  const closed = once(backend, "exit");
  try {
    const [port] = await Promise.race([
      once(backend, "message"),
      closed.then(([code]) => { throw new Error("QA backend exited at startup (" + code + ")"); }),
    ]);
    assert.ok(Number.isInteger(port));
    await run("http://127.0.0.1:" + port);
  } finally {
    backend.kill();
    await closed;
  }
}

async function runApp(directory, origin, command, fault, phase) {
  const app = spawn(process.execPath, [
    "node_modules/jest/bin/jest.js", "--runInBand", "--verbose=false", "--runTestsByPath", "tests/entry-point-career.test.tsx",
    "--testNamePattern=Live " + (command === "cooldown" ? "vehicle cooldown" : "order") + " survives application process death",
  ], {
    cwd: mobile, stdio: ["ignore", "pipe", "inherit"],
    env: { ...process.env, CI: "1", EXPO_OFFLINE: "1", EXPO_PUBLIC_WAYFARER_TRADE_URL: origin,
      WAYFARER_QA_DIRECTORY: directory, WAYFARER_QA_COMMAND: command, WAYFARER_QA_FAULT: fault, WAYFARER_QA_PHASE: phase },
  });
  const output = createInterface({ input: app.stdout });
  let interrupted = false;
  output.on("line", (line) => {
    if (phase === "interrupt" && line === "WAYFARER_QA_ORDER_INTERRUPTED") {
      interrupted = app.kill("SIGKILL");
    } else process.stdout.write(line + "\n");
  });
  const timer = setTimeout(() => app.kill("SIGKILL"), 90_000);
  try {
    const [code, signal] = await once(app, "close");
    if (phase === "interrupt") {
      assert.ok(interrupted && signal === "SIGKILL", "App did not reach the requested interruption");
    } else assert.equal(code, 0, "App recovery failed (" + fault + ", " + (signal ?? code) + ")");
  } finally {
    clearTimeout(timer);
    output.close();
  }
}

for (const [command, fault] of [["trade", "before-commit"], ["trade", "after-commit"], ["arrive", "before-commit"]]) {
  const directory = await mkdtemp(join(tmpdir(), "wayfarer-release-qa-"));
  try {
    await withBackend(directory, (origin) => runApp(directory, origin, command, fault, "interrupt"));
    await withBackend(directory, (origin) => runApp(directory, origin, command, fault, "recover"));
    console.log(`Passed Live ${command} process death ${fault} with a restarted local backend`);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const cooldownDirectory = await mkdtemp(join(tmpdir(), "wayfarer-live-cooldown-"));
try {
  await runApp(cooldownDirectory, "", "cooldown", "after-vehicle", "interrupt");
  await runApp(cooldownDirectory, "", "cooldown", "after-vehicle", "recover");
  console.log("Passed Live vehicle cooldown after application process death");
} finally {
  await rm(cooldownDirectory, { recursive: true, force: true });
}
