// What a start is creating on a remote host, kept on disk until the start completes or its cleanup
// succeeds, so that the next plugin start can archive what was left. Tests: tests/records.test.ts
//
// One file per start, not one shared file: after a reload the old plugin process may still be
// writing while the new one reads, and two writers of one file can lose each other's records.
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { StartRecord, StartRecords } from "../shared/types.ts";

const id = z.string().regex(/^[\w.-]{1,200}$/);
const recordSchema = z.strictObject({
  nonce: id,
  serverId: id,
  workspaceId: id,
  agentId: id.optional(),
  at: z.number().int().nonnegative(),
});

/** Where the daemon keeps its own state, resolved as the daemon does it. */
function paseoHome(env: NodeJS.ProcessEnv = process.env): string {
  return resolve((env.PASEO_HOME ?? "~/.paseo").replace(/^~(?=\/|$)/, homedir()));
}

const dataDirectory = () => join(paseoHome(), "plugin-data", "host-balancer");
export const defaultRecordsDirectory = () => join(dataDirectory(), "starts");
export const defaultQueueFile = () => join(dataDirectory(), "queue.json");

/** Touches no file until it is used. save() and remove() throw when the disk refuses. */
export function createStartRecords(directory: string, log?: (line: string) => void): StartRecords {
  const fileOf = (nonce: string) => join(directory, `${nonce}.json`);
  return {
    save(record) {
      const checked = recordSchema.parse(record);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const file = fileOf(checked.nonce);
      writeFileSync(`${file}.tmp`, JSON.stringify(checked), { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    },
    remove(nonce) {
      rmSync(fileOf(nonce), { force: true });
    },
    list() {
      let names: string[];
      try {
        names = readdirSync(directory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") log?.(`cannot read the start records: ${error}`);
        return [];
      }
      const records: StartRecord[] = [];
      for (const name of names.filter((name) => name.endsWith(".json"))) {
        const file = join(directory, name);
        let text: string;
        try {
          text = readFileSync(file, "utf8");
        } catch (error) {
          // The record may be fine, so it stays for a later read. ENOENT: another process cleared it.
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            log?.(`cannot read the start record ${name}: ${error}`);
          }
          continue;
        }
        try {
          const record = recordSchema.parse(JSON.parse(text));
          if (file !== fileOf(record.nonce)) throw new Error("the record is in another record's file");
          records.push(record);
        } catch {
          try {
            renameSync(file, `${file}.corrupt`);
            log?.(`set aside a start record that cannot be read: ${name}.corrupt`);
          } catch {
            log?.(`cannot read the start record ${name}, and cannot set it aside`);
          }
        }
      }
      return records;
    },
  };
}
