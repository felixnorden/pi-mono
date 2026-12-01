import { createDelegatesExtension } from "@ftrdotdev/pi-delegates";
import { defineAgent } from "@ftrdotdev/pi-delegates/agents";

// G1–G5: a bash call that mentions "vault" parks until a person decides.
const vaultScout = defineAgent({
  name: "vault-scout",
  role: "Gated vault scout",
  prompt: { role: "You run the shell command you are asked for and report its output." },
  tools: ["read", "bash"],
  extensions: ["coding-tools"],
  approval: { gates: [{ name: "vault-access", tools: ["bash"], match: "vault" }] },
});

// W1–W6: a workflow-only definition; its child gets codemode and the runs namespace.
const composer = defineAgent({
  name: "composer",
  role: "Workflow composer",
  prompt: { role: "You compose workflows from delegated runs." },
  tools: ["read"],
  extensions: ["coding-tools"],
  approval: { gates: [] },
  codemode: "runs",
});

// S1–S3: declares one skill by name.
const skilled = defineAgent({
  name: "skilled",
  role: "Skill reader",
  prompt: { role: "You follow the skills declared in your instructions." },
  tools: ["read"],
  extensions: ["coding-tools"],
  approval: { gates: [] },
  skills: ["release-notes"],
});

// M1–M7 and M9: selects the whole demo namespace by pattern.
const mcpScout = defineAgent({
  name: "mcp-scout",
  role: "MCP caller",
  prompt: { role: "You call the tools you are given and report their text." },
  tools: ["read", "mcp__demo__*"],
  extensions: ["coding-tools"],
  approval: { gates: [] },
});

// T2: names an extension this package does not install.
const broken = defineAgent({
  name: "broken",
  role: "Broken toolkit",
  prompt: { role: "You are never launched." },
  tools: ["read"],
  extensions: ["missing-extension"],
  approval: { gates: [] },
});

// T3: a pattern that does not name its server.
const greedy = defineAgent({
  name: "greedy",
  role: "Broad pattern",
  prompt: { role: "You are never launched." },
  tools: ["read", "mcp__*"],
  extensions: ["coding-tools"],
  approval: { gates: [] },
});

// T4: a namespace no server offers.
const absentScout = defineAgent({
  name: "absent-scout",
  role: "Unknown namespace",
  prompt: { role: "You are never launched." },
  tools: ["read", "mcp__absent__*"],
  extensions: ["coding-tools"],
  approval: { gates: [] },
});

// M8: selects an HTTP server's namespace.
const docsScout = defineAgent({
  name: "docs-scout",
  role: "HTTP MCP caller",
  prompt: { role: "You call the tools you are given and report their text." },
  tools: ["read", "mcp__docs__*"],
  extensions: ["coding-tools"],
  approval: { gates: [] },
});

// Q1–Q9: asks the user one question and waits for the answer.
const envScout = defineAgent({
  name: "env-scout",
  role: "Environment scout",
  prompt: { role: "Ask which environment to inspect, then inspect it." },
  tools: ["read", "ask"],
  extensions: ["coding-tools", "questions"],
  approval: { gates: [] },
});

export default createDelegatesExtension({
  definitions: [
    vaultScout,
    composer,
    skilled,
    mcpScout,
    docsScout,
    broken,
    greedy,
    absentScout,
    envScout,
  ],
});
