import { describe, expect, test } from "bun:test";
import { addMinutes, loadPlan, parseConfig, type RoleSpec, type RoutineSpec, render, type SwarmConfig } from "./config";

const templates: Record<string, string> = {
  "planner.md": "# {{roleTitle}}\n{{mission}}\n{{channels}}\n{{sources}}",
  "scout.md": "# {{roleTitle}} {{index}}/{{count}} ({{handle}})\n{{mission}}\n{{sources}}",
};

const read = (file: string) => templates[file] ?? "";

const routine = (over: Partial<RoutineSpec> = {}): RoutineSpec => ({
  name: "Sweep",
  prompt: "Sweep the slice.",
  channel: "plan",
  rule: { freq: "daily", times: ["09:20"] },
  access: "read",
  report: "when_new",
  staggerMinutes: 0,
  ...over,
});

const role = (over: Partial<RoleSpec> = {}): RoleSpec => ({
  key: "planner",
  title: "Planner",
  template: "planner.md",
  count: 1,
  channels: ["plan"],
  autoReply: true,
  ...over,
});

const config = (over: Partial<SwarmConfig> = {}): SwarmConfig => ({
  version: 1,
  swarm: { slug: "swarm", name: "Research swarm", mission: "Read it and check it.", timezone: "Asia/Kolkata" },
  budget: { perAgentUsd: 3, totalUsd: 50 },
  channels: [{ key: "plan", name: "swarm-plan" }],
  roles: [role()],
  ...over,
});

describe("a swarm config", () => {
  test("makes one handle per agent, and spreads a role's routine times out", () => {
    const plan = parseConfig(
      config({
        roles: [
          role({ routines: [routine({ staggerMinutes: 5 })] }),
          role({
            key: "scout",
            title: "Scout",
            template: "scout.md",
            count: 3,
            sources: ["folder a"],
            routines: [routine({ staggerMinutes: 10 })],
          }),
        ],
      }),
      read,
    );
    expect(plan.agents.map((agent) => agent.handle)).toEqual([
      "swarm-planner",
      "swarm-scout-01",
      "swarm-scout-02",
      "swarm-scout-03",
    ]);
    expect(plan.agents[1]?.routines[0]?.rule.times).toEqual(["09:20"]);
    expect(plan.agents[2]?.routines[0]?.rule.times).toEqual(["09:30"]);
    expect(plan.agents[3]?.routines[0]?.rule.times).toEqual(["09:40"]);
    expect(plan.agents[1]?.instructions).toContain("Scout 1/3 (swarm-scout-01)");
    expect(plan.agents[1]?.instructions).toContain("- folder a");
    expect(plan.monthlyCapUsd).toBe(12);
  });

  test("a worker asks before costly work and may call nobody", () => {
    const plan = parseConfig(
      config({
        roles: [role(), role({ key: "scout", title: "Scout", template: "scout.md", count: 2, autoReply: false })],
      }),
      read,
    );
    const scout = plan.agents[1];
    expect(scout?.autonomyBrakes.costly).toBe("ask");
    expect(scout?.autonomyBrakes.callAgents).toBe("none");
    expect(scout?.autonomyBrakes.project).toBe("swarm");
    expect(scout?.autoReply).toBe(false);
    expect(scout?.approvalsLevel).toBe("risky");
  });

  test("refuses what the engine would refuse", () => {
    expect(() => parseConfig(config({ roles: [role({ channels: ["nowhere"] })] }), read)).toThrow(/not a channel key/);
    expect(() => parseConfig(config({ budget: { perAgentUsd: 0 } }), read)).toThrow(/has no budget/);
    expect(() =>
      parseConfig(config({ swarm: { ...config().swarm, maxAgents: 10 }, roles: [role({ count: 40 })] }), read),
    ).toThrow(/maxAgents/);
    expect(() => parseConfig(config({ roles: [role({ count: 40 })] }), read)).toThrow(/more than budget.totalUsd/);
    expect(() =>
      parseConfig(
        config({
          channels: [
            { key: "plan", name: "swarm-plan" },
            { key: "checks", name: "swarm-checks" },
          ],
          roles: [role({ routines: [routine({ channel: "checks" })] })],
        }),
        read,
      ),
    ).toThrow(/a channel this role is not in/);
  });

  test("refuses a placeholder the plan has no value for", () => {
    expect(() => render("hi {{nobody}}", { roleTitle: "x" }, "roles/x.md")).toThrow(/nobody/);
    expect(render("hi {{roleTitle}}", { roleTitle: "Planner" }, "roles/x.md")).toBe("hi Planner");
  });

  test("staggering wraps at midnight", () => {
    expect(addMinutes("09:20", 30)).toBe("09:50");
    expect(addMinutes("23:50", 20)).toBe("00:10");
    expect(addMinutes("00:05", 0)).toBe("00:05");
  });

  test("the example config beside this test is a valid one", () => {
    const plan = loadPlan(new URL("./swarm.config.example.json", import.meta.url).pathname);
    expect(plan.agents.length).toBe(50);
    const counts = Object.fromEntries(
      ["planner", "scout", "architect", "builder", "reviewer", "writer"].map((key) => [
        key,
        plan.agents.filter((agent) => agent.roleKey === key).length,
      ]),
    );
    expect(counts).toEqual({ planner: 1, scout: 12, architect: 10, builder: 12, reviewer: 12, writer: 3 });
    expect(plan.monthlyCapUsd).toBe(164);
    expect(plan.config.routinesPaused).toBe(true);
    for (const agent of plan.agents) expect(agent.instructions).not.toContain("{{");
  });
});
