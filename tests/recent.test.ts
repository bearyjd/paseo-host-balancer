import assert from "node:assert/strict";
import { test } from "node:test";
import { createRecentPlacements } from "../server/recent.ts";

function setup() {
  let now = 1_000_000;
  const recent = createRecentPlacements({ now: () => now, sleep: async () => {} });
  return { recent, advance: (ms: number) => void (now += ms) };
}

test("placements are counted per host", () => {
  const { recent } = setup();
  recent.record("a");
  recent.record("a");
  recent.record("b");
  assert.equal(recent.count("a", 120_000), 2);
  assert.equal(recent.count("b", 120_000), 1);
  assert.equal(recent.count("c", 120_000), 0);
});

test("a placement stops counting when the window has passed", () => {
  const { recent, advance } = setup();
  recent.record("a");
  advance(119_999);
  assert.equal(recent.count("a", 120_000), 1);
  advance(1);
  assert.equal(recent.count("a", 120_000), 0);
});

test("counting with a short window forgets nothing", () => {
  const { recent, advance } = setup();
  recent.record("a");
  advance(200_000);
  assert.equal(recent.count("a", 120_000), 0);
  recent.record("b");
  assert.equal(recent.count("a", 300_000), 1);
});

test("release takes back its own placement, once", () => {
  const { recent } = setup();
  const release = recent.record("a");
  recent.record("a");
  release();
  release();
  assert.equal(recent.count("a", 120_000), 1);
});

test("placements are weighed by their task, and counted as one each", () => {
  const { recent } = setup();
  recent.record("a", 3);
  const release = recent.record("a", 0.5);
  assert.deepEqual([recent.count("a", 1000), recent.weight("a", 1000)], [2, 3.5]);
  release();
  assert.deepEqual([recent.count("a", 1000), recent.weight("a", 1000), recent.weight("b", 1000)], [1, 3, 0]);
});

test("a start counts while it is under way, and for a list asked for before it ended", () => {
  const { recent, advance } = setup();
  const ended = recent.begin("a");
  assert.deepEqual([recent.starting("a", 1_000_000), recent.starting("b", 0)], [1, 0]);
  advance(500);
  ended();
  advance(500);
  ended();
  assert.deepEqual([recent.starting("a", 1_000_400), recent.starting("a", 1_000_501)], [1, 0]);
});
