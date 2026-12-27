import { statSync } from "node:fs";
import { request } from "@octokit/request";
import { Command, CommanderError } from "commander";
import { sortBy, uniq } from "es-toolkit";
import hostedGitInfo from "hosted-git-info";
import { z } from "zod";

export const labels = {
  user: "needs-user",
  todo: "todo",
  parked: "parked",
} as const;

export const acceptKeys = {
  allPrsMerged: "no PR is open, and one merged",
  deployed: "its merged work is deployed",
  reviewed: "the user approved its ref",
} as const;
const prKey = /^pr([1-9][0-9]*)$/;
const keyHelp = `${Object.keys(acceptKeys).join(", ")} or pr<number>`;
export const isAcceptKey = (key: string) =>
  Object.hasOwn(acceptKeys, key) || prKey.test(key);
const isPrKey = (key: string) => key === "allPrsMerged" || prKey.test(key);

const strings = z.array(z.string()).catch([]);
const text = z.string().optional().catch(undefined);
const nullableStrings = z
  .array(z.string())
  .nullish()
  .transform((v) => v ?? []);

export const metaSchema = z.looseObject({
  session_id: text,
  session_url: text,
  stuck: text,
  closed: strings,
  prs: strings,
  refs: strings,
  merged: strings,
  synced_review: text,
  acceptWhen: z.record(z.string(), z.literal(true)).optional().catch(undefined),
});
export type Meta = z.output<typeof metaSchema>;

export const taskSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    status: z.string(),
    priority: z.number(),
    created_at: z.string(),
    labels: nullableStrings,
    defer_until: z.string().nullish(),
    metadata: metaSchema.catch(() => metaSchema.parse({})),
  })
  .superRefine(({ id, metadata: m }, ctx) => {
    if (m.acceptWhen === undefined && m.prs.length + m.refs.length > 0)
      ctx.addIssue({
        code: "custom",
        message: `${id} has PRs or refs but no valid acceptWhen`,
      });
  });
export type Task = z.output<typeof taskSchema>;

const blockedSchema = z.object({ id: z.string(), blocked_by: nullableStrings });
export type Blocked = z.output<typeof blockedSchema>;

export type PrState = {
  url: string;
  state: string;
  merged_at: string | null;
  draft?: boolean;
  number: number;
};

const sections = [
  ["user", "User tasks"],
  ["todo", "Todo"],
  ["blocked", "Blocked"],
  ["progress", "In progress"],
  ["backlog", "Backlog"],
] as const;

export type Category = typeof sections[number][0] | "other";

export const hasLabel = (task: Task, label: string) =>
  task.labels.includes(label);

export const reposOf = (task: Task) =>
  task.labels
    .filter((l) => l.startsWith("repo:"))
    .map((l) => l.slice("repo:".length))
    .sort();

const isActive = (task: Task) =>
  ["in_progress", "hooked", "blocked"].includes(task.status);

export const pending = (task: Task) =>
  Object.keys(task.metadata.acceptWhen ?? {});

export const blockersOf = (blocked: Blocked[]) =>
  new Map(blocked.map((b) => [b.id, b.blocked_by]));

export function category(
  task: Task,
  blockers: Map<string, string[]>
): Category {
  if (task.status === "deferred") return "backlog";
  if (hasLabel(task, labels.user)) return "user";
  if (task.status === "blocked") return "blocked";
  if (hasLabel(task, labels.todo)) return "todo";
  if ((blockers.get(task.id) ?? []).length > 0) return "blocked";
  if (isActive(task) || task.status === "open") return "progress";
  return "other";
}

const ordered = (tasks: Task[]) => sortBy(tasks, ["priority", "created_at"]);
const visible = (all: Task[]) => all.filter((t) => t.status !== "pinned");

export function next(
  all: Task[],
  blocked: Blocked[],
  present: (repo: string) => boolean = () => true
): string[] {
  const blockers = blockersOf(blocked);
  const tasks = visible(all);
  const taken = new Set(
    tasks
      .filter((t) => isActive(t) && !hasLabel(t, labels.user))
      .flatMap(reposOf)
  );
  const picked: Task[] = [];
  const byRepo = sortBy(tasks, [
    "priority",
    "created_at",
    (t) => reposOf(t)[0] ?? "",
  ]);
  for (const t of byRepo) {
    const repos = reposOf(t);
    if (
      category(t, blockers) !== "progress" ||
      t.status !== "open" ||
      repos.length === 0 ||
      repos.some((r) => !present(r))
    )
      continue;
    const free = repos.every((r) => !taken.has(r));
    repos.forEach((r) => taken.add(r));
    if (free) picked.push(t);
  }
  return picked.map((t) => [t.id, ...reposOf(t)].join("\t"));
}

