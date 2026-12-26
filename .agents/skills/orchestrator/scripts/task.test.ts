import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  type PrState,
  type SyncRow,
  type Task,
  taskSchema,
  blockersOf,
  category,
  decideSync,
  httpsUrl,
  list,
  next,
  prUrls,
  readPr,
  syncRow,
  tokenVar,
  tsv,
} from "./task.ts";

const task = (
  id: string,
  fields: Partial<z.input<typeof taskSchema>> = {}
): Task =>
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
        external_ref: "https://github.com/o/foo/pull/5",
        notes:
          "session: s1 https://claude.ai/code/session_1\npr: https://github.com/o/foo/pull/4\npr: https://github.com/o/foo/pull/5\nstuck: see pr: https://github.com/o/foo/pull/9\nref: branch@abc\nref: https://claude.ai/artifact/x",
        metadata: { session_url: "https://claude.ai/code/session_1" },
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
    ["ssh://git@github.com:22/o/r.js.git", "https://github.com/o/r.js"],
    ["ssh://github.com/o/r", "https://github.com/o/r"],
    ["https://user:secret@github.com/o/r.git", "https://github.com/o/r"],
    ["http://u@github.com/o/r?x=1#y", "https://github.com/o/r"],
    ["http://github.com/o/r", ""],
    ["/srv/git/r.git", ""],
    ["https://github.com", ""],
    ["", ""],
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

describe("prUrls", () => {
  test("reads PRs from the external ref and from notes that start a line", () => {
    const t = task("t01", {
      external_ref: "https://github.com/o/r/pull/2",
      notes:
        "pr: https://github.com/o/r/pull/3\nstuck: pr: https://github.com/o/r/pull/9\npr: https://github.com/o/r/pull/2\npr: https://gitlab.com/o/r/merge_requests/1",
    });
    expect(prUrls(t)).toEqual([
      "https://github.com/o/r/pull/2",
      "https://github.com/o/r/pull/3",
    ]);
  });

  test("ignores a task whose external ref is not a GitHub PR", () => {
    expect(
      prUrls(
        task("t01", {
          external_ref: "https://gitlab.com/o/r/merge_requests/1",
          notes: "pr: https://github.com/o/r/pull/3",
        })
      )
    ).toEqual([]);
  });
});

test("only a newline starts a note line, as in jq", () => {
  const t = task("t01", {
    notes:
      "x\u2028pr: https://github.com/o/r/pull/5\ry\rpr: https://github.com/o/r/pull/6\npr: https://github.com/o/r/pull/7",
  });
  expect(prUrls(t)).toEqual(["https://github.com/o/r/pull/7"]);
});

test("a blocker with no title renders as jq does", () => {
  const all = [task("t01", { title: null }), task("t02")];
  expect(list(all, [{ id: "t02", blocked_by: ["t01"] }], {})).toContain(
    "- `t02` T02, blocked by `t01` \n"
  );
});

describe("syncRow", () => {
  test("marks a task stuck by sync itself", () => {
    const row = syncRow(
      task("t01", {
        status: "blocked",
        external_ref: "https://github.com/o/r/pull/1",
        metadata: {
          stuck: "PR closed without merging: #1",
          synced_closed: "PR closed without merging: #1",
        },
      })
    );
    expect(row?.syncStuck).toBe(true);
    expect(
      syncRow(
        task("t02", {
          status: "blocked",
          external_ref: "https://github.com/o/r/pull/1",
          metadata: {
            stuck: "other",
            synced_closed: "PR closed without merging: #1",
          },
        })
      )?.syncStuck
    ).toBe(false);
  });

  test("skips tasks without PRs", () => {
    expect(syncRow(task("t01"))).toBeNull();
  });
});

