import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  type PrState,
  type Task,
  taskSchema,
  acceptReason,
  blockersOf,
  category,
  decideSync,
  isAcceptKey,
  metBy,
  pending,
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
    expect(category(task("a3", { status: "blocked" }), none)).toBe("blocked");
    const metadata = { refs: ["doc"], acceptWhen: { reviewed: true } };
    const status = "in_progress";
    expect(category(task("a4", { status, metadata }), none)).toBe("progress");
    expect(
      category(
        task("a5", { status, labels: ["needs-user", "todo"], metadata }),
        none
      )
    ).toBe("user");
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

  test("a waiting task with several repos holds them from later tasks", () => {
    const all = [
      task("t01", { labels: ["repo:foo"], status: "in_progress" }),
      task("t02", { labels: ["repo:foo", "repo:bar"], priority: 1 }),
      task("t03", { labels: ["repo:bar"], priority: 2 }),
      task("t04", { labels: ["repo:bar"], priority: 0 }),
    ];
    expect(next(all, [])).toEqual(["t04\tbar"]);
  });

  test("a task that waits on the user leaves its repo free", () => {
    const all = [
      task("t01", { labels: ["repo:foo", "needs-user"], status: "in_progress" }),
      task("t02", { labels: ["repo:bar", "needs-user"], status: "in_progress" }),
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

describe("next with several repos", () => {
  test("a task takes every repo it carries", () => {
    const all = [
      task("t01", { labels: ["repo:foo", "repo:bar"] }),
      task("t02", { labels: ["repo:bar"] }),
      task("t03", { labels: ["repo:baz"] }),
    ];
    expect(next(all, [])).toEqual(["t01\tbar\tfoo", "t03\tbaz"]);
  });

  test("waits until none of its repos is busy or missing", () => {
    const busy = task("t01", { labels: ["repo:foo"], status: "in_progress" });
    const both = task("t02", { labels: ["repo:foo", "repo:bar"] });
    const bar = task("t03", { labels: ["repo:bar"] });
    expect(next([busy, both, bar], [])).toEqual([]);
    const gone = task("t04", { labels: ["repo:gone", "repo:bar"] });
    expect(next([gone, bar], [], (r) => r !== "gone")).toEqual(["t03\tbar"]);
  });

  test("an active task holds all its repos", () => {
    const all = [
      task("t01", { labels: ["repo:foo", "repo:bar"], status: "in_progress" }),
      task("t02", { labels: ["repo:bar"] }),
      task("t03", { labels: ["repo:baz"] }),
    ];
    expect(next(all, [])).toEqual(["t03\tbaz"]);
  });
});

describe("list", () => {
  test("links every repo of a task", () => {
    const all = [task("t01", { labels: ["repo:foo", "repo:bar"] })];
    expect(list(all, [], { foo: "https://github.com/o/foo" })).toContain(
      "- `t01` T01, bar, [foo](https://github.com/o/foo), queued\n"
    );
  });

  test("renders sections, links and relations", () => {
    const all: Task[] = [
      task("t01", { title: "Ask", labels: ["needs-user"] }),
      task("t02", {
        title: "Ship",
        status: "in_progress",
        labels: ["repo:foo", "needs-user", "parked"],
        metadata: {
          acceptWhen: { allPrsMerged: true, reviewed: true },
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
      .toBe(`## User tasks

- \`t01\` Ask, blocks \`t03\`
- \`t02\` Ship, [foo](https://github.com/o/foo), [session](https://claude.ai/code/session_1), parked, [foo#4](https://github.com/o/foo/pull/4), [foo#5](https://github.com/o/foo/pull/5), \`branch@abc\`, [ref](https://claude.ai/artifact/x), awaits reviewed

## Todo

None.

## Blocked

- \`t03\` Wait, bar, blocked by \`t01\`, \`t99\`
- \`t05\` Broke, session, stuck: no token

## In progress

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
  const metadata = { prs, acceptWhen: { allPrsMerged: true } };
  expect(syncedPrs(task("t01", { metadata }))).toEqual([prs[0]]);
  expect(syncedPrs(task("t02", { status: "closed", metadata }))).toEqual([]);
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

  test("awaits what is left once its PRs merged", () => {
    const left = t({ metadata: { acceptWhen: { deployed: true } } });
    expect(decideSync(left, [merged, pr(2, "closed")])).toEqual({
      kind: "await",
      merged: ["#1"],
    });
    const shown = t({
      metadata: { merged: ["#1"], acceptWhen: { deployed: true } },
    });
    expect(decideSync(shown, [merged])).toEqual({ kind: "none" });
  });

  test("marks a task stuck when a PR it awaits closed unmerged", () => {
    const keyed = t({ metadata: { acceptWhen: { pr2: true } } });
    expect(decideSync(keyed, [merged, pr(2, "closed")])).toEqual({
      kind: "stuck",
      closed: ["#2"],
    });
    const other = t({ metadata: { acceptWhen: { pr1: true } } });
    expect(decideSync(other, [merged, pr(2, "closed")])).toMatchObject({
      kind: "await",
    });
  });

  test("leaves a task with a ref for the user to accept", () => {
    expect(
      decideSync(
        t({ metadata: { refs: ["branch@abc"], acceptWhen: { reviewed: true } } }),
        [merged]
      )
    ).toEqual({ kind: "none" });
  });

  test("marks a task stuck once when every PR closed unmerged", () => {
    const closed = [pr(2, "closed"), pr(3, "closed")];
    expect(decideSync(t(), closed)).toEqual({
      kind: "stuck",
      closed: ["#2", "#3"],
    });
    expect(
      decideSync(
        t({ status: "blocked", metadata: { closed: ["#2", "#3"] } }),
        closed
      )
    ).toEqual({ kind: "none" });
    expect(stuckReason(["#2", "#3"])).toBe("PR closed without merging: #2 #3");
  });

  test("keeps a closed PR reported once, after a restart or a new reason", () => {
    const closed = [pr(2, "closed")];
    const meta = { closed: ["#2"] };
    expect(decideSync(t({ metadata: meta }), closed)).toEqual({
      kind: "none",
    });
    const user = t({
      status: "blocked",
      metadata: { ...meta, stuck: "creds" },
    });
    expect(decideSync(user, closed)).toEqual({ kind: "none" });
    expect(decideSync(user, [pr(3, "open")])).toEqual({ kind: "none" });
  });

  test("unsticks a task stuck by sync once a PR is open", () => {
    expect(decideSync(stuck, [pr(2, "open")])).toEqual({
      kind: "open",
      unstick: true,
      ready: null,
    });
  });

  test("marks a newly ready PR for review", () => {
    const ready = pr(2, "open", { draft: false });
    expect(decideSync(t(), [merged, ready])).toEqual({
      kind: "open",
      unstick: false,
      ready: ready.url,
    });
    expect(decideSync(stuck, [ready])).toEqual({
      kind: "open",
      unstick: true,
      ready: ready.url,
    });
  });

  test("never undoes rework or reviews twice", () => {
    const ready = pr(2, "open", { draft: false });
    expect(
      decideSync(t({ metadata: { synced_review: ready.url } }), [ready])
    ).toEqual({ kind: "none" });
    expect(decideSync(t({ labels: ["needs-user"] }), [ready])).toEqual({
      kind: "open",
      unstick: false,
      ready: ready.url,
    });
    expect(decideSync(t({ status: "blocked" }), [ready])).toEqual({
      kind: "none",
    });
  });

  test("does nothing while only drafts are open", () => {
    expect(decideSync(t(), [pr(2, "open")])).toEqual({ kind: "none" });
  });
});

describe("acceptance", () => {
  const prs = [
    "https://github.com/o/r/pull/1",
    "https://github.com/o/r/pull/2",
  ];
  const pr = (
    number: number,
    state: string,
    merged_at: string | null = null
  ): PrState => ({
    url: `https://github.com/o/r/pull/${number}`,
    state,
    merged_at,
    number,
  });
  const merged = (n: number) => pr(n, "closed", "2026-01-01T00:00:00Z");

  test("knows its keys", () => {
    for (const key of ["allPrsMerged", "deployed", "reviewed", "pr12"])
      expect(isAcceptKey(key)).toBe(true);
    for (const key of ["pr", "pr0", "pr1x", "merged", "toString"])
      expect(isAcceptKey(key)).toBe(false);
  });

  test("a task with PRs or refs must have acceptWhen", () => {
    expect(() => task("t01", { metadata: { prs } })).toThrow(
      "t01 has PRs or refs but no valid acceptWhen"
    );
    expect(() => task("t02", { metadata: { refs: ["doc"] } })).toThrow();
    const bad = { prs, acceptWhen: { reviewed: "yes" } };
    expect(() => task("t04", { metadata: bad })).toThrow();
    expect(pending(task("t05", { metadata: { prs, acceptWhen: {} } }))).toEqual(
      []
    );
    expect(pending(task("t03"))).toEqual([]);
  });

  test("a task awaits only the keys in acceptWhen", () => {
    expect(
      pending(task("t02", { metadata: { acceptWhen: { reviewed: true } } }))
    ).toEqual(["reviewed"]);
    expect(pending(task("t03", { metadata: { acceptWhen: {} } }))).toEqual([]);
  });

  test("sync meets allPrsMerged once no PR is open and one merged", () => {
    const t = task("t01", {
      metadata: { prs, acceptWhen: { allPrsMerged: true } },
    });
    expect(metBy(t, [merged(1), pr(2, "closed")])).toEqual(["allPrsMerged"]);
    expect(metBy(t, [merged(1), pr(2, "open")])).toEqual([]);
    expect(metBy(t, [pr(1, "closed"), pr(2, "closed")])).toEqual([]);
  });

  test("sync meets pr<N> when that PR merged", () => {
    const t = task("t01", {
      metadata: { prs, acceptWhen: { pr1: true, pr2: true, deployed: true } },
    });
    expect(metBy(t, [merged(1), pr(2, "open")])).toEqual(["pr1"]);
    expect(metBy(t, [merged(1), merged(2)])).toEqual(["pr1", "pr2"]);
  });

  test("names what was met when it accepts", () => {
    expect(acceptReason(["#1", "#2"], ["allPrsMerged", "pr2"])).toBe(
      "Merged as #1 #2"
    );
    expect(acceptReason(["#1"], ["deployed"])).toBe("Merged as #1, deployed");
    expect(acceptReason([], ["reviewed"])).toBe("reviewed");
    expect(acceptReason([], [])).toBe("Accepted");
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
    expect(shown.labels).toContain("needs-user");
    expect(cli("list").out).toContain(
      `- \`${id}\` Port it, foo, [session](https://claude.ai/code/session_X), [foo#3](https://github.com/o/foo/pull/3)\n`
    );

    expect(shown.metadata.acceptWhen).toEqual({ allPrsMerged: true });
    expect(cli("met", id, "deployed")).toMatchObject({
      code: 1,
      err: `${id} does not await deployed: it awaits allPrsMerged\n`,
    });
    expect(cli("done", id, "shipped").code).toBe(0);
    expect(cli("list").out).not.toContain(id);
  }, 60_000);

  test("closes a task once nothing it awaits is left", () => {
    const id = cli("todo", "foo", "Deploy it").out.trim();
    const show = () => JSON.parse(bd("show", id, "--json"))[0];
    expect(cli("await", id, "deployed").code).toBe(0);
    expect(cli("review", id, "https://claude.ai/artifact/doc").code).toBe(0);
    expect(show().metadata.acceptWhen).toEqual({
      deployed: true,
      reviewed: true,
    });
    expect(cli("list").out).toContain(
      "[ref](https://claude.ai/artifact/doc), awaits deployed reviewed\n"
    );

    expect(cli("met", id, "reviewed")).toMatchObject({
      code: 0,
      out: `${id}: awaits deployed\n`,
    });
    expect(cli("list").out).toMatch(/## User tasks\n\n- `[^`]+` Deploy it/);

    expect(cli("met", id, "deployed")).toMatchObject({
      code: 0,
      out: `${id}: done, deployed\n`,
    });
    expect(show()).toMatchObject({
      status: "closed",
      close_reason: "deployed",
    });
  }, 60_000);

  test("met leaves the child's PR keys to the child", () => {
    const id = cli("todo", "foo", "Split it").out.trim();
    cli("review", id, "https://claude.ai/artifact/doc");
    cli("await", id, "pr8");
    expect(cli("met", id, "reviewed").out).toBe(`${id}: awaits pr8\n`);
    const shown = JSON.parse(bd("show", id, "--json"))[0];
    expect(shown.labels ?? []).not.toContain("needs-user");
  }, 60_000);

  test("refuses to rework a user task", () => {
    const id = cli("user", "Pick a name").out.trim();
    expect(cli("rework", id)).toMatchObject({
      code: 1,
      err: `${id} is a user task: close it with task done\n`,
    });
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
    const held = cli("todo", "foo", "Held").out.trim();
    cli("go", one);
    cli("go", two);
    cli("review", held, pr(4));
    cli("hold", held);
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
    cli("done", held);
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

  test("hold sends a started task back to todo", () => {
    const id = cli("todo", "foo", "Hold it").out.trim();
    cli("go", id);
    cli("start", id, "1234", "https://claude.ai/code/session_H");
    const pr = "https://github.com/o/foo/pull/9";
    cli("review", id, pr);
    cli("stuck", id, "waits on a key");
    bd("update", id, "--metadata", '{"closed":["#9"]}');
    expect(cli("hold", id).code).toBe(0);
    const shown = JSON.parse(bd("show", id, "--json"))[0];
    expect(shown.status).toBe("open");
    expect(shown.labels).toContain("todo");
    expect(shown.labels).not.toContain("needs-user");
    expect(shown.metadata).toMatchObject({
      prs: [pr],
      acceptWhen: { allPrsMerged: true },
      session_id: "1234",
    });
    expect(shown.metadata.stuck).toBeUndefined();
    expect(shown.metadata.closed).toBeUndefined();
    expect(cli("list").out).toMatch(/## Todo\n\n(- .*\n)*- `[^`]+` Hold it/);
    cli("go", id);
    expect(cli("list").out).toMatch(/## In progress\n\n(- .*\n)*- `[^`]+` Hold it, .*, queued\n/);
    cli("done", id);
  }, 60_000);

  test("hold refuses a user task", () => {
    const id = cli("user", "Pick a color").out.trim();
    expect(cli("hold", id)).toMatchObject({
      code: 1,
      err: `${id} is a user task: it has no go\n`,
    });
    cli("done", id);
  }, 60_000);

  test("also adds a repo to a task", () => {
    mkdirSync(join(home, "code", "bar"), { recursive: true });
    const id = cli("todo", "foo", "Span it").out.trim();
    expect(cli("also", id, "bar").code).toBe(0);
    const shown = JSON.parse(bd("show", id, "--json"))[0];
    expect(shown.labels).toEqual(
      expect.arrayContaining(["repo:foo", "repo:bar"])
    );
    const ask = cli("user", "Say yes").out.trim();
    expect(cli("also", ask, "bar")).toMatchObject({
      code: 1,
      err: `${ask} is a user task: it has no repos\n`,
    });
    cli("done", id);
    cli("done", ask);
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
    expect(cli("await", "t-x", "shipped")).toMatchObject({
      code: 1,
      err:
        "unknown key shipped: use allPrsMerged, deployed, reviewed or pr<number>\n",
    });
    expect(cli().code).toBe(1);
  }, 60_000);
});
