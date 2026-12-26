#!/usr/bin/env bun

export const labels = {
  user: "needs-user",
  todo: "todo",
  review: "review",
  deploy: "deploy",
  parked: "parked",
} as const;

export type Task = {
  id: string;
  title?: string | null;
  status: string;
  priority?: number | null;
  created_at?: string | null;
  labels?: string[] | null;
  notes?: string | null;
  external_ref?: string | null;
  defer_until?: string | null;
  metadata?: Record<string, unknown> | null;
};

export type Blocked = { id: string; blocked_by?: string[] | null };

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

export function hasLabel(task: Task, label: string): boolean {
  return (task.labels ?? []).includes(label);
}

export function repoOf(task: Task): string | null {
  const label = (task.labels ?? []).find((l) => l.startsWith("repo:"));
  return label === undefined ? null : label.slice("repo:".length);
}

function isActive(task: Task): boolean {
  return (
    task.status === "in_progress" ||
    task.status === "hooked" ||
    task.status === "blocked"
  );
}

function truthy<T>(value: T | null | undefined | false): value is T {
  return value !== null && value !== undefined && value !== false;
}

function str(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "null";
  return JSON.stringify(value);
}

export function blockersOf(blocked: Blocked[]): Map<string, string[]> {
  return new Map(blocked.map((b) => [b.id, b.blocked_by ?? []]));
}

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

function typeRank(value: unknown): number {
  if (value === null || value === undefined) return 0;
  if (value === false) return 1;
  if (value === true) return 2;
  if (typeof value === "number") return 3;
  if (typeof value === "string") return 4;
  return Array.isArray(value) ? 5 : 6;
}

function compare(a: unknown, b: unknown): number {
  const rank = typeRank(a) - typeRank(b);
  if (rank !== 0) return rank;
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "string" && typeof b === "string")
    return a < b ? -1 : a > b ? 1 : 0;
  return 0;
}

function byOrder(a: Task, b: Task): number {
  return compare(a.priority, b.priority) || compare(a.created_at, b.created_at);
}

function visible(all: Task[]): Task[] {
  return all.filter((t) => t.status !== "pinned");
}

export function next(all: Task[], blocked: Blocked[]): string[] {
  const blockers = blockersOf(blocked);
  const tasks = visible(all);
  const busy = tasks
    .filter(
      (t) =>
        isActive(t) &&
        !(
          hasLabel(t, labels.user) ||
          hasLabel(t, labels.deploy) ||
          hasLabel(t, labels.review)
        )
    )
    .map(repoOf);
  const ready = tasks
    .filter((t) => {
      const repo = repoOf(t);
      return (
        category(t, blockers) === "progress" &&
        t.status === "open" &&
        repo !== null &&
        !busy.includes(repo)
      );
    })
    .sort(byOrder);
  const first = new Map<string, Task>();
  for (const task of ready) {
    const repo = repoOf(task)!;
    if (!first.has(repo)) first.set(repo, task);
  }
  return [...first.keys()]
    .sort(compare)
    .map((repo) => first.get(repo)!)
    .sort(byOrder)
    .map((t) => `${t.id}\t${repoOf(t)}`);
}

function link(text: string, url: unknown): string {
  return typeof url === "string" && url.startsWith("https://")
    ? `[${text}](${url})`
    : text;
}

function dedupe(values: string[]): string[] {
  return [...new Set(values)];
}

function scan(text: string | null | undefined, pattern: RegExp): string[] {
  return [...(text ?? "").matchAll(pattern)].map((m) => m[1]);
}

const prNote = /(?<=^|\n)pr: (\S+)/g;
const refNote = /(?<=^|\n)ref: ([^\n]+)/g;

function prLinks(task: Task): string[] {
  return dedupe(
    [...scan(task.notes, prNote), task.external_ref ?? ""].filter((u) =>
      u.startsWith("https://")
    )
  );
}

function prText(url: string): string {
  const m = /\/([^/]+)\/pull\/([0-9]+)/.exec(url);
  return m ? `${m[1]}#${m[2]}` : "PR";
}

