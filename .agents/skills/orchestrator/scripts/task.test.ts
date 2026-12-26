import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  type PrState,
  type Task,
  taskSchema,
  blockersOf,
  category,
  decideSync,
  httpsUrl,
  list,
  next,
  stuckReason,
  syncedPrs,
  tokenVar,
} from "./task.ts";

type Fields = Partial<Omit<z.input<typeof taskSchema>, "metadata">> & {
  metadata?: unknown;
};

const task = (id: string, fields: Fields = {}): Task =>
  taskSchema.parse({
    id,
    title: id.toUpperCase(),
    status: "open",
    priority: 2,
    created_at: `2026-01-01T00:00:${id.slice(-2).padStart(2, "0")}Z`,
    ...fields,
  });

describe("category", () => {
  const none = blockersOf([]);
  test("follows the precedence chain", () => {
    expect(
      category(task("a1", { status: "deferred", labels: ["needs-user"] }), none)
    ).toBe("backlog");
    expect(
      category(task("a2", { status: "blocked", labels: ["needs-user"] }), none)
    ).toBe("user");
    expect(
      category(task("a3", { status: "blocked", labels: ["review"] }), none)
    ).toBe("blocked");
    expect(
      category(
        task("a4", { status: "in_progress", labels: ["deploy", "review"] }),
        none
      )
    ).toBe("deploy");
    expect(
      category(
        task("a5", { status: "in_progress", labels: ["review", "todo"] }),
        none
      )
    ).toBe("review");
    expect(
      category(
        task("a6", { labels: ["todo"] }),
        blockersOf([{ id: "a6", blocked_by: ["x"] }])
      )
    ).toBe("todo");
    expect(
      category(task("a7"), blockersOf([{ id: "a7", blocked_by: ["x"] }]))
    ).toBe("blocked");
    expect(category(task("a8", { status: "hooked" }), none)).toBe("progress");
    expect(category(task("a9"), none)).toBe("progress");
    expect(category(task("b1", { status: "pinned" }), none)).toBe("other");
  });
});

test("bad metadata fields fall back to empty", () => {
  expect(
    task("t01", { metadata: { prs: "x", stuck: null, merged: "#1" } }).metadata
  ).toMatchObject({ prs: [], merged: [], stuck: undefined });
  expect(task("t02", { metadata: null }).metadata.prs).toEqual([]);
});

describe("next", () => {
  test("lists one open task per idle repo, by priority then age", () => {
    const all = [
      task("t03", { labels: ["repo:foo"] }),
      task("t01", { labels: ["repo:foo"] }),
      task("t02", { labels: ["repo:bar"], priority: 1 }),
      task("t04", { labels: ["repo:baz"] }),
      task("t05", { labels: ["repo:baz"], status: "in_progress" }),
      task("t06"),
      task("t07", { labels: ["repo:qux", "todo"] }),
    ];
    expect(next(all, [])).toEqual(["t02\tbar", "t01\tfoo"]);
  });

  test("a task in review, awaiting deploy or with the user does not hold its repo", () => {
    const all = [
      task("t01", { labels: ["repo:foo", "review"], status: "in_progress" }),
      task("t02", { labels: ["repo:bar", "deploy"], status: "in_progress" }),
      task("t03", { labels: ["repo:baz", "needs-user"], status: "blocked" }),
      task("t04", { labels: ["repo:foo"] }),
      task("t05", { labels: ["repo:bar"] }),
      task("t06", { labels: ["repo:baz"] }),
    ];
    expect(next(all, [])).toEqual(["t04\tfoo", "t05\tbar", "t06\tbaz"]);
  });

  test("skips blocked, stuck and pinned tasks", () => {
    const all = [
      task("t01", { labels: ["repo:foo"] }),
      task("t02", { labels: ["repo:bar"], status: "blocked" }),
      task("t03", { labels: ["repo:bar"] }),
      task("t04", { labels: ["repo:baz"], status: "pinned" }),
    ];
    expect(next(all, [{ id: "t01", blocked_by: ["t09"] }])).toEqual([]);
  });

  test("breaks a priority and age tie by repo", () => {
    const at = "2026-01-01T00:00:00Z";
    const all = [
      task("t01", { labels: ["repo:b"], created_at: at }),
      task("t02", { labels: ["repo:a"], created_at: at }),
    ];
    expect(next(all, [])).toEqual(["t02\ta", "t01\tb"]);
  });
});

