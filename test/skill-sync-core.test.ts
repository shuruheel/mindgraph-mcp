import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  MAX_BUNDLE_BYTES,
  MAX_FILE_BYTES,
  MAX_FILES,
  blockedSentence,
  bundleHash,
  checkFolder,
  decide,
  fileListProblem,
  hiddenCharacter,
  isOrganizationSkill,
  secretFileName,
  sha256Hex,
  textHasSecret,
  validName,
  validPath,
  type ReadFile,
  type RuleInput,
} from "../src/skill-sync-core.js";
import { TOKEN_SHAPED_LINE } from "./support/personal-items-fake.js";

function file(path: string, text: string | Uint8Array, executable = false): ReadFile {
  const bytes = typeof text === "string" ? Buffer.from(text) : text;
  return { path, sha256: sha256Hex(bytes), size: bytes.length, executable, bytes };
}

describe("the folder hash", () => {
  it("is the SHA-256 of the sorted file list in the documented encoding", () => {
    const files = [file("scripts/run.sh", "#!/bin/sh\n", true), file("SKILL.md", "# hi\n")];
    const expected = createHash("sha256")
      .update(`SKILL.md\0${files[1].sha256}\0${files[1].size}\0-\n`)
      .update(`scripts/run.sh\0${files[0].sha256}\0${files[0].size}\0x\n`)
      .digest("hex");
    expect(bundleHash(files)).toBe(expected);
    expect(bundleHash([...files].reverse())).toBe(expected);
  });

  it("changes when only the executable bit changes", () => {
    const plain = [file("SKILL.md", "x"), file("run.sh", "y", false)];
    const marked = [file("SKILL.md", "x"), file("run.sh", "y", true)];
    expect(bundleHash(plain)).not.toBe(bundleHash(marked));
  });

  it("sorts by bytes, not by locale", () => {
    const files = [file("b", "1"), file("B", "2"), file("ä", "3"), file("a/c", "4"), file("a.txt", "5")];
    const order = [...files].sort((x, y) => Buffer.compare(Buffer.from(x.path), Buffer.from(y.path)));
    const hash = createHash("sha256");
    for (const entry of order) hash.update(`${entry.path}\0${entry.sha256}\0${entry.size}\0-\n`);
    expect(bundleHash(files)).toBe(hash.digest("hex"));
  });
});

describe("path rules", () => {
  it("accepts ordinary names and refuses ones some system cannot hold", () => {
    for (const good of ["SKILL.md", "scripts/run.sh", "références/é.md", "a b/c.txt", ".hidden/x"]) {
      expect(validPath(good), good).toBe(true);
    }
    for (const bad of [
      "",
      "/abs",
      "../x",
      "a/../b",
      "a//b",
      "a\\b",
      "c:evil",
      "a/con.txt",
      "NUL",
      "tail.",
      "tail ",
      " lead",
      "-rf",
      ".git/config",
      "x/.GIT/hooks/pre-commit",
      "q?.md",
      "tab\tname",
      "x".repeat(256),
    ]) {
      expect(validPath(bad), JSON.stringify(bad)).toBe(false);
    }
    expect(validName("land")).toBe(true);
    expect(validName("a/b")).toBe(false);
  });

  it("refuses two paths that are one file where case is ignored, and a file that is also a directory", () => {
    expect(fileListProblem(["SKILL.md", "notes.md"])).toBeUndefined();
    expect(fileListProblem(["SKILL.md", "skill.md"])).toEqual({ reason: "bad_path", file: "skill.md" });
    expect(fileListProblem(["a", "a/b"])).toEqual({ reason: "bad_path", file: "a/b" });
    expect(fileListProblem(["straße.md", "STRASSE.md"])?.reason).toBe("bad_path");
    expect(fileListProblem(["ok.md", "../x"])).toEqual({ reason: "bad_path", file: "../x" });
  });
});

