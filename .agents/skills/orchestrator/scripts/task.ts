import { statSync } from "node:fs";
import { Command, CommanderError } from "commander";
import { sortBy, uniq } from "es-toolkit";
import { z } from "zod";

export const labels = {
  user: "needs-user",
  todo: "todo",
  review: "review",
  deploy: "deploy",
  parked: "parked",
} as const;

const strings = z.array(z.string()).default([]);
const nullableStrings = z
  .array(z.string())
  .nullish()
  .transform((v) => v ?? []);

export const metaSchema = z.looseObject({
  session_id: z.string().optional(),
  session_url: z.string().optional(),
  stuck: z.string().optional(),
  closed: strings,
  prs: strings,
  refs: strings,
  merged: strings,
  synced_review: z.string().optional(),
});
export type Meta = z.output<typeof metaSchema>;

export const taskSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: z.string(),
  priority: z.number(),
  created_at: z.string(),
  labels: nullableStrings,
  defer_until: z.string().nullish(),
  metadata: metaSchema.nullish().transform((v) => v ?? metaSchema.parse({})),
});
export type Task = z.output<typeof taskSchema>;

const blockedSchema = z.object({ id: z.string(), blocked_by: nullableStrings });
export type Blocked = z.output<typeof blockedSchema>;

const prSchema = z.object({
  state: z.string(),
  merged_at: z.string().nullish(),
  draft: z.boolean().nullish(),
  number: z.number(),
});

export type Category =
  | "backlog"
  | "user"
  | "blocked"
  | "deploy"
  | "review"
  | "todo"
  | "progress"
  | "other";

export const hasLabel = (task: Task, label: string) =>
  task.labels.includes(label);

export function repoOf(task: Task): string | null {
  const label = task.labels.find((l) => l.startsWith("repo:"));
  return label === undefined ? null : label.slice("repo:".length);
}

const isActive = (task: Task) =>
  ["in_progress", "hooked", "blocked"].includes(task.status);

export const blockersOf = (blocked: Blocked[]) =>
  new Map(blocked.map((b) => [b.id, b.blocked_by]));

export function category(
  task: Task,
  blockers: Map<string, string[]>
): Category {
  if (task.status === "deferred") return "backlog";
  if (hasLabel(task, labels.user)) return "user";
  if (task.status === "blocked") return "blocked";
  if (hasLabel(task, labels.deploy) && task.status !== "closed")
    return "deploy";
  if (hasLabel(task, labels.review)) return "review";
  if (hasLabel(task, labels.todo)) return "todo";
  if ((blockers.get(task.id) ?? []).length > 0) return "blocked";
  if (isActive(task) || task.status === "open") return "progress";
  return "other";
}

const ordered = (tasks: Task[]) => sortBy(tasks, ["priority", "created_at"]);
const visible = (all: Task[]) => all.filter((t) => t.status !== "pinned");

export function next(all: Task[], blocked: Blocked[]): string[] {
  const blockers = blockersOf(blocked);
  const tasks = visible(all);
  const holds = [labels.user, labels.deploy, labels.review];
  const busy = new Set(
    tasks
      .filter((t) => isActive(t) && !holds.some((l) => hasLabel(t, l)))
      .map(repoOf)
  );
  const ready = tasks.filter(
    (t) =>
      category(t, blockers) === "progress" &&
      t.status === "open" &&
      repoOf(t) !== null &&
      !busy.has(repoOf(t))
  );
  const byRepo = Map.groupBy(ordered(ready), (t) => repoOf(t)!);
  return ordered(
    [...byRepo.keys()].sort().map((repo) => byRepo.get(repo)![0])
  ).map((t) => `${t.id}\t${repoOf(t)}`);
}

const link = (text: string, url: string | undefined) =>
  url?.startsWith("https://") ? `[${text}](${url})` : text;

function prText(url: string): string {
  const m = /\/([^/]+)\/pull\/([0-9]+)/.exec(url);
  return m ? `${m[1]}#${m[2]}` : "PR";
}

const ref = (task: Task) =>
  `\`${task.id}\` ` +
  link(task.title, task.metadata.prs.at(-1) ?? task.metadata.session_url);

const sections: [Category, string][] = [
  ["user", "User tasks"],
  ["todo", "Todo"],
  ["blocked", "Blocked"],
  ["progress", "In progress"],
  ["review", "Ready for review"],
  ["deploy", "Awaiting deploy"],
  ["backlog", "Backlog"],
];

