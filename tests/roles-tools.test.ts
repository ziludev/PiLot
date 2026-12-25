import assert from "node:assert/strict";
import { test } from "node:test";
import { ROLES, toolsFor, type RoleName } from "../src/extensions/roles.ts";

const roles = Object.keys(ROLES) as RoleName[];

test("every role can search the memory its own prompt points at", () => {
  // The work-memory index sits in every child's system prompt with "search it with recall"; a role
  // without the tool is told to do something it cannot do.
  for (const role of roles) {
    const names = toolsFor(role).tools.map((tool) => tool.name);
    assert.ok(names.includes("recall"), `${role} is told to recall but cannot`);
  }
});

test("adding recall does not widen a read-only role", () => {
  const names = toolsFor("reviewer").tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, ["bash", "read", "recall"]);
  assert.equal(names.includes("write"), false);
  assert.equal(names.includes("edit"), false);
});

test("an implementer still gets the full coding set plus recall", () => {
  const names = toolsFor("implementer").tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, ["bash", "edit", "read", "recall", "write"]);
});

test("the reviewer is told to cite a location and to say UNKNOWN out loud", () => {
  const text = ROLES.reviewer.instructions;
  assert.match(text, /文件:行/);
  assert.match(text, /UNKNOWN/);
});

test("the designer is told to write its element list as the denominator first", () => {
  const text = ROLES.designer.instructions;
  assert.match(text, /清单/);
  assert.match(text, /分母/);
});

test("no role is allowed to call an unrun verification a pass", () => {
  assert.match(ROLES.implementer.instructions, /没有真跑过的验证不许写成「通过」/);
  assert.match(ROLES.tester.instructions, /汇总行/);
});

test("a child does not inherit the owner's thinking level", () => {
  // The owner runs at `high` (AGENT_THINKING), which was the single biggest cost of a turn. Every
  // role now states its own level; a role that forgot one would silently fall back to the owner's.
  const levels = roles.map((role) => ROLES[role].thinkingLevel);
  assert.equal(levels.every((level) => typeof level === "string"), true, "every role states a level");
  assert.equal(levels.includes("high"), false, "no child runs at the owner's level");
  // Judgement keeps some reasoning; the mechanical roles do not.
  assert.equal(ROLES.reviewer.thinkingLevel, "medium");
  assert.equal(ROLES.tester.thinkingLevel, "off");
});
