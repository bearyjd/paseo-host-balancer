// The setup screen's changes to the settings, and how they are written.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readShown, saveEdit, type SettingsApi, type Shown } from "../client/save.ts";
import { addAll, addEntry, clearSuggestions, mappedPaths, mapEntries, removeEntry, setAutomatic, type Edit } from "../shared/map-edit.ts";
import { createSettingsSchema } from "../shared/settings.ts";
import type { BalancerSettings } from "../shared/types.ts";

const URL_KEY = "https://example.com/owner/repo";
const SCP_KEY = "git@example.com:owner/repo.git";
const OTHER_KEY = "https://example.com/owner/other";

const settings = (projects: object = {}, more: object = {}): BalancerSettings =>
  createSettingsSchema().parse({ projects, ...more });

/** Everything a change must leave alone. */
const full = () =>
  settings(
    {
      [OTHER_KEY]: { build: { path: "/srv/other", tools: ["node"], allowScripts: true } },
      [SCP_KEY]: { test: { path: "/srv/repo", tools: ["cargo"] } },
    },
    { automatic: true, tuning: { localPreference: 3 } },
  );

function values(edit: Edit): BalancerSettings {
  assert.ok(edit.ok, edit.ok ? "" : edit.error);
  // What is written must be settings the daemon takes, with nothing dropped.
  const written = JSON.parse(JSON.stringify(edit.values));
  assert.deepEqual(createSettingsSchema().parse(written), written);
  return edit.values;
}

const refusal = (edit: Edit) => {
  assert.ok(!edit.ok, "the edit was not refused");
  return edit.error;
};

const add = (labels: string[] = ["build"], url = URL_KEY) => ({ url, labels, path: "/srv/build/repo" });

test("add keeps every other value and never allows scripts", () => {
  const before = full();
  const copy = structuredClone(before);
  const after = values(addEntry(before, add()));

  // Under the key form that is already there.
  assert.deepEqual(after.projects[SCP_KEY]!.build, { path: "/srv/build/repo", tools: [] });
  delete after.projects[SCP_KEY]!.build;
  assert.deepEqual(after, copy);
  assert.deepEqual(before, copy);
});

test("add writes a new repository under the key it was given", () => {
  const after = values(addEntry(settings(), add(["build", "second"])));

  assert.deepEqual(after.projects, { [URL_KEY]: { build: { path: "/srv/build/repo", tools: [] } } });
});

test("add refuses to replace an entry, under any form of the repository or label of the host", () => {
  const mapped = full();
  for (const labels of [["test"], ["build", "test"]]) {
    assert.deepEqual(mappedPaths(mapped.projects, URL_KEY, labels), ["/srv/repo"]);
    assert.match(refusal(addEntry(mapped, add(labels))), /already has an entry/);
  }
  assert.deepEqual(mappedPaths(mapped.projects, URL_KEY, ["build"]), []);
  // An absolute path over ssh is another repository.
  assert.deepEqual(mappedPaths(mapped.projects, "ssh://example.com//owner/repo", ["test"]), []);
});

test("add refuses what could not be stored", () => {
  assert.match(refusal(addEntry(settings(), add([]))), /no label/);
  assert.match(refusal(addEntry(settings(), add(["__proto__"]))), /__proto__/);
  for (const url of ["__proto__", "constructor", "/srv/repo"]) {
    assert.match(refusal(addEntry(settings(), add(["build"], url))), /not a repository URL/);
  }
});

test("labels and keys named like object members are plain names", () => {
  const added = values(addEntry(settings({ [URL_KEY]: {} }), add(["constructor"])));
  assert.deepEqual(Object.keys(added.projects[URL_KEY]!), ["constructor"]);
  assert.deepEqual(mappedPaths(settings({ [URL_KEY]: {} }).projects, URL_KEY, ["constructor", "toString"]), []);

  const odd = settings({ constructor: { constructor: { path: "/srv/a" } }, [URL_KEY]: { build: { path: "/srv/b" } } });
  assert.match(refusal(removeEntry(odd, URL_KEY, "constructor")), /no such entry/);
  assert.deepEqual(Object.keys(values(removeEntry(odd, "constructor", "constructor")).projects), [URL_KEY]);
  assert.match(refusal(removeEntry(odd, "constructor", "toString")), /no such entry/);
});

test("remove takes out the pressed entry only, also when another key names the same repository", () => {
  const before = settings(
    {
      [SCP_KEY]: { build: { path: "/srv/a" }, test: { path: "/srv/b" } },
      [URL_KEY]: { build: { path: "/srv/c" } },
      [OTHER_KEY]: { build: { path: "/srv/d" } },
      "ssh://example.com//owner/repo": { build: { path: "/srv/e" } },
      "https://example.com/owner/empty": {},
    },
    { automatic: true },
  );
  const copy = structuredClone(before);
  const after = values(removeEntry(before, URL_KEY, "build"));

  assert.deepEqual(
    mapEntries(after.projects).map((each) => [each.url, each.label]),
    [[SCP_KEY, "build"], [SCP_KEY, "test"], [OTHER_KEY, "build"], ["ssh://example.com//owner/repo", "build"]],
  );
  assert.deepEqual(Object.keys(after.projects).includes(URL_KEY), false);
  assert.deepEqual(Object.keys(after.projects).includes("https://example.com/owner/empty"), true);
  assert.equal(after.automatic, true);
  assert.deepEqual(before, copy);
});

