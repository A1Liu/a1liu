import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe.skipIf(!Bun.which("bd"))("the brief command", () => {
  let home: string;
  const run = (cmd: string, args: string[], stdin = "") => {
    const p = Bun.spawnSync({
      cmd: [join(import.meta.dir, cmd), "b", ...args],
      env: { ...process.env, HOME: home },
      stdin: Buffer.from(stdin),
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      code: p.exitCode,
      out: p.stdout.toString().trim(),
      err: p.stderr.toString(),
    };
  };

  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "brief-test-"));
    mkdirSync(join(home, "code", "foo"), { recursive: true });
    const made = Bun.spawnSync({
      cmd: [join(import.meta.dir, "scope"), "new", "b"],
      env: { ...process.env, HOME: home },
    });
    expect(made.exitCode).toBe(0);
  }, 60_000);

  afterAll(() => rmSync(home, { recursive: true, force: true }));

  test("fills the repo brief and writes the prompt file", () => {
    const id = run("task", ["todo", "foo", "Ship & <title> $HOME"]).out;
    run("tasks", ["kv", "set", "brief-extra:b", "Second."]);
    run("tasks", ["kv", "set", "brief-extra:a", "First & foremost."]);
    const made = run("brief", [id, "Orch"], "Done: `<repo>` & more.\n");
    expect(made).toMatchObject({ code: 0, err: "" });
    expect(made.out).toBe(
      join(home, ".local/share/orchestrator/b/prompts", `${id}.md`)
    );
    const brief = readFileSync(made.out, "utf8");
    expect(brief).toStartWith(
      "You are the repo session for one task in `foo`. The orchestrator session\n" +
        "`Orch` started you. The user can also message you directly.\n\n" +
        `Task \`${id}\`: Ship & <title> $HOME\n\n` +
        "Done: `<repo>` & more.\n\n"
    );
    expect(brief).toEndWith(
      "then stop and wait.\n- First & foremost.\n- Second.\n"
    );
    expect(brief).toContain(`git switch --no-track -c ${id} origin/main`);
    expect(brief).toContain("`SendMessage` to `Orch`");
  }, 60_000);

  test("fills each placeholder once, and indents extra lines", () => {
    const id = run("task", ["todo", "foo", "T <orchestrator name>"]).out;
    run("tasks", ["kv", "set", "brief-extra:c", "Two\n\nlines.\n"]);
    const made = run("brief", [id, "O <title> &"], "D <task id>");
    expect(made.code).toBe(0);
    const brief = readFileSync(made.out, "utf8");
    expect(brief).toContain(
      "`O <title> &` started you. The user can also message you directly.\n\n" +
        `Task \`${id}\`: T <orchestrator name>\n\nD <task id>\n`
    );
    expect(brief).toEndWith("- Second.\n- Two\n\n  lines.\n");
  }, 60_000);

  test("refuses a missing task, a task without a repo, or empty details", () => {
    expect(run("brief", ["b-none", "Orch"], "x").code).toBe(1);
    const bare = run("tasks", ["q", "--", "Bare"]).out;
    expect(run("brief", [bare, "Orch"], "x")).toMatchObject({
      code: 1,
      err: `task ${bare} has no repo\n`,
    });
    const id = run("task", ["todo", "foo", "Empty"]).out;
    expect(run("brief", [id, "Orch"], " \n").code).toBe(1);
    expect(run("brief", [id]).code).toBe(2);
  }, 60_000);

  test("reports a bad scope as such", () => {
    const p = Bun.spawnSync({
      cmd: [join(import.meta.dir, "brief"), "nope", "b-x", "Orch"],
      env: { ...process.env, HOME: home },
      stdin: Buffer.from("x"),
      stderr: "pipe",
    });
    expect(p.exitCode).toBe(1);
    expect(p.stderr.toString()).toStartWith("no scope nope");
    const bad = Bun.spawnSync({
      cmd: [join(import.meta.dir, "brief"), "Nope", "b-x", "Orch"],
      env: { ...process.env, HOME: home },
      stdin: Buffer.from("x"),
      stderr: "pipe",
    });
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr.toString()).toBe("bad scope: Nope\n");
  });
});