describe("checks before upload", () => {
  const skill = file("SKILL.md", "---\nname: land\ndescription: Land a change.\n---\nSteps.\n");

  it("lets an ordinary folder through", () => {
    expect(checkFolder("land", "skill", [skill, file("scripts/run.sh", "echo ok\n", true)])).toBeUndefined();
  });

  it("stops on a secret and names the file", () => {
    const leaked = file("scripts/deploy.sh", TOKEN_SHAPED_LINE);
    const blocked = checkFolder("deploy-helper", "skill", [skill, leaked]);
    expect(blocked).toMatchObject({ reason: "secret", file: "scripts/deploy.sh" });
    expect(blockedSentence(blocked!)).toBe(
      "Can't sync deploy-helper: scripts/deploy.sh looks like it contains a secret.",
    );
  });

  it("stops on a password inside a URL and on vendor key prefixes", () => {
    expect(textHasSecret(`git clone https://bob:${"hunter2" + "secret"}${"@"}git.internal.test/repo.git`)).toBe(true);
    expect(textHasSecret(`key = ${"AIza"}${"B".repeat(35)}`)).toBe(true);
    expect(textHasSecret("see https://docs.example.test/path?x=1 for more")).toBe(false);
  });

  it("does not stop on code that computes or looks a credential up", () => {
    // Each line stopped a real skill folder before the check told a
    // written-out secret from an expression.
    for (const line of [
      'COINBASE_API_KEY_SECRET = os.environ.get("COINBASE_API_KEY_SECRET", "")',
      'AUTH_PRIVATE_KEY = os.environ.get("AUTH_PRIVATE_KEY", "")',
      "token = column_token(suffix)",
      "const password = process.env.CHECK_LOGIN_PASSWORD   // a throwaway password, never committed",
      "clientToken: options.clientToken ?? randomUUID(), // pass a stable token to make a retry count once",
      "timestamp: new Date(), clientToken: randomUUID(),",
      ["DB_PASSWORD: arn:aws:", "secretsmanager:us-east-1:111122223333:", "secret:myapp/db"].join(""),
      'API_KEY: "/myapp/api-key"',
      "- Follow the path to the first token: routing/admission, queueing, preprocessing",
      'client_secret = response.get("clientSecret")',
      "client_secret=client_secret,",
      "clientSecret=credentials.client_secret,",
      'apiKey: process.env["LLAMA_CLOUD_API_KEY"], // This is the default and can be omitted',
      "async fn cancellable_task(token: CancellationToken) {",
      "let token = CancellationToken::new();",
      "let task_token = token.clone();",
      "let token = strtok_r(s.as_mut_ptr(), delim, &mut saveptr);",
      "const accessToken = await getAccessTokenV2(session);",
      "refresh_token = refresh_token_v2",
      "apiKey: apiKeyV2,",
      'token_type: "bearer_v2"',
      'api_key: "my-api-key-v2"',
      'password_file: "config.v2.json"',
      ["Authorization: Bea", "rer authorization_header_value"].join(""),
      "def mg_some_function_name_here(x):",
      "see sk-learn-model-selection-guide for details",
      ["postgres://user:", "password", "@localhost:5432/app"].join(""),
      // A cursor for the next page of results is not a credential.
      ['"nextToken": "', "eyJvZmZz", "ZXQiOjEwMH0=", '"'].join(""),
      ["page_token=", "CiAKGjBpNDd2", "Nmp2Zml2cXRwYjBpOXA"].join(""),
    ]) {
      expect(textHasSecret(line), line).toBe(false);
    }
  });

  it("stops on a credential that is written out", () => {
    const join = (...parts: string[]) => parts.join("");
    for (const line of [
      join("MINDGRAPH_TOKEN=", "f3a9c0d1", "e2f3a4b5", "c6d7"),
      join("DB_PASSWORD=", "Tr0ub4dor", "&3xyz"),
      join('password: "', "hunter22x", '"'),
      join("api_key = '", "aB3dE5fG7h", "J9kL1m", "'"),
      join("export API_KEY=", "9f8e7d6c5b4a", "3f2e1d0c"),
      join("client_secret: ", "Zx9Qw8Er7Ty6", "Ui5Op4"),
      join("Authorization: Bea", "rer ", "q7Zr2LmX9vTn", "4KpW8sYd3HcB"),
      join("postgres://admin:", "Sup3rS3cretPw", "@db.internal.test:5432/app"),
      join("mg", "_", "0123456789abcdef", "0123"),
      join("GOC", "SPX-", "a1B2c3D4e5F6g7H8"),
      join("-----BEGIN OPENSSH PRIV", "ATE KEY-----"),
    ]) {
      expect(textHasSecret(line), line).toBe(true);
    }
  });

  it("does not stop on a documentation placeholder", () => {
    for (const line of [
      "export API_KEY=your-api-key-here",
      "Authorization: Bearer <your token goes here>",
      "password: ${DB_PASSWORD}",
      "token = $GITHUB_TOKEN",
      "postgres://user:<password>@localhost/db",
      "api_key: xxxxxxxxxxxxxxxx",
    ]) {
      expect(textHasSecret(line), line).toBe(false);
    }
  });

  it("stops on credential file names whatever they hold", () => {
    for (const name of [".env", "config/.env.production", "id_rsa", "keys/server.pem", "store.p12", "credentials", ".netrc"]) {
      expect(secretFileName(name), name).toBe(true);
    }
    for (const name of [".env.example", "env.md", "id_rsa.pub", "README.md"]) {
      expect(secretFileName(name), name).toBe(false);
    }
    expect(checkFolder("x", "skill", [skill, file(".env", "A=1\n")])).toMatchObject({
      reason: "secret_file",
      file: ".env",
    });
  });

  it("stops on a file that is not text, an image or a font", () => {
    const binary = new Uint8Array([0, 159, 146, 150, 255, 0]);
    expect(checkFolder("x", "skill", [skill, file("data.bin", binary)])).toMatchObject({
      reason: "not_text",
      file: "data.bin",
    });
    expect(checkFolder("x", "skill", [skill, file("logo.png", binary)])).toBeUndefined();
  });

  it("stops on hidden characters in SKILL.md", () => {
    const sneaky = file("SKILL.md", "---\nname: x\n---\nDo this‮ and that\n");
    expect(checkFolder("x", "skill", [sneaky])).toMatchObject({ reason: "hidden_characters", file: "SKILL.md" });
    expect(hiddenCharacter("﻿starts with a mark")).toBeUndefined();
    expect(hiddenCharacter("mid﻿mark")).toBe(0xfeff);
    expect(hiddenCharacter("zero​width")).toBe(0x200b);
    expect(hiddenCharacter("emoji ✔️ is fine")).toBeUndefined();
    expect(hiddenCharacter(`tag${String.fromCodePoint(0xe0041)}`)).toBe(0xe0041);
  });

  it("stops at each size limit with its own sentence", () => {
    const many = [skill, ...Array.from({ length: MAX_FILES }, (_, i) => file(`f/${i}.md`, "x"))];
    expect(checkFolder("x", "skill", many)?.reason).toBe("too_many_files");
    const big = file("big.md", "a".repeat(MAX_FILE_BYTES + 1));
    expect(checkFolder("x", "skill", [skill, big])).toMatchObject({ reason: "file_too_large", file: "big.md" });
    const chunk = "b".repeat(MAX_FILE_BYTES);
    const heavy = [skill, ...Array.from({ length: MAX_BUNDLE_BYTES / MAX_FILE_BYTES }, (_, i) => file(`p/${i}.md`, chunk))];
    expect(checkFolder("x", "skill", heavy)?.reason).toBe("too_large");
    expect(blockedSentence({ name: "x", kind: "skill", reason: "too_large" })).toBe(
      "Can't sync x: the folder is larger than 8 MB.",
    );
  });

  it("recognises an organization skill by its pin", () => {
    expect(isOrganizationSkill("---\nname: x\nmetadata:\n  mindgraph-uid: abc\n---\nbody")).toBe(true);
    expect(isOrganizationSkill("---\nname: x\n---\nmindgraph-uid: abc")).toBe(false);
    expect(isOrganizationSkill("no frontmatter")).toBe(false);
  });
});