const link = (text: string, url: string | undefined) =>
  url?.startsWith("https://") ? `[${text}](${url})` : text;

function prText(url: string): string {
  const m = /\/([^/]+)\/pull\/([0-9]+)/.exec(url);
  return m ? `${m[1]}#${m[2]}` : "PR";
}

export function list(
  all: Task[],
  blocked: Blocked[],
  repos: Record<string, string>
): string {
  const blockers = blockersOf(blocked);
  const tasks = visible(all);
  const ids = (list: string[]) => list.map((id) => `\`${id}\``).join(", ");
  const line = (t: Task): string => {
    const { session_url, stuck, prs, refs } = t.metadata;
    const by = blockers.get(t.id) ?? [];
    const blocks = tasks
      .filter((o) => (blockers.get(o.id) ?? []).includes(t.id))
      .map((o) => o.id);
    const awaits = pending(t).filter((k) => k !== "allPrsMerged");
    return [
      `- \`${t.id}\` ${t.title}`,
      ...reposOf(t).map((r) => link(r, repos[r])),
      ...(session_url === undefined ? [] : [link("session", session_url)]),
      ...(hasLabel(t, labels.parked) ? ["parked"] : []),
      ...prs.map((u) => link(prText(u), u)),
      ...refs.map((r) =>
        r.startsWith("https://") ? link("ref", r) : `\`${r}\``
      ),
      ...(awaits.length > 0 ? [`awaits ${awaits.join(" ")}`] : []),
      ...(stuck === undefined ? [] : [`stuck: ${stuck}`]),
      ...(t.status === "deferred" && t.defer_until
        ? [`until ${t.defer_until.slice(0, 10)}`]
        : []),
      ...(by.length > 0 ? [`blocked by ${ids(by)}`] : []),
      ...(blocks.length > 0 ? [`blocks ${ids(blocks)}`] : []),
      ...(t.status === "open" && category(t, blockers) === "progress"
        ? ["queued"]
        : []),
    ].join(", ");
  };
  const groups = Map.groupBy(tasks, (t) => category(t, blockers));
  return sections
    .map(([c, name]) => {
      const lines = ordered(groups.get(c) ?? []).map(line);
      return `## ${name}\n\n${lines.length > 0 ? lines.join("\n") : "None."}\n`;
    })
    .join("\n");
}

export const httpsUrl = (remote: string) =>
  hostedGitInfo.fromUrl(remote)?.browse() ?? "";

export const tokenVar = (url: string) =>
  url.toLowerCase().startsWith("https://github.com/nycdsa/")
    ? "NYCDSA_ACCESS_TOKEN"
    : "PERSONAL_ACCESS_TOKEN";

