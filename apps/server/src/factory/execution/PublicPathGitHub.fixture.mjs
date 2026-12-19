// The server talks to this external CLI after pushing to the local bare origin.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const argv = process.argv.slice(2);
const option = (key) => {
  const index = argv.indexOf(key);
  if (index === -1) throw Error("Missing " + key);
  return argv[index + 1];
};
const remote = process.env.FIXTURE_ORIGIN;
const git = (...args) =>
  NodeChildProcess.execFileSync(
    "git",
    ["-C", remote, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
    { encoding: "utf8" },
  ).trim();
const state = NodePath.join(remote, "pr.json");
const file = NodePath.join(remote, "fixture-hold");
const hold = NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8") : "none";
const requests = NodeFS.existsSync(state) ? JSON.parse(NodeFS.readFileSync(state, "utf8")) : [];
const current = requests.find((pr) => String(pr.number) === argv[2] || pr.url === argv[2]);
const print = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const save = (value) => {
  requests[value.number - 1] = value;
  NodeFS.writeFileSync(state, JSON.stringify(requests));
};
const fixtureCount = (name, fallback) => {
  const path = NodePath.join(remote, name);
  return NodeFS.existsSync(path) ? Number(NodeFS.readFileSync(path, "utf8")) : fallback;
};
const reviewers = Array.from({ length: fixtureCount("fixture-approvers", 1) }, (_, index) =>
  index === 0 ? "reviewer" : "reviewer-" + (index + 1),
);
// Without a configured rule the review settings stay unreadable, as before.
const requiredReviews = fixtureCount("fixture-required-reviews", null);
if (argv[0] === "api" && requiredReviews !== null && option("--hostname") === "fixture.invalid") {
  if (argv[1] === "repos/fixture/checkout/branches/main/protection/required_pull_request_reviews") {
    print({ required_approving_review_count: requiredReviews });
    process.exit(0);
  }
  if (argv[1] === "repos/fixture/checkout/rules/branches/main") {
    print([]);
    process.exit(0);
  }
}
if (argv[0] === "api" && argv[1].startsWith("repos/fixture/checkout/git/ref/heads/")) {
  if (option("--hostname") !== "fixture.invalid") throw Error("Unexpected branch host");
  const ref = "refs/" + decodeURIComponent(argv[1].slice("repos/fixture/checkout/git/ref/".length));
  print({ ref, object: { type: "commit", sha: git("rev-parse", ref) } });
  process.exit(0);
}
if (argv[0] === "api" && argv[1].startsWith("repos/fixture/checkout/compare/")) {
  if (option("--hostname") !== "fixture.invalid") throw Error("Unexpected compare host");
  const [base, head] = argv[1].slice("repos/fixture/checkout/compare/".length).split("...");
  const contains = (older, newer) => {
    try {
      git("merge-base", "--is-ancestor", older, newer);
      return true;
    } catch {
      return false;
    }
  };
  // Like GitHub, an unknown commit or unrelated histories fail instead of returning a status.
  git("merge-base", base, head);
  const status =
    base === head
      ? "identical"
      : contains(base, head)
        ? "ahead"
        : contains(head, base)
          ? "behind"
          : "diverged";
  if (argv.includes("--jq") && option("--jq") === ".status") process.stdout.write(status + "\n");
  else print({ status });
  process.exit(0);
}
if (argv[0] === "api" && argv[1] === "graphql") {
  const pr = requests.find((item) => argv.includes("number=" + item.number));
  if (
    !pr ||
    option("--hostname") !== "fixture.invalid" ||
    !argv.includes("owner=fixture") ||
    !argv.includes("name=checkout")
  )
    throw Error("Unexpected review query");
  if (argv.some((field) => field.startsWith("query=") && field.includes("mergeQueueEntry"))) {
    const { url, state, headRefOid, headRefName, baseRefName, body } = pr;
    const mergeCommit = pr.mergeCommit ? { oid: pr.mergeCommit.oid } : null;
    const pullRequest = { url, state, headRefOid, headRefName, baseRefName, body, mergeCommit };
    print({
      data: {
        repository: {
          pullRequest: { ...pullRequest, mergeQueueEntry: null, autoMergeRequest: null },
        },
      },
    });
    process.exit(0);
  }
  if (argv.some((field) => field.startsWith("query=") && field.includes("mergeCommit"))) {
    const { oid } = pr.mergeCommit;
    const tree = { oid: git("rev-parse", oid + "^{tree}") };
    const parents = {
      nodes: git("show", "-s", "--format=%P", oid)
        .split(" ")
        .map((parent) => ({ oid: parent })),
    };
    print({
      data: { repository: { pullRequest: { ...pr, mergeCommit: { oid, tree, parents } } } },
    });
    process.exit(0);
  }
  if (!argv.includes("--paginate") || !argv.includes("--slurp"))
    throw Error("Missing review pages");
  const { url, headRefOid, baseRefName } = pr;
  const isResolved = hold === "withdrawn" || pr.number !== 1 || pr.reviewedOnce === true;
  save({ ...pr, reviewedOnce: true });
  const page = (id, totalCount, hasNextPage) => ({
    data: {
      repository: {
        pullRequest: {
          url,
          headRefOid,
          baseRefName,
          baseRefOid: git("rev-parse", "refs/heads/" + baseRefName),
          latestReviews: {
            totalCount: reviewers.length,
            nodes: reviewers.map((login) => ({
              author: { login },
              commit: { oid: headRefOid },
              isMinimized: false,
              state: hold === "withdrawn" ? "CHANGES_REQUESTED" : "APPROVED",
            })),
          },
          reviewThreads: {
            totalCount,
            nodes: [{ id, isResolved }],
            pageInfo: { hasNextPage, endCursor: hasNextPage ? "next" : null },
          },
        },
      },
    },
  });
  print(
    hold === "thread-change"
      ? [page("thread-1", 2, true), page("thread-2", 1, false)]
      : [page("thread-1", 1, false)],
  );
  process.exit(0);
}
if (argv[0] !== "pr" || option("--repo") !== "fixture/checkout")
  throw Error("Unexpected fixture repository");
if (hold === argv[1]) throw Error("Temporary GitHub read failure");
switch (argv[1]) {
  case "list":
    if (hold === "empty" && requests.length) {
      NodeFS.writeFileSync(NodePath.join(remote, "empty-read"), "");
      print([]);
      break;
    }
    if (hold === "moved" && git("branch", "--list", option("--head"))) {
      git("update-ref", "refs/heads/" + option("--head"), "refs/heads/main");
    }
    for (const pr of requests) {
      if (hold === "stale-list" && pr.state === "MERGED") {
        pr.state = "OPEN";
        pr.mergeCommit = null;
      }
      if (pr.state === "OPEN" && pr.headRefName === option("--head")) {
        const head = git("rev-parse", "refs/heads/" + pr.headRefName);
        if (head !== pr.headRefOid) {
          save({ ...pr, headRefOid: head });
          if (hold === "lost-correction") throw Error("Lost correction readback");
        }
      }
    }
    print(
      requests.filter(
        (pr) =>
          option("--head") === pr.headRefName &&
          (!argv.includes("--base") || option("--base") === pr.baseRefName),
      ),
    );
    break;
  case "create": {
    const headRefName = option("--head");
    NodeFS.appendFileSync(NodePath.join(remote, "creates"), "1");
    const duplicate = () => {
      process.stderr.write(
        "GraphQL: A pull request already exists for fixture:" +
          headRefName +
          ". (createPullRequest)",
      );
      process.exit(1);
    };
    if (
      requests.some(
        (pr) =>
          pr.state === "OPEN" &&
          pr.headRefName === headRefName &&
          pr.baseRefName === option("--base"),
      )
    )
      duplicate();
    const number = requests.length + 1;
    const url = "https://fixture.invalid/fixture/checkout/pull/" + number;
    save({
      number,
      url,
      state: hold === "create-timeout" ? "CLOSED" : "OPEN",
      isDraft: false,
      isCrossRepository: false,
      baseRefName: option("--base"),
      headRefName,
      headRefOid: git("rev-parse", "refs/heads/" + headRefName),
      body: option("--body"),
      reviewDecision: "APPROVED",
      mergeStateStatus: "CLEAN",
      statusCheckRollup: [{ __typename: "StatusContext", state: "SUCCESS" }],
    });
    if (hold === "duplicate") duplicate();
    if (hold === "create-timeout" || hold === "create-429") {
      process.stderr.write(
        hold === "create-timeout" ? "request timed out" : "HTTP 429: Too Many Requests",
      );
      process.exit(1);
    }
    process.stdout.write(url + "\n");
    break;
  }
  case "view": {
    print({
      ...current,
      ...(hold === "closed" ? { state: "CLOSED" } : {}),
      ...(hold === "protected" ? { mergeStateStatus: "BLOCKED" } : {}),
      ...(hold === "ci"
        ? { statusCheckRollup: [{ __typename: "StatusContext", state: "FAILURE" }] }
        : {}),
      baseRefOid:
        hold === "stale-base"
          ? "f".repeat(40)
          : git("rev-parse", "refs/heads/" + current.baseRefName),
      reviews: reviewers.map((login) => ({
        state: "APPROVED",
        author: { login },
        commit: { oid: current.headRefOid },
      })),
    });
    break;
  }
  case "merge": {
    const head = git("rev-parse", "refs/heads/" + current.headRefName);
    const squash = argv.includes("--squash");
    if (
      current.state !== "OPEN" ||
      squash === argv.includes("--merge") ||
      option("--match-head-commit") !== head
    )
      throw Error("Not an open, pinned merge");
    const base = "refs/heads/" + current.baseRefName;
    if (hold === "advance") git("update-ref", base, "refs/heads/release");
    const before = git("rev-parse", base);
    const tree = git("merge-tree", "--write-tree", before, head);
    const oid = git(
      "commit-tree",
      tree,
      "-p",
      before,
      ...(squash ? [] : ["-p", head]),
      "-m",
      "Merge approved checkout",
    );
    git("update-ref", base, oid, before);
    save({ ...current, state: "MERGED", mergeCommit: { oid } });
    if (process.env.FIXTURE_LOST_MERGE_REPLY === "1") process.exit(1);
    break;
  }
  default:
    throw Error("Unsupported fixture operation");
}