function reviewRefs(task: Task): string[] {
  return dedupe(scan(task.notes, refNote));
}

function ref(task: Task): string {
  const pr = task.external_ref ?? "";
  const url = pr.startsWith("https://") ? pr : task.metadata?.session_url;
  const title = task.title ?? null;
  const linked = link(title ?? "null", url);
  return (
    `\`${task.id}\` ` + (title === null && linked === "null" ? "" : linked)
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
  const line = (t: Task): string => {
    const parts = [`- \`${t.id}\` ${str(t.title)}`];
    const repo = repoOf(t);
    if (repo !== null) parts.push(link(repo, repos[repo]));
    const session = t.metadata?.session_url;
    if (truthy(session)) parts.push(link("session", session));
    if (hasLabel(t, labels.parked)) parts.push("parked");
    parts.push(...prLinks(t).map((u) => link(prText(u), u)));
    parts.push(
      ...reviewRefs(t).map((r) =>
        r.startsWith("https://") ? link("ref", r) : `\`${r}\``
      )
    );
    const stuck = t.metadata?.stuck;
    if (truthy(stuck)) parts.push(`stuck: ${str(stuck)}`);
    if (t.status === "deferred" && truthy(t.defer_until))
      parts.push(`until ${t.defer_until.slice(0, 10)}`);
    const by = blockers.get(t.id) ?? [];
    if (by.length > 0) {
      parts.push(
        "blocked by " +
          by
            .map((id) =>
              ref(byId.get(id) ?? { id, title: "closed", status: "closed" })
            )
            .join(", ")
      );
    }
    const blocks = tasks.filter((o) =>
      (blockers.get(o.id) ?? []).includes(t.id)
    );
    if (blocks.length > 0) parts.push("blocks " + blocks.map(ref).join(", "));
    if (t.status === "open" && category(t, blockers) === "progress")
      parts.push("queued");
    return parts.join(", ");
  };
  const groups = new Map<Category, Task[]>();
  for (const task of tasks) {
    const c = category(task, blockers);
    groups.set(c, [...(groups.get(c) ?? []), task]);
  }
  for (const group of groups.values()) group.sort(byOrder);
  const summary = sections
    .map(([c, name]) => `- ${name}: ${(groups.get(c) ?? []).length}`)
    .join("\n");
  const body = sections.map(([c, name]) => {
    const lines = (groups.get(c) ?? []).map(line);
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

export function tokenVar(url: string): string {
  return url.toLowerCase().startsWith("https://github.com/nycdsa/")
    ? "NYCDSA_ACCESS_TOKEN"
    : "PERSONAL_ACCESS_TOKEN";
}

const prPattern =
  /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[0-9]+$/;

export function prUrls(task: Task): string[] {
  const external = task.external_ref ?? "";
  if (external !== "" && !prPattern.test(external)) return [];
  return dedupe(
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
  if (task.status === "closed") return null;
  const urls = prUrls(task);
  if (urls.length === 0) return null;
  const meta = task.metadata ?? {};
  const syncedClosed =
    typeof meta.synced_closed === "string" ? meta.synced_closed : "";
  return {
    id: task.id,
    status: task.status,
    repo: repoOf(task),
    review: hasLabel(task, labels.review),
    deploy: hasLabel(task, labels.deploy),
    syncStuck:
      task.status === "blocked" &&
      syncedClosed !== "" &&
      meta.stuck === syncedClosed,
    syncedClosed,
    syncedReview:
      typeof meta.synced_review === "string" ? meta.synced_review : "",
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
  const merged: string[] = [];
  const closed: string[] = [];
  let ready: string | null = null;
  let open = false;
  for (const pr of prs) {
    if (pr.state === "closed" && pr.mergedAt !== "")
      merged.push(`#${pr.number}`);
    else if (pr.state === "closed") closed.push(`#${pr.number}`);
    else if (pr.draft === false) ready = pr.url;
    else open = true;
  }
  if (ready === null && !open) {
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
  let pr: {
    state?: unknown;
    merged_at?: unknown;
    draft?: unknown;
    number?: unknown;
  };
  try {
    pr = JSON.parse(response.body);
  } catch {
    return "GitHub sent no PR state";
  }
  if (pr === null || typeof pr !== "object" || !truthy(pr.state))
    return "GitHub sent no PR state";
  return {
    url,
    state: str(pr.state),
    mergedAt: truthy(pr.merged_at) ? str(pr.merged_at) : "",
    draft: typeof pr.draft === "boolean" ? pr.draft : null,
    number: typeof pr.number === "number" ? pr.number : str(pr.number),
  };
}

export function apiUrl(url: string): string | null {
  const m =
    /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([0-9]+)$/.exec(
      url
    );
  return m
    ? `https://api.github.com/repos/${m[1]}/${m[2]}/pulls/${m[3]}`
    : null;
}

export function tsv(values: string[]): string {
  return values
    .map((v) =>
      v
        .replace(/\\/g, "\\\\")
        .replace(/\t/g, "\\t")
        .replace(/\n/g, "\\n")
        .replace(/\r/g, "\\r")
    )
    .join("\t");
}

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

function run(
  cmd: string[],
  quietErrors = false
): { code: number; out: string } {
  const p = Bun.spawnSync({
    cmd,
    stdin: "inherit",
    stdout: "pipe",
    stderr: quietErrors ? "ignore" : "inherit",
  });
  return { code: p.exitCode ?? 1, out: p.stdout.toString() };
}

function check(result: { code: number; out: string }): string {
  if (result.code !== 0) throw new Exit(result.code);
  return result.out;
}

function chomp(text: string): string {
  return text.replace(/\n+$/, "");
}

function metadata(fields: Record<string, string>): string {
  return JSON.stringify(fields);
}

export class Store {
  constructor(readonly scope: string) {}

  bd(args: string[]): string {
    return check(this.try(args));
  }

  try(args: string[]): { code: number; out: string } {
    return run([`${scripts}/tasks`, this.scope, ...args]);
  }

  json<T>(args: string[]): T {
    return JSON.parse(this.bd([...args, "--json"])) as T;
  }

  wake(): void {
    this.bd(["ready", "--json", "--limit", "0"]);
  }

  all(): Task[] {
    return this.json<Task[]>(["list", "--limit", "0"]);
  }

  blocked(): Blocked[] {
    return this.json<Blocked[]>(["blocked"]);
  }
}

function repoLabel(repo: string): string {
  return chomp(check(run([`${scripts}/repo`, "label", repo])));
}

function repoDir(repo: string): string | null {
  const result = run([`${scripts}/repo`, "dir", repo], true);
  return result.code === 0 ? chomp(result.out) : null;
}

function isDir(path: string): boolean {
  return run(["test", "-d", path]).code === 0;
}

function repoUrls(all: Task[]): Record<string, string> {
  const repos = [
    ...new Set(
      all.flatMap((t) => (t.labels ?? []).filter((l) => l.startsWith("repo:")))
    ),
  ]
    .map((l) => l.slice("repo:".length))
    .sort();
  const urls: Record<string, string> = {};
  for (const repo of repos) {
    const dir = repoDir(repo);
    if (dir === null) continue;
    const url = httpsUrl(
      chomp(run(["git", "-C", dir, "remote", "get-url", "origin"], true).out)
    );
    if (url !== "") urls[repo] = url;
  }
  return urls;
}

const tokens = new Map<string, string>();

function token(name: string): string {
  if (!tokens.has(name)) {
    const read = run(
      [
        "sh",
        "-c",
        `zsh -ic 'printf %s "\${(P)1}" >&3' zsh "$1" 3>&1 >/dev/null 2>&1 </dev/null`,
        "sh",
        name,
      ],
      true
    );
    tokens.set(name, read.code === 0 ? read.out : "");
  }
  return tokens.get(name)!;
}

async function fetchPr(
  url: string,
  tokenName: string
): Promise<PrState | string> {
  const api = apiUrl(url);
  if (api === null) return "not a GitHub PR URL";
  try {
    const res = await fetch(api, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token(tokenName)}`,
      },
      signal: AbortSignal.timeout(20_000),
    });
    const body = await res.text();
    const response = {
      status: res.status,
      remaining: res.headers.get("x-ratelimit-remaining"),
      retryAfter: res.headers.get("retry-after"),
      body,
    };
    return readPr(url, response, tokenName);
  } catch (e) {
    return `request failed: ${e instanceof Error ? e.message : String(e)}`;
  }
}

function apply(store: Store, row: SyncRow, action: SyncAction): void {
  const id = row.id;
  switch (action.kind) {
    case "none":
      return;
    case "await-deploy":
      store.bd([
        "update",
        id,
        "--unset-metadata",
        "stuck",
        "--unset-metadata",
        "synced_closed",
      ]);
      store.bd([
        "update",
        id,
        "-s",
        "in_progress",
        "--add-label",
        labels.deploy,
        "--remove-label",
        labels.review,
        "--metadata",
        metadata({ merged: action.merged }),
        "--append-notes",
        `merged: ${action.merged}`,
      ]);
      console.log(`${id}: merged as ${action.merged}, awaits deploy`);
      return;
    case "close":
      store.bd(["close", id, "--force", "-r", `Merged as ${action.merged}`]);
      console.log(`${id}: done, merged as ${action.merged}`);
      return;
    case "stuck":
      store.bd([
        "update",
        id,
        "-s",
        "blocked",
        "--metadata",
        metadata({ stuck: action.reason, synced_closed: action.reason }),
        "--append-notes",
        `stuck: ${action.reason}`,
      ]);
      console.log(`${id}: stuck, ${action.reason}`);
      return;
    case "open":
      if (action.unstick) {
        store.bd([
          "update",
          id,
          "-s",
          "in_progress",
          "--unset-metadata",
          "stuck",
          "--unset-metadata",
          "synced_closed",
        ]);
        console.log(`${id}: in progress, a PR is open`);
      }
      if (action.ready !== null) {
        store.bd([
          "update",
          id,
          "--add-label",
          labels.review,
          "--metadata",
          metadata({ synced_review: action.ready }),
        ]);
        console.log(`${id}: ready for review, ${action.ready}`);
      }
  }
}

async function sync(store: Store): Promise<boolean> {
  store.wake();
  const kv = store.json<Record<string, unknown>>(["kv", "list"]);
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
  for (const task of store.json<Task[]>(["show", ...ids])) {
    const row = syncRow(task);
    if (row === null) continue;
    const prs: PrState[] = [];
    let failed = false;
    for (const url of row.urls) {
      const name = tokenVar(url);
      if (token(name) === "") {
        console.error(
          `${row.id}: cannot read ${url}: ${name} is empty, or zsh -ic could not read it`
        );
        failed = true;
        break;
      }
      const pr = await fetchPr(url, name);
      if (typeof pr === "string") {
        console.error(`${row.id}: cannot read ${url}: ${pr}`);
        failed = true;
        break;
      }
      prs.push(pr);
    }
    if (failed) {
      ok = false;
      continue;
    }
    apply(store, row, decideSync(row, prs, deploys.has(row.repo ?? "null")));
  }
  return ok;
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
      const repo = repoLabel(args[0]);
      console.log(
        chomp(
          store.bd(["q", "-l", `${labels.todo},repo:${repo}`, "--", args[1]])
        )
      );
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
      store.bd(["update", id, "--remove-label", labels.todo]);
      break;
    case "hold":
      need(n, 1);
      store.bd(["update", id, "--add-label", labels.todo]);
      break;
    case "after":
      need(n, 2);
      store.bd(["dep", "add", id, args[1]]);
      break;
    case "backlog":
      need(n, 1, 2);
      if (n !== 2) store.bd(["update", id, "--defer", ""]);
      store.bd(["defer", id, ...(args[1] ? ["--until", args[1]] : [])]);
      break;
    case "unbacklog":
      need(n, 1);
      store.bd(["undefer", id]);
      break;
    case "next": {
      need(n, 0);
      store.wake();
      for (const line of next(store.all(), store.blocked())) {
        const dir = repoDir(line.split("\t")[1]);
        if (dir !== null && isDir(dir)) console.log(line);
      }
      break;
    }
    case "start":
      need(n, 3);
      store.bd(["update", id, "--unset-metadata", "stuck"]);
      store.bd([
        "update",
        id,
        "-s",
        "in_progress",
        "--remove-label",
        labels.todo,
        "--remove-label",
        labels.parked,
        "--metadata",
        metadata({ session_id: args[1], session_url: args[2] }),
        "--append-notes",
        `session: ${args[1]} ${args[2]}`,
      ]);
      break;
    case "session": {
      need(n, 1);
      const meta = store.json<Task[]>(["show", id])[0]?.metadata ?? {};
      const field = (v: unknown) => (truthy(v) ? str(v) : "");
      console.log(tsv([field(meta.session_id), field(meta.session_url)]));
      break;
    }
    case "park": {
      need(n, 1);
      const shown = store.try(["show", id, "--json"]);
      let session: unknown = null;
      try {
        session = (JSON.parse(shown.out) as Task[])[0]?.metadata?.session_id;
      } catch {}
      if (!truthy(session) || str(session) === "" || shown.code !== 0) {
        console.error(`${id} has no session to park: run task start first`);
        return 1;
      }
      store.bd(["update", id, "--add-label", labels.parked]);
      break;
    }
    case "unpark":
      need(n, 1);
      store.bd(["update", id, "--remove-label", labels.parked]);
      break;
    case "stuck":
      need(n, 2);
      store.bd([
        "update",
        id,
        "-s",
        "blocked",
        "--metadata",
        metadata({ stuck: args[1] }),
        "--append-notes",
        `stuck: ${args[1]}`,
      ]);
      break;
    case "review": {
      need(n, 2);
      const target = args[1];
      const github =
        /^(https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[0-9]+)([/?#][\s\S]*)?$/.exec(
          target
        );
      const other =
        /^https:\/\/[^ \t\n\v\f\r]+\/(pull|merge_requests)\/[0-9]+([/?#][^ \t\n\v\f\r]*)?$/.test(
          target
        );
      const pr = github ? github[1] : other ? target : "";
      const moved = [
        "-s",
        "in_progress",
        "--add-label",
        labels.review,
        "--remove-label",
        labels.deploy,
        "--unset-metadata",
        "stuck",
      ];
      if (pr !== "") {
        store.bd([
          "update",
          id,
          ...moved,
          "--external-ref",
          pr,
          "--append-notes",
          `pr: ${pr}`,
        ]);
        store.bd(["update", id, "--metadata", metadata({ synced_review: pr })]);
      } else {
        if (
          !/[^ \t\n\v\f\r]/.test(target) ||
          /[\p{Cc}\p{Zl}\p{Zp}]/u.test(target)
        ) {
          usage();
        }
        store.bd(["update", id, ...moved, "--append-notes", `ref: ${target}`]);
      }
      break;
    }
    case "rework":
      need(n, 1);
      store.bd([
        "update",
        id,
        "--remove-label",
        labels.review,
        "--remove-label",
        labels.deploy,
        "--remove-label",
        labels.parked,
      ]);
      break;
    case "done":
      need(n, 1, 2);
      store.bd(["close", id, "--force", ...(args[1] ? ["-r", args[1]] : [])]);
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
      const task = store.json<Task[]>(["show", id])[0];
      if (task === undefined || !hasLabel(task, labels.deploy)) {
        console.error(
          `${id} does not await a deploy: run task sync, or close it with task done`
        );
        return 1;
      }
      const merged = task.metadata?.merged;
      store.bd([
        "close",
        id,
        "--force",
        "-r",
        `Merged as ${truthy(merged) ? str(merged) : ""}, deployed`,
      ]);
      break;
    }
    case "list": {
      need(n, 0);
      const repos = repoUrls(store.json<Task[]>(["list", "--limit", "0"]));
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