describe("list", () => {
  test("renders sections, links and relations", () => {
    const all: Task[] = [
      task("t01", { title: "Ask", labels: ["needs-user"] }),
      task("t02", {
        title: "Ship",
        status: "in_progress",
        labels: ["repo:foo", "review", "parked"],
        metadata: {
          session_url: "https://claude.ai/code/session_1",
          prs: [
            "https://github.com/o/foo/pull/4",
            "https://github.com/o/foo/pull/5",
          ],
          refs: ["branch@abc", "https://claude.ai/artifact/x"],
        },
      }),
      task("t03", { title: "Wait", labels: ["repo:bar"] }),
      task("t04", {
        title: "Later",
        status: "deferred",
        defer_until: "2027-01-15T08:00:00Z",
      }),
      task("t05", {
        title: "Broke",
        status: "blocked",
        metadata: { stuck: "no token", session_url: "none" },
      }),
    ];
    const blocked = [{ id: "t03", blocked_by: ["t01", "t99"] }];
    expect(list(all, blocked, { foo: "https://github.com/o/foo" }))
      .toBe(`## Summary

- User tasks: 1
- Todo: 0
- Blocked: 2
- In progress: 0
- Ready for review: 1
- Awaiting deploy: 0
- Backlog: 1

## User tasks

- \`t01\` Ask, blocks \`t03\` Wait

## Todo

None.

## Blocked

- \`t03\` Wait, bar, blocked by \`t01\` Ask, \`t99\` closed
- \`t05\` Broke, session, stuck: no token

## In progress

None.

## Ready for review

- \`t02\` Ship, [foo](https://github.com/o/foo), [session](https://claude.ai/code/session_1), parked, [foo#4](https://github.com/o/foo/pull/4), [foo#5](https://github.com/o/foo/pull/5), \`branch@abc\`, [ref](https://claude.ai/artifact/x)

## Awaiting deploy

None.

## Backlog

- \`t04\` Later, until 2027-01-15
`);
  });

  test("marks an open task with nothing in its way as queued", () => {
    expect(list([task("t01")], [], {})).toContain("- `t01` T01, queued\n");
  });
});

describe("httpsUrl", () => {
  test.each([
    ["git@github.com:o/r.git", "https://github.com/o/r"],
    ["ssh://git@github.com/o/r.git", "https://github.com/o/r"],
    ["https://user:secret@github.com/o/r.git", "https://github.com/o/r"],
    ["git@gitlab.com:g/sub/r.git", "https://gitlab.com/g/sub/r"],
    ["/srv/git/r.git", ""],
  ])("%s", (remote, url) => expect(httpsUrl(remote)).toBe(url));
});

test("tokenVar picks the NYC-DSA token for its org only", () => {
  expect(tokenVar("https://github.com/NYCDSA/site/pull/1")).toBe(
    "NYCDSA_ACCESS_TOKEN"
  );
  expect(tokenVar("https://github.com/nycdsa-other/x/pull/1")).toBe(
    "PERSONAL_ACCESS_TOKEN"
  );
  expect(tokenVar("https://github.com/o/r/pull/1")).toBe(
    "PERSONAL_ACCESS_TOKEN"
  );
});

test("syncedPrs reads GitHub PRs of open tasks only", () => {
  const prs = [
    "https://github.com/o/r/pull/2",
    "https://gitlab.com/o/r/merge_requests/1",
  ];
  expect(syncedPrs(task("t01", { metadata: { prs } }))).toEqual([prs[0]]);
  expect(
    syncedPrs(task("t02", { status: "closed", metadata: { prs } }))
  ).toEqual([]);
});