test("removing a key that is no URL leaves the other such keys", () => {
  const before = settings({ "/srv/one": { build: { path: "/srv/a" } }, "/srv/two": { build: { path: "/srv/b" } } });

  assert.deepEqual(Object.keys(values(removeEntry(before, "/srv/one", "build")).projects), ["/srv/two"]);
});

test("setAutomatic keeps the rest", () => {
  const off = values(setAutomatic(full(), false));

  assert.deepEqual(off, { ...full(), automatic: false });
  assert.deepEqual(values(setAutomatic(off, true)), full());
});

type ReadResult = Awaited<ReturnType<SettingsApi["read"]>>;
type WriteResult = Awaited<ReturnType<SettingsApi["write"]>>;

function fakeApi(options: { write?: WriteResult | Error; read?: ReadResult | Error } = {}) {
  const writes: { revision: string; values: any }[] = [];
  let reads = 0;
  const api: SettingsApi = {
    read: async () => {
      reads += 1;
      const read = options.read ?? { status: "ready", revision: "r2", values: settings() as never };
      if (read instanceof Error) throw read;
      return read;
    },
    write: async (input) => {
      writes.push(input);
      const result = options.write ?? { status: "saved", revision: "r3", values: input.values };
      if (result instanceof Error) throw result;
      return result;
    },
  };
  return { api, writes, reads: () => reads };
}

const shown = (): Shown => ({ status: "ready", revision: "r1", values: full() });
const off = (current: BalancerSettings) => setAutomatic(current, false);

test("a save writes the values shown, at the revision they were shown at", async () => {
  const fake = fakeApi();
  const saved = await saveEdit(fake.api, shown(), off);

  assert.deepEqual(fake.writes, [{ revision: "r1", values: { ...full(), automatic: false } }]);
  assert.deepEqual(saved, { shown: { status: "ready", revision: "r3", values: fake.writes[0]!.values }, message: "" });
  assert.equal(fake.reads(), 0);
});

test("a conflict reads again, says so and does not write again", async () => {
  const fake = fakeApi({ write: { status: "conflict", error: "stale" } });
  const saved = await saveEdit(fake.api, shown(), off);

  assert.equal(fake.writes.length, 1);
  assert.equal(saved.shown!.status === "ready" && saved.shown!.revision, "r2");
  assert.match(saved.message, /changed elsewhere, so nothing was saved/);
});

test("a refused or failed write is reported with what is stored now", async () => {
  const refused = await saveEdit(fakeApi({ write: { status: "invalid", error: "bad path" } }).api, shown(), off);
  assert.match(refused.message, /Nothing was saved: bad path/);

  const lost = fakeApi({ write: new Error("socket closed, password=hunter2") });
  const unknown = await saveEdit(lost.api, shown(), off);
  assert.match(unknown.message, /not known whether this was saved/);
  assert.doesNotMatch(unknown.message, /hunter2/);
  assert.equal(lost.writes.length, 1);
  assert.equal(lost.reads(), 1);

  const gone = await saveEdit(fakeApi({ write: new Error("closed"), read: new Error("closed") }).api, shown(), off);
  assert.equal(gone.shown, null);
  assert.match(gone.message, /could not be read again/);
});

test("nothing is written over invalid settings, or for a refused edit", async () => {
  const fake = fakeApi({ read: { status: "invalid", revision: "r9", error: "not JSON" } });
  const invalid = await readShown(fake.api);
  assert.deepEqual(invalid, { status: "invalid", error: "not JSON" });

  assert.match((await saveEdit(fake.api, invalid, off)).message, /invalid, so nothing was saved/);
  const refused = await saveEdit(fake.api, shown(), (current) => addEntry(current, add(["test"])));
  assert.match(refused.message, /Nothing was saved: this host already has an entry/);
  assert.equal(fake.writes.length, 0);
});

const found = (url: string, label: string, path: string, clear = true) => ({ url, labels: [label], path, clear });

test("add all skips what is mapped under another form of the URL or needs a choice, and never replaces", () => {
  const third = found("https://example.com/owner/third", "build", "/srv/third");
  const all = [found(URL_KEY, "test", "/srv/new"), third, found("https://example.com/owner/two", "build", "/srv/2", false)];
  assert.deepEqual(clearSuggestions(full(), all), [third]);
  const added = values(addAll(full(), all));
  assert.deepEqual(added.projects[SCP_KEY], full().projects[SCP_KEY]);
  assert.equal(added.projects["https://example.com/owner/third"]!.build!.path, "/srv/third");
  assert.equal(added.projects["https://example.com/owner/two"], undefined);
  assert.equal(added.tuning.localPreference, 3);
  assert.match(refusal(addAll(added, all)), /nothing is left/);
});

test("a host that cannot be in the map does not keep the others out", () => {
  const all = [found(URL_KEY, "__proto__", "/srv/odd"), found(OTHER_KEY, "build", "/srv/other")];
  assert.deepEqual(mapEntries(values(addAll(settings(), all)).projects).map(({ path }) => path), ["/srv/other"]);
});