export function list(
  all: Task[],
  blocked: Blocked[],
  repos: Record<string, string>
): string {
  const blockers = blockersOf(blocked);
  const tasks = visible(all);
  const byId = new Map(all.map((t) => [t.id, t]));
  const blocker = (id: string) => {
    const found = byId.get(id);
    return found ? ref(found) : `\`${id}\` closed`;
  };
  const line = (t: Task): string => {
    const repo = repoOf(t);
    const { session_url, stuck, prs, refs } = t.metadata;
    const by = blockers.get(t.id) ?? [];
    const blocks = tasks.filter((o) =>
      (blockers.get(o.id) ?? []).includes(t.id)
    );
    return [
      `- \`${t.id}\` ${t.title}`,
      ...(repo === null ? [] : [link(repo, repos[repo])]),
      ...(session_url === undefined ? [] : [link("session", session_url)]),
      ...(hasLabel(t, labels.parked) ? ["parked"] : []),
      ...prs.map((u) => link(prText(u), u)),
      ...refs.map((r) =>
        r.startsWith("https://") ? link("ref", r) : `\`${r}\``
      ),
      ...(stuck === undefined ? [] : [`stuck: ${stuck}`]),
      ...(t.status === "deferred" && t.defer_until
        ? [`until ${t.defer_until.slice(0, 10)}`]
        : []),
      ...(by.length > 0 ? ["blocked by " + by.map(blocker).join(", ")] : []),
      ...(blocks.length > 0 ? ["blocks " + blocks.map(ref).join(", ")] : []),
      ...(t.status === "open" && category(t, blockers) === "progress"
        ? ["queued"]
        : []),
    ].join(", ");
  };
  const groups = Map.groupBy(tasks, (t) => category(t, blockers));
  const count = (c: Category) => (groups.get(c) ?? []).length;
  const summary = sections
    .map(([c, name]) => `- ${name}: ${count(c)}`)
    .join("\n");
  const body = sections.map(([c, name]) => {
    const lines = ordered(groups.get(c) ?? []).map(line);
    return `## ${name}\n\n${lines.length > 0 ? lines.join("\n") : "None."}\n`;
  });
  return [`## Summary\n\n${summary}\n`, ...body].join("\n");
}