describe("decideSync", () => {
  const t = (fields: Fields = {}) =>
    task("t01", { status: "in_progress", labels: ["repo:foo"], ...fields });
  const pr = (
    number: number,
    state: string,
    fields: Partial<PrState> = {}
  ): PrState => ({
    url: `https://github.com/o/r/pull/${number}`,
    state,
    merged_at: null,
    draft: true,
    number,
    ...fields,
  });
  const merged = pr(1, "closed", { merged_at: "2026-01-01T00:00:00Z" });
  const stuck = t({
    status: "blocked",
    metadata: { closed: ["#9"], stuck: "PR closed without merging: #9" },
  });

  test("closes a task whose PRs all merged or closed", () => {
    expect(decideSync(t(), [merged, pr(2, "closed")], false)).toEqual({
      kind: "close",
      merged: ["#1"],
    });
  });

  test("leaves a task with a ref for the user to close", () => {
    expect(
      decideSync(t({ metadata: { refs: ["branch@abc"] } }), [merged], false)
    ).toEqual({ kind: "none" });
  });

  test("holds a merge in a deploys repo until deployed", () => {
    expect(decideSync(t(), [merged], true)).toEqual({
      kind: "await-deploy",
      merged: ["#1"],
    });
    expect(decideSync(t({ labels: ["deploy"] }), [merged], true)).toEqual({
      kind: "none",
    });
  });

  test("marks a task stuck once when every PR closed unmerged", () => {
    const closed = [pr(2, "closed"), pr(3, "closed")];
    expect(decideSync(t(), closed, false)).toEqual({
      kind: "stuck",
      closed: ["#2", "#3"],
    });
    expect(
      decideSync(
        t({ status: "blocked", metadata: { closed: ["#2", "#3"] } }),
        closed,
        false
      )
    ).toEqual({ kind: "none" });
    expect(stuckReason(["#2", "#3"])).toBe("PR closed without merging: #2 #3");
  });

  test("keeps a closed PR reported once, after a restart or a new reason", () => {
    const closed = [pr(2, "closed")];
    const meta = { closed: ["#2"] };
    expect(decideSync(t({ metadata: meta }), closed, false)).toEqual({
      kind: "none",
    });
    const user = t({
      status: "blocked",
      metadata: { ...meta, stuck: "creds" },
    });
    expect(decideSync(user, closed, false)).toEqual({ kind: "none" });
    expect(decideSync(user, [pr(3, "open")], false)).toEqual({ kind: "none" });
  });

  test("unsticks a task stuck by sync once a PR is open", () => {
    expect(decideSync(stuck, [pr(2, "open")], false)).toEqual({
      kind: "open",
      unstick: true,
      ready: null,
    });
  });

  test("marks a newly ready PR for review", () => {
    const ready = pr(2, "open", { draft: false });
    expect(decideSync(t(), [merged, ready], false)).toEqual({
      kind: "open",
      unstick: false,
      ready: ready.url,
    });
    expect(decideSync(stuck, [ready], false)).toEqual({
      kind: "open",
      unstick: true,
      ready: ready.url,
    });
  });

  test("never undoes rework or reviews twice", () => {
    const ready = pr(2, "open", { draft: false });
    expect(
      decideSync(t({ metadata: { synced_review: ready.url } }), [ready], false)
    ).toEqual({ kind: "none" });
    expect(decideSync(t({ labels: ["review"] }), [ready], false)).toEqual({
      kind: "none",
    });
    expect(decideSync(t({ status: "blocked" }), [ready], false)).toEqual({
      kind: "none",
    });
  });

  test("does nothing while only drafts are open", () => {
    expect(decideSync(t(), [pr(2, "open")], false)).toEqual({ kind: "none" });
  });
});