describe("the rule list", () => {
  const A = "a".repeat(64);
  const B = "b".repeat(64);
  type Server = NonNullable<RuleInput["server"]>;
  const on = (hash: string, target: string | null = hash): Server => ({
    state: "on",
    hash,
    target: target ?? undefined,
    offHere: false,
  });
  const paused = (hash: string): Server => ({ state: "paused", hash, target: hash, offHere: false });
  const removed = (hash: string): Server => ({ state: "removed", hash, target: hash, offHere: false });
  const offHere = (hash: string): Server => ({ state: "on", hash, target: hash, offHere: true });
  const present = (hash: string) => ({ present: true, hash });
  const absent = { present: false };
  const rec = (hash: string | undefined, moved = false) => ({ hash, moved });
  const input = (over: Partial<RuleInput>): RuleInput => ({ skipped: false, foreign: false, folder: absent, ...over });

  const cases: Array<[string, RuleInput, number, string, boolean?]> = [
    ["a skipped folder", input({ skipped: true, folder: present(A), server: on(B) }), 0, "nothing"],
    ["another program's new folder", input({ foreign: true, folder: present(A) }), 1, "upload"],
    ["another program's edited folder", input({ foreign: true, folder: present(A), record: rec(B), server: on(B) }), 1, "upload"],
    ["another program's unchanged folder, removed on the server", input({ foreign: true, folder: present(A), record: rec(A), server: removed(A) }), 1, "nothing"],
    ["another program's unchanged folder, newer on the server", input({ foreign: true, folder: present(A), record: rec(A), server: on(B) }), 1, "nothing"],
    ["another program's folder that went away", input({ foreign: true, folder: absent, record: rec(A), server: on(A) }), 1, "drop_record"],
    ["an unrecorded folder whose item was removed", input({ folder: present(A), server: removed(A) }), 2, "removed_elsewhere"],
    ["an unrecorded folder with other content whose item was removed", input({ folder: present(B), server: removed(A) }), 2, "removed_elsewhere"],
    ["a new folder", input({ folder: present(A) }), 3, "upload"],
    ["an edited folder the server never had", input({ folder: present(A), record: rec(B) }), 3, "upload"],
    ["an edit against a removal", input({ folder: present(B), record: rec(A), server: removed(A) }), 4, "upload"],
    ["an edit back to the removed content", input({ folder: present(A), record: rec(B), server: removed(A) }), 4, "upload"],
    ["an unrecorded folder equal to the server's", input({ folder: present(A), server: on(A) }), 5, "record", true],
    ["a crash before the record was written", input({ folder: present(A), record: rec(B), server: on(A) }), 5, "record", true],
    ["a local edit", input({ folder: present(B), record: rec(A), server: on(A) }), 6, "upload", true],
    ["an unrecorded folder that differs from the server's", input({ folder: present(B), server: on(A) }), 6, "upload", true],
    ["an edit to a paused item", input({ folder: present(B), record: rec(A), server: paused(A) }), 6, "upload", true],
    ["a deleted folder whose item is gone", input({ record: rec(A) }), 7, "drop_record"],
    ["a deleted folder whose item was removed", input({ record: rec(A), server: removed(A) }), 7, "drop_record"],
    ["a deleted folder of a paused item", input({ record: rec(A), server: paused(A) }), 7, "nothing"],
    ["a deleted folder of an item that is off here", input({ record: rec(A), server: offHere(A) }), 7, "nothing"],
    ["a deleted folder", input({ record: rec(A), server: on(A) }), 7, "remove", true],
    ["a deleted folder, edited elsewhere since", input({ record: rec(A), server: on(B) }), 8, "restore"],
    ["a parked folder of an item that is on again", input({ record: rec(A, true), server: on(A) }), 8, "restore"],
    ["a parked folder of an item still paused", input({ record: rec(A, true), server: paused(A) }), 12, "nothing"],
    ["a parked folder whose item was removed", input({ record: rec(A, true), server: removed(A) }), 12, "nothing"],
    ["a skill this device does not have", input({ server: on(A) }), 8, "restore"],
    ["an unchanged folder behind the server", input({ folder: present(A), record: rec(A), server: on(B) }), 8, "restore"],
    ["an unchanged folder whose item was removed", input({ folder: present(A), record: rec(A), server: removed(A) }), 9, "to_removed"],
    ["an unchanged folder of a paused item", input({ folder: present(A), record: rec(A), server: paused(A) }), 10, "park"],
    ["an unchanged folder of an item off here", input({ folder: present(A), record: rec(A), server: offHere(A) }), 10, "park"],
    ["a removed item that is also off here", input({ folder: present(A), record: rec(A), server: { ...removed(A), offHere: true } }), 9, "to_removed"],
    ["a recorded folder the server lost", input({ folder: present(A), record: rec(A) }), 11, "upload"],
    ["in sync", input({ folder: present(A), record: rec(A), server: on(A) }), 12, "nothing"],
    ["absent on both sides", input({}), 12, "nothing"],
    ["a paused item this device does not have", input({ server: paused(A) }), 12, "nothing"],
    ["a removed item this device does not have", input({ server: removed(A) }), 12, "nothing"],
    ["its own version while another waits for confirmation", input({ folder: present(A), record: rec(A), server: on(B, null) }), 12, "nothing"],
    ["a waiting version from elsewhere, with a confirmed one to hold", input({ folder: present(A), record: rec(A), server: on(B, "c".repeat(64)) }), 8, "restore"],
    ["a waiting version from elsewhere and nothing confirmed", input({ server: on(B, null) }), 12, "nothing"],
  ];

  it.each(cases)("%s", (_name, facts, rule, action, continues = false) => {
    expect(decide(facts)).toEqual({ rule, action, continueAt8: continues });
  });

  it("gives every combination exactly one rule, and never removes for a folder it moved", () => {
    const servers: Array<Server | undefined> = [
      undefined,
      on(A),
      on(B),
      on(B, null),
      paused(A),
      paused(B),
      removed(A),
      removed(B),
      offHere(A),
      offHere(B),
    ];
    const records = [undefined, rec(A), rec(B), rec(undefined), rec(A, true), rec(B, true)];
    const folders = [absent, present(A), present(B)];
    let count = 0;
    for (const skipped of [false, true]) {
      for (const foreign of [false, true]) {
        for (const folder of folders) {
          for (const record of records) {
            for (const server of servers) {
              const facts: RuleInput = { skipped, foreign, folder, record, server };
              const decision = decide(facts);
              count += 1;
              expect(decision.rule).toBeGreaterThanOrEqual(0);
              expect(decision.rule).toBeLessThanOrEqual(12);
              if (skipped) expect(decision).toEqual({ rule: 0, action: "nothing", continueAt8: false });
              if (foreign && !skipped) {
                expect(decision.rule).toBe(1);
                expect(["upload", "nothing", "drop_record"]).toContain(decision.action);
              }
              // A removal is sent only for an absent, recorded folder the
              // record does not show as moved, whose content the server
              // still holds as current.
              if (decision.action === "remove") {
                expect(folder.present).toBe(false);
                expect(record?.moved).toBe(false);
                expect(server?.state).toBe("on");
                expect(server?.hash).toBe(record?.hash);
              }
              // Nothing is downloaded over an edit.
              if (decision.action === "restore" && folder.present) {
                expect(record?.hash).toBe((folder as { hash: string }).hash);
              }
              // Nothing is moved away while it holds an edit.
              if (decision.action === "to_removed" || decision.action === "park") {
                expect(record?.hash).toBe((folder as { hash: string }).hash);
              }
              // Continuing at rule 8 lands on a rule from 8 on.
              expect(decide(facts, 8).rule).toBeGreaterThanOrEqual(8);
            }
          }
        }
      }
    }
    expect(count).toBe(2 * 2 * 3 * 6 * 10);
  });
});