describe("decideSync", () => {
  const row = (fields: Partial<SyncRow> = {}): SyncRow => ({
    id: "t01",
    status: "in_progress",
    repo: "foo",
    review: false,
    deploy: false,
    syncStuck: false,
    syncedClosed: "",
    syncedReview: "",
    urls: [],
    hasRefs: false,
    ...fields,
  });
  const pr = (
    number: number,
    state: string,
    fields: Partial<PrState> = {}
  ): PrState => ({
    url: `https://github.com/o/r/pull/${number}`,
    state,
    mergedAt: "",
    draft: true,
    number,
    ...fields,
  });
  const merged = pr(1, "closed", { mergedAt: "2026-01-01T00:00:00Z" });

  test("closes a task whose PRs all merged or closed", () => {
    expect(decideSync(row(), [merged, pr(2, "closed")], false)).toEqual({
      kind: "close",
      merged: "#1",
    });
  });

  test("leaves a task with a ref for the user to close", () => {
    expect(decideSync(row({ hasRefs: true }), [merged], false)).toEqual({
      kind: "none",
    });
  });

  test("holds a merge in a deploys repo until deployed", () => {
    expect(decideSync(row(), [merged], true)).toEqual({
      kind: "await-deploy",
      merged: "#1",
    });
    expect(decideSync(row({ deploy: true }), [merged], true)).toEqual({
      kind: "none",
    });
  });

  test("marks a task stuck once when every PR closed unmerged", () => {
    const reason = "PR closed without merging: #2 #3";
    expect(
      decideSync(row(), [pr(2, "closed"), pr(3, "closed")], false)
    ).toEqual({ kind: "stuck", reason });
    expect(
      decideSync(
        row({ syncedClosed: reason }),
        [pr(2, "closed"), pr(3, "closed")],
        false
      )
    ).toEqual({ kind: "none" });
  });

  test("unsticks a task stuck by sync once a PR is open", () => {
    expect(
      decideSync(
        row({ status: "blocked", syncStuck: true }),
        [pr(2, "open")],
        false
      )
    ).toEqual({
      kind: "open",
      unstick: true,
      ready: null,
    });
  });

  test("marks a newly ready PR for review", () => {
    const ready = pr(2, "open", { draft: false });
    expect(decideSync(row(), [merged, ready], false)).toEqual({
      kind: "open",
      unstick: false,
      ready: ready.url,
    });
    expect(
      decideSync(row({ status: "blocked", syncStuck: true }), [ready], false)
    ).toEqual({
      kind: "open",
      unstick: true,
      ready: ready.url,
    });
  });

  test("never undoes rework or reviews twice", () => {
    const ready = pr(2, "open", { draft: false });
    expect(
      decideSync(row({ syncedReview: ready.url }), [ready], false)
    ).toEqual({ kind: "none" });
    expect(decideSync(row({ review: true }), [ready], false)).toEqual({
      kind: "none",
    });
    expect(decideSync(row({ status: "blocked" }), [ready], false)).toEqual({
      kind: "none",
    });
  });

  test("does nothing while only drafts are open", () => {
    expect(decideSync(row(), [pr(2, "open")], false)).toEqual({ kind: "none" });
  });
});

describe("readPr", () => {
  const url = "https://github.com/o/r/pull/7";
  const res = (
    status: number,
    body = "",
    remaining: string | null = null,
    retryAfter: string | null = null
  ) => ({
    status,
    body,
    remaining,
    retryAfter,
  });

  test("reads a PR's state", () => {
    expect(
      readPr(
        url,
        res(
          200,
          '{"state":"closed","merged_at":"2026-01-01T00:00:00Z","draft":false,"number":7}'
        ),
        "T"
      )
    ).toEqual({
      url,
      state: "closed",
      mergedAt: "2026-01-01T00:00:00Z",
      draft: false,
      number: 7,
    });
    expect(
      readPr(
        url,
        res(200, '{"state":"open","merged_at":null,"draft":true,"number":7}'),
        "T"
      )
    ).toMatchObject({ mergedAt: "", draft: true });
  });

  test.each([
    [res(401), "GitHub rejected T (HTTP 401)"],
    [res(403, "", "0"), "GitHub rate limit hit (HTTP 403)"],
    [res(429, "", null, "60"), "GitHub rate limit hit (HTTP 429)"],
    [res(403, "", "4999"), "T lacks access (HTTP 403)"],
    [res(404), "not found, or T cannot see the repo (HTTP 404)"],
    [res(500), "HTTP 500"],
    [res(200, "<html>"), "GitHub sent no PR state"],
    [res(200, '{"message":"x"}'), "GitHub sent no PR state"],
  ])("names the cause: %o", (response, message) =>
    expect(readPr(url, response, "T")).toBe(message)
  );
});

test("tsv escapes like jq @tsv", () => {
  expect(tsv(["a\tb", "c\\d\ne"])).toBe("a\\tb\tc\\\\d\\ne");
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
    expect(shown.external_ref).toBe("https://github.com/o/foo/pull/3");
    expect(shown.metadata.synced_review).toBe(
      "https://github.com/o/foo/pull/3"
    );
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

  test("sync tries every task, then fails without a token", () => {
    const ids = ["One", "Two"].map((title) =>
      cli("todo", "foo", title).out.trim()
    );
    for (const [i, id] of ids.entries()) {
      cli("review", id, `https://github.com/o/foo/pull/${i + 1}`);
    }
    const p = Bun.spawnSync({
      cmd: [join(import.meta.dir, "task"), "t", "sync"],
      env: { ...process.env, HOME: home, PERSONAL_ACCESS_TOKEN: "" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(p.exitCode).toBe(1);
    const err = p.stderr.toString();
    for (const [i, id] of ids.entries()) {
      expect(err).toContain(
        `${id}: cannot read https://github.com/o/foo/pull/${
          i + 1
        }: PERSONAL_ACCESS_TOKEN is empty, or zsh -ic could not read it\n`
      );
    }
  }, 60_000);

  test("next skips a repo whose path is not a directory", () => {
    writeFileSync(join(home, "code", "file"), "");
    const id = cli("todo", "file/x", "Nowhere").out.trim();
    cli("go", id);
    expect(cli("next")).toMatchObject({ code: 0 });
    cli("done", id);
  }, 60_000);

  test("refuses bad arguments with usage", () => {
    expect(cli("go").code).toBe(2);
    expect(cli("bogus").code).toBe(2);
    expect(cli("review", "t-x", "   ").code).toBe(2);
    expect(
      cli("review", "t-x", "a\u2028pr: https://github.com/o/r/pull/5").code
    ).toBe(2);
    expect(cli("deploys", "foo", "maybe").code).toBe(2);
    expect(cli().code).toBe(2);
  }, 60_000);
});