export function httpsUrl(remote: string): string {
  const url = remote
    .replace(/[?#].*$/, "")
    .replace(/^ssh:\/\/([^@/]*@)?([^/:]+)(:[0-9]+)?\//, "https://$2/")
    .replace(/^[^@/:]+@([^:/]+):/, "https://$1/")
    .replace(/^https?:\/\/[^/]*@/, "https://")
    .replace(/\.git$/, "");
  return /^https:\/\/[A-Za-z0-9.-]+(\/[A-Za-z0-9._-]+)+$/.test(url) ? url : "";
}

export const tokenVar = (url: string) =>
  url.toLowerCase().startsWith("https://github.com/nycdsa/")
    ? "NYCDSA_ACCESS_TOKEN"
    : "PERSONAL_ACCESS_TOKEN";

const githubPr =
  /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([0-9]+)$/;

export function apiUrl(url: string): string | null {
  const m = githubPr.exec(url);
  return m
    ? `https://api.github.com/repos/${m[1]}/${m[2]}/pulls/${m[3]}`
    : null;
}

export type PrState = {
  url: string;
  state: string;
  mergedAt: string;
  draft: boolean | null;
  number: number;
};

export type SyncAction =
  | { kind: "none" }
  | { kind: "await-deploy"; merged: string[] }
  | { kind: "close"; merged: string[] }
  | { kind: "stuck"; closed: string[] }
  | { kind: "open"; unstick: boolean; ready: string | null };

export const syncedPrs = (task: Task) =>
  task.status === "closed"
    ? []
    : task.metadata.prs.filter((u) => githubPr.test(u));

export const stuckReason = (closed: string[]) =>
  `PR closed without merging: ${closed.join(" ")}`;

export function decideSync(
  task: Task,
  prs: PrState[],
  deploys: boolean
): SyncAction {
  const meta = task.metadata;
  const isMerged = (pr: PrState) => pr.state === "closed" && pr.mergedAt !== "";
  const merged = prs.filter(isMerged).map((pr) => `#${pr.number}`);
  const closed = prs
    .filter((pr) => pr.state === "closed" && !isMerged(pr))
    .map((pr) => `#${pr.number}`);
  const live = prs.filter((pr) => pr.state !== "closed");
  const ready = live.filter((pr) => pr.draft === false).at(-1)?.url ?? null;
  const syncStuck = task.status === "blocked" && meta.closed.length > 0;
  if (live.length === 0) {
    if (meta.refs.length > 0) return { kind: "none" };
    if (merged.length > 0) {
      if (!deploys) return { kind: "close", merged };
      return hasLabel(task, labels.deploy)
        ? { kind: "none" }
        : { kind: "await-deploy", merged };
    }
    return syncStuck && meta.closed.join(" ") === closed.join(" ")
      ? { kind: "none" }
      : { kind: "stuck", closed };
  }
  const review =
    ready !== null &&
    !hasLabel(task, labels.review) &&
    meta.synced_review !== ready &&
    (task.status === "in_progress" || syncStuck);
  if (!syncStuck && !review) return { kind: "none" };
  return { kind: "open", unstick: syncStuck, ready: review ? ready : null };
}

export type PrResponse = {
  status: number;
  remaining: string | null;
  retryAfter: string | null;
  body: string;
};

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

export function readPr(
  url: string,
  response: PrResponse,
  tokenName: string
): PrState | string {
  const { status, remaining, retryAfter } = response;
  if (status === 401) return `GitHub rejected ${tokenName} (HTTP 401)`;
  if (status === 403 || status === 429) {
    return remaining === "0" || (retryAfter ?? "") !== ""
      ? `GitHub rate limit hit (HTTP ${status})`
      : `${tokenName} lacks access (HTTP ${status})`;
  }
  if (status === 404)
    return `not found, or ${tokenName} cannot see the repo (HTTP 404)`;
  if (status !== 200) return `HTTP ${status}`;
  const pr = prSchema.safeParse(parseJson(response.body));
  if (!pr.success) return "GitHub sent no PR state";
  const { state, merged_at, draft, number } = pr.data;
  return {
    url,
    state,
    mergedAt: merged_at ?? "",
    draft: draft ?? null,
    number,
  };
}

const scripts = import.meta.dir;

export class Exit extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
  }
}

function fail(message: string, code = 1): never {
  console.error(message);
  throw new Exit(code);
}

type Result = { code: number; out: string };

function run(cmd: string[], quietErrors = false): Result {
  const p = Bun.spawnSync({
    cmd,
    stdin: "inherit",
    stdout: "pipe",
    stderr: quietErrors ? "ignore" : "inherit",
  });
  return { code: p.exitCode ?? 1, out: p.stdout.toString().trimEnd() };
}

function check(result: Result): string {
  if (result.code !== 0) throw new Exit(result.code);
  return result.out;
}

type Change = {
  status?: string;
  add?: string[];
  remove?: string[];
  unset?: string[];
  set?: Partial<Meta>;
};

const flags = (flag: string, values: (string | undefined)[] = []) =>
  values.flatMap((v) => (v ? [flag, v] : []));

export class Store {
  constructor(readonly scope: string) {}

  bd(...args: string[]): string {
    return check(run([`${scripts}/tasks`, this.scope, ...args]));
  }

  json<T extends z.ZodType>(schema: T, ...args: string[]): z.output<T> {
    return schema.parse(JSON.parse(this.bd(...args, "--json")));
  }

  update(id: string, { status, add, remove, unset, set }: Change): void {
    this.bd(
      "update",
      id,
      ...flags("-s", [status]),
      ...flags("--add-label", add),
      ...flags("--remove-label", remove),
      ...flags("--unset-metadata", unset)
    );
    if (set) this.bd("update", id, "--metadata", JSON.stringify(set));
  }

  show(id: string): Task {
    return (
      this.json(z.array(taskSchema), "show", id)[0] ?? fail(`no task ${id}`)
    );
  }

  wake(): void {
    this.bd("ready", "--json", "--limit", "0");
  }

  all(): Task[] {
    return this.json(z.array(taskSchema), "list", "--limit", "0");
  }

  blocked(): Blocked[] {
    return this.json(z.array(blockedSchema), "blocked");
  }
}

const repoLabel = (repo: string) =>
  check(run([`${scripts}/repo`, "label", repo]));

function repoDir(repo: string): string | null {
  const result = run([`${scripts}/repo`, "dir", repo], true);
  return result.code === 0 ? result.out : null;
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function repoUrls(all: Task[]): Record<string, string> {
  const urls: Record<string, string> = {};
  for (const repo of uniq(all.map(repoOf).filter((r) => r !== null))) {
    const dir = repoDir(repo);
    if (dir === null) continue;
    const remote = run(["git", "-C", dir, "remote", "get-url", "origin"], true);
    const url = httpsUrl(remote.out);
    if (url !== "") urls[repo] = url;
  }
  return urls;
}

const tokens = new Map<string, string>();

function token(name: string): string {
  if (!tokens.has(name)) {
    const script = `zsh -ic 'printf %s "\${(P)1}" >&3' zsh "$1" 3>&1 >/dev/null 2>&1 </dev/null`;
    const read = run(["sh", "-c", script, "sh", name], true);
    tokens.set(name, read.code === 0 ? read.out : "");
  }
  return tokens.get(name)!;
}

async function fetchPr(url: string): Promise<PrState | string> {
  const name = tokenVar(url);
  if (token(name) === "")
    return `${name} is empty, or zsh -ic could not read it`;
  try {
    const res = await fetch(apiUrl(url)!, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token(name)}`,
      },
      signal: AbortSignal.timeout(20_000),
    });
    const response = {
      status: res.status,
      remaining: res.headers.get("x-ratelimit-remaining"),
      retryAfter: res.headers.get("retry-after"),
      body: await res.text(),
    };
    return readPr(url, response, name);
  } catch (e) {
    return `request failed: ${e instanceof Error ? e.message : String(e)}`;
  }
}

function apply(store: Store, id: string, action: SyncAction): void {
  switch (action.kind) {
    case "await-deploy": {
      const merged = action.merged.join(" ");
      store.update(id, {
        status: "in_progress",
        add: [labels.deploy],
        remove: [labels.review],
        unset: ["stuck", "closed"],
        set: { merged: action.merged },
      });
      console.log(`${id}: merged as ${merged}, awaits deploy`);
      return;
    }
    case "close": {
      const merged = action.merged.join(" ");
      store.bd("close", id, "--force", "-r", `Merged as ${merged}`);
      console.log(`${id}: done, merged as ${merged}`);
      return;
    }
    case "stuck": {
      const reason = stuckReason(action.closed);
      store.update(id, {
        status: "blocked",
        set: { stuck: reason, closed: action.closed },
      });
      console.log(`${id}: stuck, ${reason}`);
      return;
    }
    case "open":
      if (action.unstick) {
        store.update(id, { status: "in_progress", unset: ["stuck", "closed"] });
        console.log(`${id}: in progress, a PR is open`);
      }
      if (action.ready !== null) {
        store.update(id, {
          add: [labels.review],
          set: { synced_review: action.ready },
        });
        console.log(`${id}: ready for review, ${action.ready}`);
      }
  }
}

async function readPrs(task: Task): Promise<PrState[] | null> {
  const prs: PrState[] = [];
  for (const url of syncedPrs(task)) {
    const pr = await fetchPr(url);
    if (typeof pr === "string") {
      console.error(`${task.id}: cannot read ${url}: ${pr}`);
      return null;
    }
    prs.push(pr);
  }
  return prs;
}

async function sync(store: Store): Promise<boolean> {
  store.wake();
  const kv = store.json(z.record(z.string(), z.unknown()), "kv", "list");
  const deploys = (task: Task) => `deploys:${repoOf(task)}` in kv;
  let ok = true;
  for (const task of store.all()) {
    if (task.status === "deferred" || syncedPrs(task).length === 0) continue;
    const prs = await readPrs(task);
    if (prs === null) ok = false;
    else apply(store, task.id, decideSync(task, prs, deploys(task)));
  }
  return ok;
}

const reviewUrl =
  /^(https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[0-9]+)([/?#]\S*)?$|^https:\/\/\S+\/(pull|merge_requests)\/[0-9]+([/?#]\S*)?$/;

function review(store: Store, id: string, target: string): void {
  const m = reviewUrl.exec(target);
  if (!m && (!/\S/.test(target) || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(target))) {
    fail("a ref is one line of text", 2);
  }
  const { prs, refs } = store.show(id).metadata;
  const pr = m && (m[1] ?? target);
  store.update(id, {
    status: "in_progress",
    add: [labels.review],
    remove: [labels.deploy],
    unset: ["stuck", "closed"],
    set: pr
      ? { prs: uniq([...prs, pr]), synced_review: pr }
      : { refs: uniq([...refs, target]) },
  });
}

export function program(scope: string): Command {
  const store = new Store(scope);
  const cli = new Command("task")
    .usage("<scope> <command> [args]")
    .exitOverride()
    .showHelpAfterError();
  const command = (
    spec: string,
    description: string,
    action: (...args: string[]) => unknown
  ) => {
    cli
      .command(spec)
      .description(description)
      .action(async (...args) => {
        await action(...args);
      });
  };

  command(
    "todo <repo> <title>",
    "add a task that waits for the user's go",
    (repo, title) => {
      const label = `${labels.todo},repo:${repoLabel(repo)}`;
      console.log(store.bd("q", "-l", label, "--", title));
    }
  );
  command(
    "user <title> [blocks]",
    "add a task for the user, blocking another task",
    (title, blocks) => {
      if (blocks) store.show(blocks);
      const id = store.bd("q", "-l", labels.user, "--", title);
      if (blocks) store.bd("dep", "add", blocks, id);
      console.log(id);
    }
  );
  command("go <id>", "the user gave the go", (id) =>
    store.update(id, { remove: [labels.todo] })
  );
  command("hold <id>", "wait for the user's go again", (id) =>
    store.update(id, { add: [labels.todo] })
  );
  command("after <id> <blocker>", "wait until the blocker closes", (id, by) =>
    store.bd("dep", "add", id, by)
  );
  command(
    "backlog <id> [until]",
    "set it aside; an until such as +2w or 2027-01-15 brings it back then",
    (id, until) => {
      if (until === undefined) store.bd("update", id, "--defer", "");
      store.bd("defer", id, ...flags("--until", [until]));
    }
  );
  command("unbacklog <id>", "bring it back from the backlog", (id) =>
    store.bd("undefer", id)
  );
  command("next", "tasks that may start now: id and repo", () => {
    store.wake();
    for (const line of next(store.all(), store.blocked())) {
      const dir = repoDir(line.split("\t")[1]);
      if (dir !== null && isDir(dir)) console.log(line);
    }
  });
  command(
    "start <id> <session> <link>",
    "a child session works on it",
    (id, session, link) =>
      store.update(id, {
        status: "in_progress",
        remove: [labels.todo, labels.parked],
        unset: ["stuck", "closed"],
        set: { session_id: session, session_url: link },
      })
  );
  command("session <id>", "the child's session id and link", (id) => {
    const { session_id, session_url } = store.show(id).metadata;
    console.log(`${session_id ?? ""}\t${session_url ?? ""}`);
  });
  command(
    "park <id>",
    "its child was stopped on purpose: keep the session, but don't resume it",
    (id) => {
      if (!store.show(id).metadata.session_id) {
        fail(`${id} has no session to park: run task start first`);
      }
      store.update(id, { add: [labels.parked] });
    }
  );
  command("unpark <id>", "resume it again when its window is gone", (id) =>
    store.update(id, { remove: [labels.parked] })
  );
  command("stuck <id> <reason>", "the child cannot go on", (id, reason) =>
    store.update(id, {
      status: "blocked",
      unset: ["closed"],
      set: { stuck: reason },
    })
  );
  command(
    "review <id> <ref>",
    "work awaits the user's review: a PR URL, doc link, branch@sha or file path",
    (id, ref) => review(store, id, ref)
  );
  command("rework <id>", "the user sent it back to the child", (id) =>
    store.update(id, { remove: [labels.review, labels.deploy, labels.parked] })
  );
  command("done <id> [reason]", "close it", (id, reason) =>
    store.bd("close", id, "--force", ...flags("-r", [reason]))
  );
  command(
    "deploys <repo> <state>",
    "on or off: the repo's merged tasks wait for deployed",
    (repo, state) => {
      if (state !== "on" && state !== "off") {
        fail(`deploys takes on or off, not ${state}`, 2);
      }
      const key = `deploys:${repoLabel(repo)}`;
      if (state === "on") store.bd("kv", "set", key, "1");
      else store.bd("kv", "clear", key);
    }
  );
  command("deployed <id>", "its merged work is deployed: close it", (id) => {
    const task = store.show(id);
    if (!hasLabel(task, labels.deploy)) {
      fail(
        `${id} does not await a deploy: run task sync, or close it with task done`
      );
    }
    const merged = task.metadata.merged.join(" ");
    store.bd("close", id, "--force", "-r", `Merged as ${merged}, deployed`);
  });
  command("list", "the task list, as markdown", () => {
    const repos = repoUrls(store.all());
    store.wake();
    console.log(list(store.all(), store.blocked(), repos));
  });
  command("sync", "move tasks by their GitHub PRs' state", async () => {
    if (!(await sync(store))) throw new Exit(1);
  });
  return cli;
}

export async function main(argv: string[]): Promise<number> {
  const [scope = "", ...args] = argv;
  const rest = scope.startsWith("-") ? argv : args;
  if (scope === "") {
    console.error("usage: task <scope> <command> [args]");
    return 2;
  }
  try {
    await program(scope).parseAsync(rest, { from: "user" });
    return 0;
  } catch (e) {
    if (e instanceof Exit) return e.code;
    if (e instanceof CommanderError) return e.exitCode === 0 ? 0 : 2;
    throw e;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
