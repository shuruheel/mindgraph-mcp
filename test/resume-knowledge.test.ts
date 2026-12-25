import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { handleMemoryTool } from "../src/memory-tool.js";
import { KNOWLEDGE_UNCHECKED, KNOWLEDGE_UNREADABLE } from "../src/render.js";

// The fields `resume_work` sends per item (mindgraph-rs handlers/agent_plan.rs, whose test
// the_work_brief_leaves_replaced_lessons_out checks the same list on the server side).
const LESSON = {
  uid: "lesson-1",
  label: "Check the date first",
  summary: "The first draft had the wrong year.",
  node_type: "Lesson",
  confidence: 0.9,
};
const RISK = {
  uid: "risk-1",
  label: "Two rooms share a name",
  summary: "Guests may go to the wrong one.",
  node_type: "RiskAssessment",
  confidence: 0.7,
};
const HEADING = "Relevant lessons and risks";

async function resume(fields: Record<string, unknown>, mode = "resume") {
  const plan = vi.fn(async () => ({
    action: "resume_work",
    task: { uid: "task-1", node_type: "Task", label: "Ship it", summary: "" },
    ...fields,
  }));
  const client = { plan } as unknown as Parameters<typeof handleMemoryTool>[0];
  const result = await handleMemoryTool(client, { action: "context", mode, agent_id: "agent-1" });
  const structured = result.structuredContent as {
    items: Array<{ uid: string; type: string }>;
    warnings: Array<{ code: string }>;
  };
  return {
    text: result.content[0].text,
    types: new Map(structured.items.map((item) => [item.uid, item.type])),
    warnings: structured.warnings.map((warning) => warning.code),
  };
}

describe("the lessons of a resumed task", () => {
  it.each([
    ["the server's list", [LESSON, RISK]],
    ["named groups", { lessons: [LESSON], risks: [RISK] }],
  ])("are shown from %s", async (_name, knowledge) => {
    const { text, types, warnings } = await resume({ knowledge });
    expect(text).toContain("[lesson-1]");
    expect(text).toContain("[risk-1]");
    expect(types.get("lesson-1")).toBe("lesson");
    expect(types.get("risk-1")).toBe("risk");
    expect(text).not.toContain(KNOWLEDGE_UNREADABLE);
    expect(warnings).not.toContain("knowledge_unreadable");
    expect((await resume({ knowledge }, "brief")).text).toContain("[lesson-1]");
  });

  it.each([
    ["a text", "none"],
    ["other groups", { insights: [LESSON] }],
    ["an unknown group beside a known one", { lessons: [], insights: [LESSON] }],
    ["a group that is no list", { lessons: { first: LESSON } }],
    ["a list of texts", ["Check the date first"]],
  ])("are reported as unreadable when the server sends %s", async (_name, knowledge) => {
    const { text, warnings } = await resume({ knowledge });
    expect(text).toContain(KNOWLEDGE_UNREADABLE);
    expect(warnings).toContain("knowledge_unreadable");
    const brief = await resume({ knowledge }, "brief");
    expect(brief.text).toContain(KNOWLEDGE_UNREADABLE);
    expect(brief.warnings).toContain("knowledge_unreadable");
  });

  it("keep what can be read beside what cannot", async () => {
    const { text } = await resume({ knowledge: [LESSON, "?"] });
    expect(text).toContain("[lesson-1]");
    expect(text).toContain(KNOWLEDGE_UNREADABLE);
  });

  it.each([[{}], [{ knowledge: [] }], [{ knowledge: { lessons: [], risks: [] } }]])(
    "say nothing when there are none: %j",
    async (fields) => {
      const { text } = await resume({ ...fields, knowledge_may_be_replaced: true });
      expect(text).not.toContain(HEADING);
    },
  );

  it("say when they could not be checked for replacements", async () => {
    const unchecked = await resume({ knowledge: [LESSON], knowledge_may_be_replaced: true });
    expect(unchecked.text).toContain(KNOWLEDGE_UNCHECKED);
    const checked = await resume({ knowledge: [LESSON], knowledge_may_be_replaced: false });
    expect(checked.text).not.toContain(KNOWLEDGE_UNCHECKED);
  });
});

// A `resume_work` response recorded from a local test server, with made-up data. The Hermes
// plugin tests against the same file. Record it again when the server's format changes.
const RECORDED = JSON.parse(
  readFileSync(new URL("./fixtures/resume-work.json", import.meta.url), "utf8"),
) as Record<string, unknown> & { knowledge: Array<{ uid: string }> };

describe("a recorded server response", () => {
  it.each(["resume", "brief"])("is shown in full with mode %s", async (mode) => {
    const { text, warnings } = await resume(RECORDED, mode);
    for (const label of [
      "Send the invitations",
      "Host the summer dinner",
      "Check the guest list",
      "Print the cards",
      "Check the date first",
      "Two rooms share a name",
    ]) {
      expect(text).toContain(label);
    }
    expect(text).not.toContain(KNOWLEDGE_UNREADABLE);
    expect(text).not.toContain(KNOWLEDGE_UNCHECKED);
    expect(warnings).not.toContain("knowledge_unreadable");
  });

  it("types its lesson and its risk", async () => {
    const { types } = await resume(RECORDED);
    expect(RECORDED.knowledge.map((item) => types.get(item.uid))).toEqual(["lesson", "risk"]);
  });
});