const githubPr =
  /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/([0-9]+)(?=[/?#]|$)/;

export type SyncAction =
  | { kind: "none" }
  | { kind: "await"; merged: string[] }
  | { kind: "stuck"; closed: string[] }
  | { kind: "open"; unstick: boolean; ready: string | null };

export const syncedPrs = (task: Task) =>
  task.status === "closed"
    ? []
    : task.metadata.prs.filter((u) => githubPr.test(u));

export const stuckReason = (closed: string[]) =>
  `PR closed without merging: ${closed.join(" ")}`;

const isMerged = (pr: PrState) => pr.merged_at !== null;

export function metBy(task: Task, prs: PrState[]): string[] {
  const merged = new Set(prs.filter(isMerged).map((pr) => pr.number));
  const settled = merged.size > 0 && prs.every((pr) => pr.state === "closed");
  return pending(task).filter((key) => {
    if (key === "allPrsMerged") return settled;
    const n = prKey.exec(key)?.[1];
    return n !== undefined && merged.has(Number(n));
  });
}

export function decideSync(task: Task, prs: PrState[]): SyncAction {
  const meta = task.metadata;
  const merged = prs.filter(isMerged).map((pr) => `#${pr.number}`);
  const closed = prs
    .filter((pr) => pr.state === "closed" && !isMerged(pr))
    .map((pr) => `#${pr.number}`);
  const live = prs.filter((pr) => pr.state !== "closed");
  const ready = live.filter((pr) => pr.draft === false).at(-1)?.url ?? null;
  const syncStuck =
    task.status === "blocked" &&
    meta.closed.length > 0 &&
    meta.stuck === stuckReason(meta.closed);
  if (live.length === 0) {
    if (meta.refs.length > 0) return { kind: "none" };
    const keys = pending(task);
    const lost = closed.filter((n) => keys.includes(`pr${n.slice(1)}`));
    if (merged.length > 0 && lost.length === 0) {
      return meta.merged.join(" ") === merged.join(" ")
        ? { kind: "none" }
        : { kind: "await", merged };
    }
    const unmerged = merged.length > 0 ? lost : closed;
    return meta.closed.join(" ") === unmerged.join(" ")
      ? { kind: "none" }
      : { kind: "stuck", closed: unmerged };
  }
  const review =
    ready !== null &&
    meta.synced_review !== ready &&
    (task.status === "in_progress" || syncStuck);
  if (!syncStuck && !review) return { kind: "none" };
  return { kind: "open", unstick: syncStuck, ready: review ? ready : null };
}

const scripts = import.meta.dir;

function fail(message: string, code = 1): never {
  if (message !== "") console.error(message);
  throw new CommanderError(code, "task.fail", message);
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
  if (result.code !== 0) fail("", result.code);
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
    const parsed = schema.safeParse(JSON.parse(this.bd(...args, "--json")));
    if (!parsed.success) fail(z.prettifyError(parsed.error));
    return parsed.data;
  }

  update(id: string, { status, add, remove, unset, set }: Change): void {
    if (set) this.bd("update", id, "--metadata", JSON.stringify(set));
    const change = [
      ...flags("-s", [status]),
      ...flags("--add-label", add),
      ...flags("--remove-label", remove),
      ...flags("--unset-metadata", unset),
    ];
    if (change.length > 0) this.bd("update", id, ...change);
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
  for (const repo of uniq(all.flatMap(reposOf))) {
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
  if (!tokens.has(name) && process.env[name]) tokens.set(name, process.env[name]);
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
  const [, owner, repo, number] = githubPr.exec(url)!;
  try {
    const { data } = await request(
      "GET /repos/{owner}/{repo}/pulls/{pull_number}",
      {
        owner,
        repo,
        pull_number: Number(number),
        headers: { authorization: `Bearer ${token(name)}` },
        request: { signal: AbortSignal.timeout(20_000) },
      }
    );
    return { ...data, url };
  } catch (e) {
    return `with ${name}: ${e instanceof Error ? e.message : String(e)}`;
  }
}

const asCriteria = (keys: string[]) =>
  Object.fromEntries(keys.map((k) => [k, true as const]));

export function acceptReason(merged: string[], met: string[]): string {
  const parts = [
    ...(merged.length > 0 ? [`Merged as ${merged.join(" ")}`] : []),
    ...met.filter((k) => !isPrKey(k)),
  ];
  return parts.length > 0 ? parts.join(", ") : "Accepted";
}

function meet(
  store: Store,
  task: Task,
  met: string[],
  merged = task.metadata.merged
): Task | null {
  const rest = pending(task).filter((k) => !met.includes(k));
  const acceptWhen = asCriteria(rest);
  const childWork = rest.length > 0 && rest.every((k) => prKey.test(k));
  store.update(task.id, {
    remove: childWork ? [labels.user] : [],
    set: { acceptWhen },
  });
  if (rest.length > 0) {
    return { ...task, metadata: { ...task.metadata, acceptWhen } };
  }
  const reason = acceptReason(merged, met);
  store.bd("close", task.id, "--force", "-r", reason);
  const said = reason[0]!.toLowerCase() + reason.slice(1);
  console.log(`${task.id}: done, ${said}`);
  return null;
}

const withCriteria = (task: Task, keys: string[]) =>
  asCriteria(uniq([...pending(task), ...keys]));

function apply(store: Store, task: Task, action: SyncAction): void {
  const id = task.id;
  switch (action.kind) {
    case "await": {
      const merged = action.merged.join(" ");
      const left = pending(task);
      store.update(id, {
        status: "in_progress",
        add: left.some((k) => prKey.test(k)) ? [] : [labels.user],
        unset: ["stuck", "closed"],
        set: { merged: action.merged },
      });
      const keys = left.join(" ");
      console.log(`${id}: merged as ${merged}, awaits ${keys}`);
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
          add: [labels.user],
          set: { synced_review: action.ready },
        });
        console.log(`${id}: ready for review, ${action.ready}`);
      }
  }
}

async function readPrs(task: Task): Promise<PrState[] | null> {
  const urls = syncedPrs(task);
  const read = await Promise.all(urls.map(fetchPr));
  const prs = read.filter((pr) => typeof pr !== "string");
  read.forEach((pr, i) => {
    if (typeof pr === "string")
      console.error(`${task.id}: cannot read ${urls[i]}: ${pr}`);
  });
  return prs.length === urls.length ? prs : null;
}

async function sync(store: Store): Promise<boolean> {
  if (token("PERSONAL_ACCESS_TOKEN") === "")
    fail("PERSONAL_ACCESS_TOKEN is empty, or zsh -ic could not read it");
  store.wake();
  let ok = true;
  for (const task of store.all()) {
    const waits = task.status === "deferred" || hasLabel(task, labels.todo);
    if (waits || syncedPrs(task).length === 0) continue;
    const prs = await readPrs(task);
    if (prs === null) {
      ok = false;
      continue;
    }
    const met = metBy(task, prs);
    const merged = prs.filter(isMerged).map((pr) => `#${pr.number}`);
    const done = met.length > 0 || pending(task).length === 0;
    const left = done ? meet(store, task, met, merged) : task;
    if (left !== null) apply(store, left, decideSync(left, prs));
  }
  return ok;
}

function review(store: Store, id: string, target: string): void {
  if (!/\S/.test(target) || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(target)) {
    fail("a ref is one line of text");
  }
  const task = store.show(id);
  const { prs, refs } = task.metadata;
  const pr = githubPr.exec(target)?.[0];
  const acceptWhen = withCriteria(task, [pr ? "allPrsMerged" : "reviewed"]);
  store.update(id, {
    status: "in_progress",
    add: [labels.user],
    unset: ["stuck"],
    set: pr
      ? {
          acceptWhen,
          prs: [...prs.filter((u) => u !== pr), pr],
          synced_review: pr,
        }
      : { acceptWhen, refs: uniq([...refs, target]) },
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
      .allowUnknownOption()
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
  command("also <id> <repo>", "the task changes <repo> too", (id, repo) => {
    if (reposOf(store.show(id)).length === 0) {
      fail(`${id} is a user task: it has no repos`);
    }
    store.update(id, { add: [`repo:${repoLabel(repo)}`] });
  });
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
  command("hold <id>", "back to todo: wait for the user's go again", (id) => {
    const task = store.show(id);
    if (reposOf(task).length === 0) fail(`${id} is a user task: it has no go`);
    store.update(id, {
      status: isActive(task) ? "open" : undefined,
      add: [labels.todo],
      remove: [labels.user],
      unset: ["stuck", "closed"],
    });
  });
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
  command("next", "tasks that may start now: id, then its repos", () => {
    store.wake();
    const dirs = new Map<string, boolean>();
    const present = (repo: string) => {
      if (!dirs.has(repo)) {
        const dir = repoDir(repo);
        dirs.set(repo, dir !== null && isDir(dir));
      }
      return dirs.get(repo)!;
    };
    for (const line of next(store.all(), store.blocked(), present))
      console.log(line);
  });
  command(
    "start <id> <session> <link>",
    "a child session works on it",
    (id, session, link) =>
      store.update(id, {
        status: "in_progress",
        remove: [labels.todo, labels.parked],
        unset: ["stuck"],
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
      set: { stuck: reason },
    })
  );
  command(
    "review <id> <ref>",
    "work awaits the user's review: a PR URL, doc link, branch@sha or file path",
    (id, ref) => review(store, id, ref)
  );
  command("rework <id>", "the user sent it back to the child", (id) => {
    if (reposOf(store.show(id)).length === 0) {
      fail(`${id} is a user task: close it with task done`);
    }
    store.update(id, { remove: [labels.user, labels.parked] });
  });
  command("done <id> [reason]", "close it", (id, reason) =>
    store.bd("close", id, "--force", ...flags("-r", [reason]))
  );
  command(
    "await <id> <key>",
    `it closes only once <key> is met too: ${keyHelp}`,
    (id, key) => {
      if (!isAcceptKey(key)) fail(`unknown key ${key}: use ${keyHelp}`);
      const acceptWhen = withCriteria(store.show(id), [key]);
      store.update(id, { set: { acceptWhen } });
    }
  );
  command(
    "met <id> <key>",
    "<key> is met: close it once nothing else is pending",
    (id, key) => {
      const task = store.show(id);
      const keys = pending(task);
      if (!keys.includes(key)) {
        const left = keys.join(" ") || "nothing";
        fail(`${id} does not await ${key}: it awaits ${left}`);
      }
      const left = meet(store, task, [key]);
      if (left !== null) {
        console.log(`${id}: awaits ${pending(left).join(" ")}`);
      }
    }
  );
  command("list", "the task list, as markdown", () => {
    const repos = repoUrls(store.all());
    store.wake();
    console.log(list(store.all(), store.blocked(), repos));
  });
  command("sync", "move tasks by their GitHub PRs' state", async () => {
    if (!(await sync(store))) fail("");
  });
  return cli;
}

export async function main(argv: string[]): Promise<number> {
  const [scope = "", ...args] = argv;
  const rest = scope === "" || scope.startsWith("-") ? argv : args;
  try {
    await program(scope).parseAsync(rest, { from: "user" });
    return 0;
  } catch (e) {
    if (e instanceof CommanderError) return e.exitCode;
    throw e;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
