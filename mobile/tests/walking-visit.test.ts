import assert from "node:assert/strict";
import test from "node:test";

import { createWalkingVisit } from "../src/location/walkingVisit.ts";

test("the vehicle cooldown uses elapsed time even when the wall clock advances", (t) => {
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  const walking = createWalkingVisit();
  const port = "fictional-port";
  const start = 1_000_000;
  walking.activity("vehicle", start, start);
  walking.suspend();

  function observe(north: number, now: number) {
    walking.activity("walking", now, now);
    return walking.observe(port, {
      latitude: north, longitude: 0, timestamp: now, accuracy: 1, speed: 2,
    }, now);
  }

  // The wall clock jumped ahead by a minute. These four fixes still arrive during the cooldown.
  const wall = start + 60_000;
  for (let step = 1; step <= 4; step++) {
    elapsed = step * 5_000;
    assert.equal(observe(step * 0.00007, wall + elapsed), 0);
  }

  elapsed = 30_000;
  assert.equal(observe(0, wall + elapsed), 0);
  elapsed = 35_000;
  assert.equal(observe(0.00007, wall + elapsed), 0);
  elapsed = 40_000;
  assert.equal(observe(0.00014, wall + elapsed), 0);
  elapsed = 45_000;
  assert.equal(observe(0.00021, wall + elapsed), wall + 55_000);
});

test("a delayed motion report cannot extend walking across expired motion evidence", () => {
  const walking = createWalkingVisit();
  const now = 1_000_000;
  walking.activity("walking", now, now);
  assert.equal(walking.activity("walking", now + 11_000, now + 15_000), true);
});