describe.skipIf(!Bun.which("bd"))("the task command", () => {
  let home: string;
  const cli = (...args: string[]) => {
    const p = Bun.spawnSync({
      cmd: [join(import.meta.dir, "task"), "t", ...args],
      env: { ...process.env, HOME: home },
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      code: p.exitCode,
      out: p.stdout.toString(),
      err: p.stderr.toString(),
    };
  };
  const bd = (...args: string[]) =>
    Bun.spawnSync({
      cmd: [join(import.meta.dir, "tasks"), "t", ...args],
      env: { ...process.env, HOME: home },
    }).stdout.toString();

  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "task-test-"));
    mkdirSync(join(home, "code", "foo"), { recursive: true });
    const made = Bun.spawnSync({
      cmd: [join(import.meta.dir, "scope"), "new", "t"],
      env: { ...process.env, HOME: home },
    });
    expect(made.exitCode).toBe(0);
  }, 60_000);

  afterAll(() => rmSync(home, { recursive: true, force: true }));

  test("moves a task from todo through review to done", () => {
    const id = cli("todo", "foo", "Port it").out.trim();
    expect(id).toMatch(/^t-/);
    expect(cli("next").out).toBe("");
    expect(cli("go", id).code).toBe(0);
    expect(cli("next").out).toBe(`${id}\tfoo\n`);

    expect(cli("park", id)).toMatchObject({
      code: 1,
      err: `${id} has no session to park: run task start first\n`,
    });
    expect(
      cli("start", id, "1234-abcd", "https://claude.ai/code/session_X").code
    ).toBe(0);
    expect(cli("session", id).out).toBe(
      "1234-abcd\thttps://claude.ai/code/session_X\n"
    );
    expect(cli("next").out).toBe("");

    expect(
      cli("review", id, "https://github.com/o/foo/pull/3/files").code
    ).toBe(0);
    const shown = JSON.parse(bd("show", id, "--json"))[0];
    expect(shown.metadata).toMatchObject({
      prs: ["https://github.com/o/foo/pull/3"],
      synced_review: "https://github.com/o/foo/pull/3",
    });
    expect(shown.labels).toContain("review");
    expect(cli("list").out).toContain(
      `- \`${id}\` Port it, foo, [session](https://claude.ai/code/session_X), [foo#3](https://github.com/o/foo/pull/3)\n`
    );

    expect(cli("deployed", id)).toMatchObject({ code: 1 });
    expect(cli("done", id, "shipped").code).toBe(0);
    expect(cli("list").out).toContain(
      "- In progress: 0\n- Ready for review: 0\n"
    );
  }, 60_000);

  test("adds a user task that blocks another", () => {
    const id = cli("todo", "foo", "Needs a key").out.trim();
    const ask = cli("user", "Make a key", id).out.trim();
    expect(
      JSON.parse(bd("blocked", "--json")).find(
        (b: { id: string }) => b.id === id
      ).blocked_by
    ).toEqual([ask]);
  }, 60_000);

  test("parks only a task with a session id", () => {
    const id = cli("todo", "foo", "Park me").out.trim();
    cli("start", id, "", "none");
    expect(cli("park", id)).toMatchObject({ code: 1 });
    cli("start", id, "5678-abcd", "none");
    expect(cli("park", id).code).toBe(0);
  }, 60_000);

  const sync = (env: Record<string, string>) => {
    const p = Bun.spawnSync({
      cmd: [join(import.meta.dir, "task"), "t", "sync"],
      env: { ...process.env, HOME: home, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: p.exitCode, err: p.stderr.toString() };
  };

  test("sync fails at once without the personal token", () => {
    expect(sync({ PERSONAL_ACCESS_TOKEN: "" })).toEqual({
      code: 1,
      err: "PERSONAL_ACCESS_TOKEN is empty, or zsh -ic could not read it\n",
    });
  }, 60_000);

  test("sync reports every PR it cannot read, then fails", () => {
    const pr = (n: number) => `https://github.com/nycdsa/foo/pull/${n}`;
    const one = cli("todo", "foo", "One").out.trim();
    const two = cli("todo", "foo", "Two").out.trim();
    cli("review", one, pr(1));
    cli("review", one, pr(2));
    cli("review", two, pr(3));
    const { code, err } = sync({
      PERSONAL_ACCESS_TOKEN: "unused",
      NYCDSA_ACCESS_TOKEN: "",
    });
    const why = "NYCDSA_ACCESS_TOKEN is empty, or zsh -ic could not read it";
    expect(code).toBe(1);
    const lines = err.split("\n").filter((l) => l.startsWith("t-"));
    expect(lines.sort()).toEqual(
      [
        `${one}: cannot read ${pr(1)}: ${why}`,
        `${one}: cannot read ${pr(2)}: ${why}`,
        `${two}: cannot read ${pr(3)}: ${why}`,
      ].sort()
    );
    cli("done", one);
    cli("done", two);
  }, 60_000);

  test("next skips a repo whose path is not a directory", () => {
    writeFileSync(join(home, "code", "file"), "");
    const id = cli("todo", "file/x", "Nowhere").out.trim();
    cli("go", id);
    expect(cli("next")).toMatchObject({ code: 0 });
    cli("done", id);
  }, 60_000);

  test("takes arguments that start with a dash", () => {
    const id = cli("todo", "foo", "--fix it").out.trim();
    expect(cli("stuck", id, "-x broke").code).toBe(0);
    const shown = JSON.parse(bd("show", id, "--json"))[0];
    expect(shown).toMatchObject({
      title: "--fix it",
      metadata: { stuck: "-x broke" },
    });
    cli("done", id);
  }, 60_000);

  test("a PR reviewed again becomes the latest", () => {
    const id = cli("todo", "foo", "Twice").out.trim();
    for (const n of [5, 6, 5])
      cli("review", id, `https://github.com/o/foo/pull/${n}`);
    expect(JSON.parse(bd("show", id, "--json"))[0].metadata.prs).toEqual([
      "https://github.com/o/foo/pull/6",
      "https://github.com/o/foo/pull/5",
    ]);
    cli("done", id);
  }, 60_000);

  test("refuses bad arguments", () => {
    expect(cli("go").code).toBe(1);
    expect(cli("bogus").code).toBe(1);
    expect(cli("review", "t-x", "   ").code).toBe(1);
    expect(
      cli("review", "t-x", "a\u2028pr: https://github.com/o/r/pull/5").code
    ).toBe(1);
    expect(cli("deploys", "foo", "maybe").code).toBe(1);
    expect(cli().code).toBe(1);
  }, 60_000);
});
