import { statSync } from "node:fs";
import { sortBy, uniq } from "es-toolkit";
import { z } from "zod";

export const labels = {
  user: "needs-user",
  todo: "todo",
  review: "review",
  deploy: "deploy",
  parked: "parked",
} as const;

const strings = z
  .array(z.string())
  .nullish()
  .transform((v) => v ?? []);
const text = z
  .string()
  .nullish()
  .transform((v) => v ?? "");

export const taskSchema = z.object({
  id: z.string(),
  title: z
    .string()
    .nullish()
    .transform((v) => v ?? null),
  status: z.string(),
  priority: z.number(),
  created_at: z.string(),
  labels: strings,
  notes: text,
  external_ref: text,
  defer_until: z.string().nullish(),
  metadata: z
    .record(z.string(), z.unknown())
    .nullish()
    .transform((v) => v ?? {}),
});
export type Task = z.output<typeof taskSchema>;

const blockedSchema = z.object({ id: z.string(), blocked_by: strings });
export type Blocked = z.output<typeof blockedSchema>;

const prSchema = z.object({
  state: z.string(),
  merged_at: z.string().nullish(),
  draft: z.unknown().transform((d) => (typeof d === "boolean" ? d : null)),
  number: z.union([z.number(), z.string()]),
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

const usageText = `usage: task <scope> <command>
  todo <repo> <title>                  add a task that waits for the user's go
  user <title> [<task id>]             add a task for the user, blocking <task id>
  go <id>                              the user gave the go
  hold <id>                            wait for the user's go again
  after <id> <blocker id>              wait until the blocker closes
  backlog <id> [<until>]               set it aside; an <until> such as
                                       +2w or 2027-01-15 brings it back then
  unbacklog <id>                       bring it back from the backlog
  next                                 tasks that may start now: id and repo
  start <id> <session id> <link>       a child session works on it
  session <id>                         the child's session id and link
  park <id>                            its child was stopped on purpose:
                                       keep the session, but don't resume it
  unpark <id>                          resume it again when its window is gone
  stuck <id> <reason>                  the child cannot go on
  review <id> <PR URL | ref>           work awaits the user's review; a ref is
                                       a doc link, branch@sha or file path
  rework <id>                          the user sent it back to the child
  done <id> [reason]                   close it
  deploys <repo> on|off                <repo>'s merged tasks wait for deployed
  deployed <id>                        its merged work is deployed: close it
  list                                 the task list, as markdown
  sync                                 move tasks by their GitHub PR's state;
                                       in a deploys repo, a merge awaits deployed
`;

export const hasLabel = (task: Task, label: string) =>
  task.labels.includes(label);

export function repoOf(task: Task): string | null {
  const label = task.labels.find((l) => l.startsWith("repo:"));
  return label === undefined ? null : label.slice("repo:".length);
}

const isActive = (task: Task) =>
  ["in_progress", "hooked", "blocked"].includes(task.status);

const present = (value: unknown) =>
  value !== null && value !== undefined && value !== false;

const str = (value: unknown) =>
  typeof value === "string" ? value : JSON.stringify(value ?? null);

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

const link = (text: string, url: unknown) =>
  typeof url === "string" && url.startsWith("https://")
    ? `[${text}](${url})`
    : text;

const scan = (text: string, pattern: RegExp) =>
  [...text.matchAll(pattern)].map((m) => m[1]);

const prNote = /(?<=^|\n)pr: (\S+)/g;
const refNote = /(?<=^|\n)ref: ([^\n]+)/g;

const prLinks = (task: Task) =>
  uniq(
    [...scan(task.notes, prNote), task.external_ref].filter((u) =>
      u.startsWith("https://")
    )
  );

function prText(url: string): string {
  const m = /\/([^/]+)\/pull\/([0-9]+)/.exec(url);
  return m ? `${m[1]}#${m[2]}` : "PR";
}

const reviewRefs = (task: Task) => uniq(scan(task.notes, refNote));

function ref(task: Task): string {
  const url = task.external_ref.startsWith("https://")
    ? task.external_ref
    : task.metadata.session_url;
  const linked = link(task.title ?? "null", url);
  return (
    `\`${task.id}\` ` + (task.title === null && linked === "null" ? "" : linked)
  );
}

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
  const closed = (id: string) =>
    taskSchema.parse({
      id,
      title: "closed",
      status: "closed",
      priority: 0,
      created_at: "",
    });
  const line = (t: Task): string => {
    const repo = repoOf(t);
    const { session_url: session, stuck } = t.metadata;
    const by = blockers.get(t.id) ?? [];
    const blocks = tasks.filter((o) =>
      (blockers.get(o.id) ?? []).includes(t.id)
    );
    return [
      `- \`${t.id}\` ${str(t.title)}`,
      ...(repo === null ? [] : [link(repo, repos[repo])]),
      ...(present(session) ? [link("session", session)] : []),
      ...(hasLabel(t, labels.parked) ? ["parked"] : []),
      ...prLinks(t).map((u) => link(prText(u), u)),
      ...reviewRefs(t).map((r) =>
        r.startsWith("https://") ? link("ref", r) : `\`${r}\``
      ),
      ...(present(stuck) ? [`stuck: ${str(stuck)}`] : []),
      ...(t.status === "deferred" && present(t.defer_until)
        ? [`until ${t.defer_until!.slice(0, 10)}`]
        : []),
      ...(by.length > 0
        ? [
            "blocked by " +
              by.map((id) => ref(byId.get(id) ?? closed(id))).join(", "),
          ]
        : []),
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

const prPattern =
  /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([0-9]+)$/;

export function prUrls(task: Task): string[] {
  const external = task.external_ref;
  if (external !== "" && !prPattern.test(external)) return [];
  return uniq(
    [external, ...scan(task.notes, prNote)].filter((u) => prPattern.test(u))
  ).sort();
}

export type SyncRow = {
  id: string;
  status: string;
  repo: string | null;
  review: boolean;
  deploy: boolean;
  syncStuck: boolean;
  syncedClosed: string;
  syncedReview: string;
  urls: string[];
  hasRefs: boolean;
};

export function syncRow(task: Task): SyncRow | null {
  const urls = prUrls(task);
  if (task.status === "closed" || urls.length === 0) return null;
  const { stuck, synced_closed, synced_review } = task.metadata;
  const syncedClosed = typeof synced_closed === "string" ? synced_closed : "";
  return {
    id: task.id,
    status: task.status,
    repo: repoOf(task),
    review: hasLabel(task, labels.review),
    deploy: hasLabel(task, labels.deploy),
    syncStuck:
      task.status === "blocked" &&
      syncedClosed !== "" &&
      stuck === syncedClosed,
    syncedClosed,
    syncedReview: typeof synced_review === "string" ? synced_review : "",
    urls,
    hasRefs: reviewRefs(task).length > 0,
  };
}

export type PrState = {
  url: string;
  state: string;
  mergedAt: string;
  draft: boolean | null;
  number: number | string;
};

export type SyncAction =
  | { kind: "none" }
  | { kind: "await-deploy"; merged: string }
  | { kind: "close"; merged: string }
  | { kind: "stuck"; reason: string }
  | { kind: "open"; unstick: boolean; ready: string | null };

export function decideSync(
  row: SyncRow,
  prs: PrState[],
  deploys: boolean
): SyncAction {
  const isMerged = (pr: PrState) => pr.state === "closed" && pr.mergedAt !== "";
  const merged = prs.filter(isMerged).map((pr) => `#${pr.number}`);
  const closed = prs
    .filter((pr) => pr.state === "closed" && !isMerged(pr))
    .map((pr) => `#${pr.number}`);
  const live = prs.filter((pr) => pr.state !== "closed");
  const ready = live.filter((pr) => pr.draft === false).at(-1)?.url ?? null;
  if (live.length === 0) {
    if (row.hasRefs) return { kind: "none" };
    if (merged.length > 0) {
      if (!deploys) return { kind: "close", merged: merged.join(" ") };
      return row.deploy
        ? { kind: "none" }
        : { kind: "await-deploy", merged: merged.join(" ") };
    }
    const reason = `PR closed without merging: ${closed.join(" ")}`;
    return row.syncedClosed === reason
      ? { kind: "none" }
      : { kind: "stuck", reason };
  }
  const review =
    ready !== null &&
    !row.review &&
    row.syncedReview !== ready &&
    (row.status === "in_progress" || row.syncStuck);
  if (!row.syncStuck && !review) return { kind: "none" };
  return { kind: "open", unstick: row.syncStuck, ready: review ? ready : null };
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

export function apiUrl(url: string): string | null {
  const m = prPattern.exec(url);
  return m
    ? `https://api.github.com/repos/${m[1]}/${m[2]}/pulls/${m[3]}`
    : null;
}

const tsvEscapes: Record<string, string> = {
  "\\": "\\\\",
  "\t": "\\t",
  "\n": "\\n",
  "\r": "\\r",
};

export const tsv = (values: string[]) =>
  values.map((v) => v.replace(/[\\\t\n\r]/g, (c) => tsvEscapes[c])).join("\t");

const scripts = import.meta.dir;

export class Exit extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
  }
}

function usage(): never {
  process.stderr.write(usageText);
  throw new Exit(2);
}

function need(n: number, min: number, max = min): void {
  if (n < min || n > max) usage();
}

type Result = { code: number; out: string };

function run(cmd: string[], quietErrors = false): Result {
  const p = Bun.spawnSync({
    cmd,
    stdin: "inherit",
    stdout: "pipe",
    stderr: quietErrors ? "ignore" : "inherit",
  });
  return { code: p.exitCode ?? 1, out: p.stdout.toString() };
}

function check(result: Result): string {
  if (result.code !== 0) throw new Exit(result.code);
  return result.out;
}

const chomp = (text: string) => text.replace(/\n+$/, "");

type Change = {
  status?: string;
  add?: string[];
  remove?: string[];
  unset?: string[];
  set?: Record<string, string>;
  ref?: string;
  note?: string;
};

const flags = (flag: string, values: string[] = []) =>
  values.flatMap((v) => [flag, v]);

export class Store {
  constructor(readonly scope: string) {}

  bd(args: string[]): string {
    return check(this.try(args));
  }

  try(args: string[]): Result {
    return run([`${scripts}/tasks`, this.scope, ...args]);
  }

  json<T extends z.ZodType>(schema: T, args: string[]): z.output<T> {
    return schema.parse(JSON.parse(this.bd([...args, "--json"])));
  }

  update(id: string, change: Change): void {
    this.bd([
      "update",
      id,
      ...flags("-s", change.status ? [change.status] : []),
      ...flags("--add-label", change.add),
      ...flags("--remove-label", change.remove),
      ...flags("--unset-metadata", change.unset),
      ...flags("--metadata", change.set ? [JSON.stringify(change.set)] : []),
      ...flags("--external-ref", change.ref ? [change.ref] : []),
      ...flags("--append-notes", change.note ? [change.note] : []),
    ]);
  }

  show(id: string): Task | undefined {
    return this.json(z.array(taskSchema), ["show", id])[0];
  }

  wake(): void {
    this.bd(["ready", "--json", "--limit", "0"]);
  }

  all(): Task[] {
    return this.json(z.array(taskSchema), ["list", "--limit", "0"]);
  }

  blocked(): Blocked[] {
    return this.json(z.array(blockedSchema), ["blocked"]);
  }
}

const repoLabel = (repo: string) =>
  chomp(check(run([`${scripts}/repo`, "label", repo])));

function repoDir(repo: string): string | null {
  const result = run([`${scripts}/repo`, "dir", repo], true);
  return result.code === 0 ? chomp(result.out) : null;
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function repoUrls(all: Task[]): Record<string, string> {
  const repos = uniq(all.map(repoOf).filter((r) => r !== null)).sort();
  const urls: Record<string, string> = {};
  for (const repo of repos) {
    const dir = repoDir(repo);
    if (dir === null) continue;
    const remote = run(["git", "-C", dir, "remote", "get-url", "origin"], true);
    const url = httpsUrl(chomp(remote.out));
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

async function fetchPr(url: string, name: string): Promise<PrState | string> {
  const api = apiUrl(url);
  if (api === null) return "not a GitHub PR URL";
  try {
    const res = await fetch(api, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token(name)}`,
      },
      signal: AbortSignal.timeout(20_000),
    });
    const body = await res.text();
    const header = (key: string) => res.headers.get(key);
    return readPr(
      url,
      {
        status: res.status,
        remaining: header("x-ratelimit-remaining"),
        retryAfter: header("retry-after"),
        body,
      },
      name
    );
  } catch (e) {
    return `request failed: ${e instanceof Error ? e.message : String(e)}`;
  }
}

function apply(store: Store, id: string, action: SyncAction): void {
  switch (action.kind) {
    case "await-deploy":
      store.update(id, { unset: ["stuck", "synced_closed"] });
      store.update(id, {
        status: "in_progress",
        add: [labels.deploy],
        remove: [labels.review],
        set: { merged: action.merged },
        note: `merged: ${action.merged}`,
      });
      console.log(`${id}: merged as ${action.merged}, awaits deploy`);
      return;
    case "close":
      store.bd(["close", id, "--force", "-r", `Merged as ${action.merged}`]);
      console.log(`${id}: done, merged as ${action.merged}`);
      return;
    case "stuck":
      store.update(id, {
        status: "blocked",
        set: { stuck: action.reason, synced_closed: action.reason },
        note: `stuck: ${action.reason}`,
      });
      console.log(`${id}: stuck, ${action.reason}`);
      return;
    case "open":
      if (action.unstick) {
        store.update(id, {
          status: "in_progress",
          unset: ["stuck", "synced_closed"],
        });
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

async function readPrs(row: SyncRow): Promise<PrState[] | null> {
  const prs: PrState[] = [];
  for (const url of row.urls) {
    const name = tokenVar(url);
    const pr =
      token(name) === ""
        ? `${name} is empty, or zsh -ic could not read it`
        : await fetchPr(url, name);
    if (typeof pr === "string") {
      console.error(`${row.id}: cannot read ${url}: ${pr}`);
      return null;
    }
    prs.push(pr);
  }
  return prs;
}

async function sync(store: Store): Promise<boolean> {
  store.wake();
  const kv = store.json(z.record(z.string(), z.unknown()), ["kv", "list"]);
  const deploys = new Set(
    Object.keys(kv)
      .filter((k) => k.startsWith("deploys:"))
      .map((k) => k.slice("deploys:".length))
  );
  const ids = store
    .all()
    .filter((t) => t.status !== "closed" && t.status !== "deferred")
    .map((t) => t.id);
  if (ids.length === 0) return true;
  let ok = true;
  for (const task of store.json(z.array(taskSchema), ["show", ...ids])) {
    const row = syncRow(task);
    if (row === null) continue;
    const prs = await readPrs(row);
    if (prs === null) ok = false;
    else
      apply(
        store,
        row.id,
        decideSync(row, prs, deploys.has(row.repo ?? "null"))
      );
  }
  return ok;
}

const reviewUrl =
  /^(https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[0-9]+)([/?#][\s\S]*)?$/;
const otherReviewUrl =
  /^https:\/\/[^ \t\n\v\f\r]+\/(pull|merge_requests)\/[0-9]+([/?#][^ \t\n\v\f\r]*)?$/;

function review(store: Store, id: string, target: string): void {
  const pr =
    reviewUrl.exec(target)?.[1] ?? (otherReviewUrl.test(target) ? target : "");
  const moved: Change = {
    status: "in_progress",
    add: [labels.review],
    remove: [labels.deploy],
    unset: ["stuck"],
  };
  if (pr !== "") {
    store.update(id, { ...moved, ref: pr, note: `pr: ${pr}` });
    store.update(id, { set: { synced_review: pr } });
    return;
  }
  if (!/[^ \t\n\v\f\r]/.test(target) || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(target)) {
    usage();
  }
  store.update(id, { ...moved, note: `ref: ${target}` });
}

export async function main(argv: string[]): Promise<number> {
  if (argv.length < 2) usage();
  const [scope, command, ...args] = argv;
  const n = args.length;
  const store = new Store(scope);
  const [id] = args;
  switch (command) {
    case "todo": {
      need(n, 2);
      const label = `${labels.todo},repo:${repoLabel(args[0])}`;
      console.log(chomp(store.bd(["q", "-l", label, "--", args[1]])));
      break;
    }
    case "user": {
      need(n, 1, 2);
      if (n === 2) store.bd(["show", args[1]]);
      const created = chomp(store.bd(["q", "-l", labels.user, "--", args[0]]));
      if (n === 2) store.bd(["dep", "add", args[1], created]);
      console.log(created);
      break;
    }
    case "go":
      need(n, 1);
      store.update(id, { remove: [labels.todo] });
      break;
    case "hold":
      need(n, 1);
      store.update(id, { add: [labels.todo] });
      break;
    case "after":
      need(n, 2);
      store.bd(["dep", "add", id, args[1]]);
      break;
    case "backlog":
      need(n, 1, 2);
      if (n !== 2) store.bd(["update", id, "--defer", ""]);
      store.bd(["defer", id, ...flags("--until", args[1] ? [args[1]] : [])]);
      break;
    case "unbacklog":
      need(n, 1);
      store.bd(["undefer", id]);
      break;
    case "next":
      need(n, 0);
      store.wake();
      for (const line of next(store.all(), store.blocked())) {
        const dir = repoDir(line.split("\t")[1]);
        if (dir !== null && isDir(dir)) console.log(line);
      }
      break;
    case "start": {
      need(n, 3);
      const [, sessionId, sessionUrl] = args;
      store.update(id, { unset: ["stuck"] });
      store.update(id, {
        status: "in_progress",
        remove: [labels.todo, labels.parked],
        set: { session_id: sessionId, session_url: sessionUrl },
        note: `session: ${sessionId} ${sessionUrl}`,
      });
      break;
    }
    case "session": {
      need(n, 1);
      const meta = store.show(id)?.metadata ?? {};
      const field = (v: unknown) => (present(v) ? str(v) : "");
      console.log(tsv([field(meta.session_id), field(meta.session_url)]));
      break;
    }
    case "park": {
      need(n, 1);
      const shown = store.try(["show", id, "--json"]);
      const session = z.array(taskSchema).safeParse(parseJson(shown.out))
        .data?.[0]?.metadata.session_id;
      if (shown.code !== 0 || !present(session) || str(session) === "") {
        console.error(`${id} has no session to park: run task start first`);
        return 1;
      }
      store.update(id, { add: [labels.parked] });
      break;
    }
    case "unpark":
      need(n, 1);
      store.update(id, { remove: [labels.parked] });
      break;
    case "stuck":
      need(n, 2);
      store.update(id, {
        status: "blocked",
        set: { stuck: args[1] },
        note: `stuck: ${args[1]}`,
      });
      break;
    case "review":
      need(n, 2);
      review(store, id, args[1]);
      break;
    case "rework":
      need(n, 1);
      store.update(id, {
        remove: [labels.review, labels.deploy, labels.parked],
      });
      break;
    case "done":
      need(n, 1, 2);
      store.bd([
        "close",
        id,
        "--force",
        ...flags("-r", args[1] ? [args[1]] : []),
      ]);
      break;
    case "deploys": {
      need(n, 2);
      const repo = repoLabel(args[0]);
      if (args[1] === "on") store.bd(["kv", "set", `deploys:${repo}`, "1"]);
      else if (args[1] === "off") store.bd(["kv", "clear", `deploys:${repo}`]);
      else usage();
      break;
    }
    case "deployed": {
      need(n, 1);
      const task = store.show(id);
      if (task === undefined || !hasLabel(task, labels.deploy)) {
        console.error(
          `${id} does not await a deploy: run task sync, or close it with task done`
        );
        return 1;
      }
      const merged = task.metadata.merged;
      const reason = `Merged as ${
        present(merged) ? str(merged) : ""
      }, deployed`;
      store.bd(["close", id, "--force", "-r", reason]);
      break;
    }
    case "list": {
      need(n, 0);
      const repos = repoUrls(store.all());
      store.wake();
      console.log(list(store.all(), store.blocked(), repos));
      break;
    }
    case "sync":
      need(n, 0);
      return (await sync(store)) ? 0 : 1;
    default:
      usage();
  }
  return 0;
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (e) {
    if (!(e instanceof Exit)) throw e;
    process.exitCode = e.code;
  }
}
