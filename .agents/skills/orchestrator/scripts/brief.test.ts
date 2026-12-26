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

  test("refuses a missing task or empty details", () => {
    expect(run("brief", ["b-none", "Orch"], "x")).toMatchObject({
      code: 1,
      err: "no task b-none\n",
    });
    const id = run("task", ["todo", "foo", "Empty"]).out;
    expect(run("brief", [id, "Orch"], " \n").code).toBe(1);
    expect(run("brief", [id]).code).toBe(2);
  }, 60_000);
});
