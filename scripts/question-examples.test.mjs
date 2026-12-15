import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { checkQuestionExamples } from "./question-examples.mjs";

const choice = { id: "owners", question: "谁负责？", input_type: "multi_select", options: [{ label: "甲" }, { label: "乙" }] };
const block = (questions) => ["```json AskUserQuestion", JSON.stringify({ questions }), "```"].join("\n");
const verify = (questions) => checkQuestionExamples(block(questions), "example.md");

test("Plane examples can select multiple owners and separately confirm the preview", () => {
  const file = new URL("../skills/plane-work-items.md", import.meta.url);
  const examples = checkQuestionExamples(fs.readFileSync(file, "utf8"), file);
  assert.deepEqual(examples.map(p => p.questions[0].input_type), ["multi_select", "single_select"]);
  assert.ok(examples[1].questions[0].options.some(o => o.label === "取消"));
});

test("question and option limits include the boundary", () => {
  const options = Array.from({ length: 10 }, (_, i) => ({ label: String(i) }));
  const questions = Array.from({ length: 4 }, (_, i) => ({ ...choice, id: String(i), options }));
  assert.equal(verify(questions).length, 1);
  assert.throws(() => verify([...questions, choice, choice]), /1–4/);
  assert.throws(() => verify([{ ...choice, options: [...options, ...options, ...options] }]), /10 options/);
});

test("invalid and ambiguous question examples are blocked before catalog generation", () => {
  assert.throws(() => checkQuestionExamples("设置 `multiSelect: true`", "guide"), /multi_select/);
  assert.throws(() => checkQuestionExamples('`options`：`["甲", "乙"]`', "guide"), /label/);
  assert.throws(() => verify([choice, choice]), /duplicate/);
  assert.throws(() => verify([{ ...choice, options: [{ label: " " }] }]), /label/);
  assert.throws(() => verify([{ ...choice, options: [{ label: "only" }] }]), /two choices/);
  assert.throws(() => verify([{ ...choice, input_type: "multiple" }]), /input_type/);
  assert.throws(() => verify([{ ...choice, input_type: null }]), /input_type/);
  assert.throws(() => verify([{ ...choice, required: "true" }]), /required/);
  assert.throws(() => verify([{ ...choice, options: [{ label: "甲", value: "A" }, { label: "乙" }] }]), /unknown field value/);
  assert.throws(() => verify([{ ...choice, options: [{ label: "甲", recommended: "Y" }, { label: "乙" }] }]), /recommended/);
  assert.throws(() => checkQuestionExamples("```json AskUserQuestion\n{}", "guide"), /unclosed/);
});
