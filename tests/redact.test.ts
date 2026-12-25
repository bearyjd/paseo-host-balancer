import assert from "node:assert/strict";
import { test } from "node:test";
import { errorText, redact } from "../shared/redact.ts";

test("passwords, tokens and connection strings are redacted", () => {
  // Built here, so that no scanner takes the fixture for a real token.
  const shaped = `ghp_${"s3cret".repeat(6)}`;
  const texts = [
    "fatal: https://user:s3cret@example.com/r.git not found",
    "clone https://s3cret@example.com/r.git failed",
    "postgres://app:s3/cret@db:5432/x refused",
    "tcp://tower:6767?ssl=true&password=s3cret closed",
    "relay://relay.example:443/abc?key=s3cret closed",
    "open https://app.paseo.sh/#offer=s3cret failed",
    "open paseo://pair#connect=s3cret failed",
    "bad subprotocol paseo.bearer.s3cret",
    "Authorization: Bearer s3cret rejected",
    "Authorization: Basic s3cret== rejected",
    "Server=db;User Id=app;Password=s3cret;",
    "host=db pwd='s3 cret' port=1",
    '{"access_token":"s3cret","ok":false}',
    "GITHUB_TOKEN=s3cret was refused",
    "the daemon said api-key: s3cret",
    `refused ${shaped}`,
  ];
  for (const text of texts) assert.doesNotMatch(redact(text), /s3|cret/, text);
});

test("a long error is cut before a word, in little time", () => {
  assert.equal(errorText("a.".repeat(200_000)), "[cut]");
  const started = performance.now();
  errorText("a://a: ".repeat(100_000));
  assert.ok(performance.now() - started < 1000);
  const text = errorText(`${"x ".repeat(1990)}https://user:s3cret-${"y".repeat(100)}@example.com`);
  assert.match(text, /x \[cut\]$/);
  assert.doesNotMatch(text, /s3cret/);
});

test("a quoted secret is not left bare by the cut", () => {
  for (const secret of ['password="', "token: '", '{"passphrase": "']) {
    for (let before = 3900; before < 4000; before += 7) {
      const text = errorText(`${"x".repeat(9)} `.repeat(400).slice(0, before) + ` ${secret}alpha bravo charlie delta echo foxtrot" end`.padEnd(400));
      assert.doesNotMatch(text, /alpha|bravo|charlie|delta|echo/, `${secret} at ${before}`);
    }
  }
});

test("a lone quote in a message that was not cut hides nothing", () => {
  for (const quote of ["'", '"']) {
    const text = `SyntaxError: Unexpected token: ${quote} at position 4 of paseo.json. Fix the file and retry.`;
    assert.equal(errorText(text), text);
  }
});

test("a quoted secret in a text that somebody else cut is not shown", () => {
  for (const text of ['closed: password="hunter2', "closed: token: 'hunter2 more", '{"passphrase": "hunter2 more']) {
    assert.doesNotMatch(errorText(text), /hunter2|more/, text);
  }
});

test("what a reader needs is kept", () => {
  for (const text of [
    "agent 0b9c2f1e-7a43-4b1d-9d0a-3f2e5c6b7a81 not found",
    `the new worktree is at ${"a".repeat(40)}, not ${"b".repeat(40)}`,
    "cannot reach ssh://tower:22/srv/repo (ECONNREFUSED)",
    "Unexpected token '<' in JSON at position 0",
  ]) {
    assert.equal(redact(text), text);
  }
});

test("anything thrown is redacted", () => {
  assert.equal(errorText(new Error("password=s3cret")), "password=[redacted]");
  assert.equal(errorText("token=s3cret"), "token=[redacted]");
});
