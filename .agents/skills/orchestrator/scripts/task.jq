def has_label($l): (.labels // []) | index($l) != null;
def repos: [(.labels // [])[] | select(startswith("repo:")) | ltrimstr("repo:")] | unique;
def active: .status == "in_progress" or .status == "hooked" or .status == "blocked";

def blockers: $blocked | map({ key: .id, value: (.blocked_by // []) }) | from_entries;
def tasks: [$all[] | select(.status != "deferred" and .status != "pinned")];

def category($blockers):
  if has_label($user) then "user"
  elif .status == "blocked" then "blocked"
  elif has_label($review) then "review"
  elif has_label($todo) then "todo"
  elif $blockers[.id] // [] | length > 0 then "blocked"
  elif active or .status == "open" then "progress"
  else "other" end;

def next:
  blockers as $blockers
  | tasks as $tasks
  | [$tasks[] | select(active and (has_label($user) | not)) | repos[]] as $busy
  | [$tasks[] | select(category($blockers) == "progress" and .status == "open" and (repos | length > 0) and all(repos[]; $repos[.] == true))]
  | sort_by(.priority, .created_at)
  | reduce .[] as $t ({ busy: $busy, next: [] };
      . as $s | if [$t | repos[] | IN($s.busy[])] | any then .
      else .busy += ($t | repos) | .next += [$t] end)
  | .next[]
  | [.id, repos[]] | join("\t");

def link($text; $url): if $url | type == "string" and startswith("https://") then "[\($text)](\($url))" else $text end;
def pr_url: .external_ref // "" | select(startswith("https://"));
def pr: pr_url | link(capture("/(?<r>[^/]+)/pull/(?<n>[0-9]+)") // {} | if .n then "\(.r)#\(.n)" else "PR" end; .);
def session: .metadata.session_url // empty | link("session"; .);
def ref: "`\(.id)` " + link(.title; pr_url // .metadata.session_url);
def row: "- `\(.id)` \(.title)";

def list:
  blockers as $blockers
  | tasks as $tasks
  | ($all | map({ key: .id, value: . }) | from_entries) as $by_id
  | def line:
      . as $t
      | ([row]
         + [repos[] | link(.; $repos[.])]
         + [session] + [pr]
         + [.metadata.stuck // empty | "stuck: \(.)"]
         + [$blockers[.id] // [] | select(length > 0)
            | "blocked by " + (map($by_id[.] // { id: ., title: "closed" } | ref) | join(", "))]
         + [[$tasks[] | select($blockers[.id] // [] | index($t.id))] | select(length > 0)
            | "blocks " + (map(ref) | join(", "))]
         + [select(.status == "open" and category($blockers) == "progress") | "queued"]
        ) | join(", ");
    [
      ["user", "User tasks"], ["todo", "Todo"], ["blocked", "Blocked"],
      ["progress", "In progress"], ["review", "Ready for review"]
    ] as $sections
  | ($tasks | group_by(category($blockers))
     | map({ key: (.[0] | category($blockers)), value: sort_by(.priority, .created_at) }) | from_entries) as $groups
  | ["## Summary\n\n" + ($sections | map("- \(.[1]): \($groups[.[0]] // [] | length)") | join("\n")) + "\n"]
    + ($sections | map("## \(.[1])\n\n" + ($groups[.[0]] // [] | map(line) | if length > 0 then join("\n") else "None." end) + "\n"))
  | join("\n");

def pr_pattern: "^https://github\\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/pull/[0-9]+$";
def pr_urls:
  (.external_ref // "") as $ref
  | if $ref != "" and ($ref | test(pr_pattern) | not) then []
    else [([$ref] + [(.notes // "") | scan("pr: (\\S+)") | .[0]])[] | select(test(pr_pattern))] | unique end;
def pr_rows:
  .[]
  | select(.status != "closed")
  | { id, status, review: has_label($review),
      sync_stuck: (.status == "blocked" and (.metadata.synced_closed // "") != "" and .metadata.stuck == .metadata.synced_closed),
      synced_closed: (.metadata.synced_closed // ""), synced_review: (.metadata.synced_review // ""),
      urls: pr_urls }
  | select(.urls | length > 0);
