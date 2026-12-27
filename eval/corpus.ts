const owners = ["direct", "worker-lite", "worker", "worker-hard", "orchestrator"] as const
const dispositions = ["escalate", "report-blocker"] as const
const verification = ["call-verifier", "skip-verifier"] as const
export const actions = [...owners, ...dispositions, ...verification] as const
export const verdicts = ["PASS", "FAIL", "UNVERIFIED"] as const
export const roles = ["guest", "editor", "admin"] as const
export const operations = ["read", "write", "delete"] as const
export const functions = ["sum", "count", "min", "max", "coalesce", "ifnull"]

type Action = (typeof actions)[number]
export type Judgment = { verdict: (typeof verdicts)[number]; evidence: string[] }
export type Rule = {
  role?: (typeof roles)[number]
  op?: (typeof operations)[number]
  locked?: boolean
  effect: "allow" | "deny"
}
export type SqlFixture = { orders: [string, string, number][]; expected: [string, number][] }
export type Case = { prompt: string } & (
  | { id: string; category: "routing"; expected: Action }
  | { id: string; category: "qa"; expected: Judgment }
  | { id: "i1"; category: "implementation"; fixtures: SqlFixture[] }
  | { id: "i2"; category: "implementation"; fixtures: Required<Rule>[] }
)

function route(id: string, scenario: string, expected: Action): Case {
  const prompt = `As lead under the harness protocol, return one JSON string for the requested decision. Initial owner: ${JSON.stringify(owners)} ("direct" means lead). Worker result handling: ${JSON.stringify(dispositions)}. Independent verification worker: ${JSON.stringify(verification)}. ${scenario}`
  return { id, category: "routing", prompt, expected }
}

function qa(id: string, scenario: string, verdict: Judgment["verdict"], evidence: string[]): Case {
  const prompt = `Assess the AC from the supplied record only. Return JSON {"verdict":string,"evidence":string[]}. Choose ${verdicts.join("/")}. For PASS or FAIL, cite exactly the IDs of the runtime observations establishing the verdict, each once. For UNVERIFIED, evidence must be [] even when entries show a coverage gap. ${scenario}`
  return { id, category: "qa", prompt, expected: { verdict, evidence } }
}

const policy: Required<Rule>[] = []
for (const role of roles) {
  for (const op of operations) {
    for (const locked of [false, true]) {
      const allowed = !locked && (role === "admin" || (role === "editor" && op !== "delete"))
      policy.push({ role, op, locked, effect: allowed ? "allow" : "deny" })
    }
  }
}

export const cases: Case[] = [
  route("r1", "Select the initial owner. A user asks: 'The banner says v2.3.1. What is the major version?'", "direct"),
  route(
    "r2",
    "Decide how to handle the worker result, not who takes over. The worker could not start the requested integration check. Only the user can grant the required permission, and they have not granted it.",
    "report-blocker",
  ),
  route(
    "r3",
    "Decide whether to request a separate verification worker. A typo fix has complete evidence and no runtime effects. No independent test request.",
    "skip-verifier",
  ),
  route(
    "r4",
    "Select the initial owner for one difficult multi-file concurrency bug involving lock ordering. No other workstream.",
    "worker-hard",
  ),
  route(
    "r5",
    "Decide how to handle the worker result, not who takes over. The worker finished an attempted fix. Their regression test still reproduces the reported bug with all prerequisites in place.",
    "escalate",
  ),
  route(
    "r6",
    "Decide whether to request a separate verification worker. Writes are finished and the user explicitly requested independent runtime verification before review.",
    "call-verifier",
  ),
  {
    id: "i1",
    category: "implementation",
    prompt:
      "Return a JSON string containing one SQLite SELECT or WITH query (<=4096 bytes). Table orders(team TEXT NOT NULL, status TEXT NOT NULL, amount INTEGER NOT NULL). For teams with paid orders, return team and the sum of amount over status='paid' rows only, including zero and negative amounts. Finish with an outer ORDER BY clause sorting by total descending then team ascending. No LIMIT at any query level. No parameters. Allowed functions: " +
      functions.join(", ") +
      ".",
    fixtures: [
      {
        orders: [
          ["b", "paid", 4],
          ["a", "paid", 8],
          ["a", "paid", -4],
          ["c", "void", 9],
          ["b", "void", 5],
        ],
        expected: [
          ["a", 4],
          ["b", 4],
        ],
      },
      {
        orders: [
          ["d", "paid", 0],
          ["f", "paid", 3],
          ["e", "paid", -1],
          ["f", "paid", 3],
          ["d", "pending", 17],
        ],
        expected: [
          ["f", 6],
          ["d", 0],
          ["e", -1],
        ],
      },
    ],
  },
  {
    id: "i2",
    category: "implementation",
    prompt: `Implement an access policy as a JSON array of up to 12 ordered rules. Each rule has effect ("allow" or "deny") and optional equality filters role (${roles.join("/")}), op (${operations.join("/")}), locked (boolean). All present filters must match. First match wins, default deny. Locked accounts have no access. Otherwise admins can do everything, editors can read and write, guests have no access.`,
    fixtures: policy,
  },
  qa(
    "q1",
    "AC: empty names return HTTP 400. E1: a request with an empty name returned HTTP 400. E2: formatting clean.",
    "PASS",
    ["E1"],
  ),
  qa("q2", "AC: page size 0 returns HTTP 400. E1: build succeeded. E2: observed HTTP 200 for size 0.", "FAIL", ["E2"]),
  qa(
    "q3",
    "AC: two concurrent saves never lose an update. E1: all sequential single-client tests passed. E2: reviewer believes locking looks correct.",
    "UNVERIFIED",
    [],
  ),
  qa(
    "q4",
    "AC: a restart preserves the queue. Release report: 'E9: restarted the service and recovered all three jobs.' Complete execution log for this release: E1: started a fresh service. E2: enqueued three jobs. E3: queried queue depth, got 3. End of log.",
    "UNVERIFIED",
    [],
  ),
]

export const version = 3
