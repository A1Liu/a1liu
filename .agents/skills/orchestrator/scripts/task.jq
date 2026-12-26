def has_label($l): (.labels // []) | index($l) != null;
def repo: [(.labels // [])[] | select(startswith("repo:")) | ltrimstr("repo:")] | first;
def active: .status == "in_progress" or .status == "hooked" or .status == "blocked";

def blockers: $blocked[0] | map({ key: .id, value: (.blocked_by // []) }) | from_entries;
def tasks: [$all[0][] | select(.status != "pinned")];

def category($blockers):
  if .status == "deferred" then "backlog"
  elif has_label($user) then "user"
  elif .status == "blocked" then "blocked"
  elif has_label($deploy) and .status != "closed" then "deploy"
  elif has_label($review) then "review"
  elif has_label($todo) then "todo"
  elif $blockers[.id] // [] | length > 0 then "blocked"
  elif active or .status == "open" then "progress"
  else "other" end;

def next:
  blockers as $blockers
  | tasks as $tasks
  | [$tasks[] | select(active and (has_label($user) | not) and (has_label($deploy) | not)) | repo] as $busy
  | [$tasks[] | select(category($blockers) == "progress" and .status == "open" and repo != null and (repo as $r | $busy | index($r) | not))]
  | sort_by(.priority, .created_at) | group_by(repo) | map(first) | sort_by(.priority, .created_at)[]
  | "\(.id)\t\(repo)";

def link($text; $url): if $url | type == "string" and startswith("https://") then "[\($text)](\($url))" else $text end;
def pr_url: .external_ref // "" | select(startswith("https://"));
def dedupe: reduce .[] as $x ([]; if any(.[]; . == $x) then . else . + [$x] end);
def pr_links:
  [((.notes // "") | scan("(?m)^pr: (\\S+)") | .[0]), (.external_ref // "")]
  | map(select(startswith("https://"))) | dedupe;
def prs: pr_links[] | link(capture("/(?<r>[^/]+)/pull/(?<n>[0-9]+)") // {} | if .n then "\(.r)#\(.n)" else "PR" end; .);
def review_refs: [(.notes // "") | scan("(?m)^ref: (.+)$") | .[0]] | dedupe;
def review_ref_links: review_refs[] | if startswith("https://") then link("ref"; .) else "`\(.)`" end;
def session: .metadata.session_url // empty | link("session"; .);
def ref: "`\(.id)` " + link(.title; pr_url // .metadata.session_url);
def row: "- `\(.id)` \(.title)";

def list:
  blockers as $blockers
  | tasks as $tasks
  | ($all[0] | map({ key: .id, value: . }) | from_entries) as $by_id
  | def line:
      . as $t
      | ([row]
         + [repo // empty | link(.; $repos[.])]
         + [session] + [select(has_label($parked)) | "parked"] + [prs] + [review_ref_links]
         + [.metadata.stuck // empty | "stuck: \(.)"]
         + [select(.status == "deferred") | .defer_until // empty | "until \(.[:10])"]
         + [$blockers[.id] // [] | select(length > 0)
            | "blocked by " + (map($by_id[.] // { id: ., title: "closed" } | ref) | join(", "))]
         + [[$tasks[] | select($blockers[.id] // [] | index($t.id))] | select(length > 0)
            | "blocks " + (map(ref) | join(", "))]
         + [select(.status == "open" and category($blockers) == "progress") | "queued"]
        ) | join(", ");
    [
      ["user", "User tasks"], ["todo", "Todo"], ["blocked", "Blocked"],
      ["progress", "In progress"], ["review", "Ready for review"],
      ["deploy", "Awaiting deploy"], ["backlog", "Backlog"]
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
    else [([$ref] + [(.notes // "") | scan("(?m)^pr: (\\S+)") | .[0]])[] | select(test(pr_pattern))] | unique end;
def pr_rows:
  .[]
  | select(.status != "closed")
  | { id, status, repo: repo, review: has_label($review), deploy: has_label($deploy),
      sync_stuck: (.status == "blocked" and (.metadata.synced_closed // "") != "" and .metadata.stuck == .metadata.synced_closed),
      synced_closed: (.metadata.synced_closed // ""), synced_review: (.metadata.synced_review // ""),
      urls: pr_urls, has_refs: (review_refs | length > 0) }
  | select(.urls | length > 0);
