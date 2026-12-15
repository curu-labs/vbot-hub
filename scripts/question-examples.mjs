// Offline checks for examples shipped in the catalog. The authoritative
// AskUserQuestion schema and normalizer live in vbot-controld/control/agent.
const types = new Set(["single_select", "multi_select", "text", "date", "datetime"]);
const nonempty = (value) => typeof value === "string" && value.trim().length > 0;
const questionKeys = ["id", "question", "input_type", "options", "placeholder", "required"];
const optionKeys = ["label", "description", "recommended"];

export function checkQuestionExamples(text, file) {
  const fail = (reason) => { throw new Error(`${file}: invalid AskUserQuestion example: ${reason}`); };
  const checkKeys = (item, allowed) => {
    for (const key of Object.keys(item)) {
      if (!allowed.includes(key)) fail(`unknown field ${key}`);
    }
  };
  if (/\bmultiSelect\b/.test(text)) fail("use input_type=multi_select");
  if (/\boptions["'`]?\s*[:：]\s*`?\[\s*["']/.test(text)) fail("use objects with a label");

  const blocks = text.replace(/\r\n/g, "\n").split(/^```json AskUserQuestion[ \t]*$/m);
  const examples = [];
  for (const block of blocks.slice(1)) {
    const end = block.search(/^```[ \t]*$/m);
    if (end < 0) fail("unclosed code block");
    let payload;
    try {
      payload = JSON.parse(block.slice(0, end));
    } catch (error) {
      fail(error.message);
    }
    const questions = payload?.questions;
    if (!Array.isArray(questions) || questions.length < 1 || questions.length > 4) fail("expected 1–4 questions");
    checkKeys(payload, ["questions"]);
    const ids = new Set();
    for (const q of questions) {
      if (!nonempty(q?.id) || ids.has(q.id.trim()) || !nonempty(q.question)) fail("missing or duplicate id, or empty question");
      checkKeys(q, questionKeys);
      if (q.required !== undefined && typeof q.required !== "boolean") fail("required must be boolean");
      if (q.placeholder !== undefined && typeof q.placeholder !== "string") fail("placeholder must be text");
      ids.add(q.id.trim());
      const options = q.options === undefined ? [] : q.options;
      if (!Array.isArray(options) || options.length > 10 || options.some(o => !nonempty(o?.label))) {
        fail("expected up to 10 options with a label");
      }
      for (const option of options) {
        checkKeys(option, optionKeys);
        if (option.recommended !== undefined && typeof option.recommended !== "boolean") fail("recommended must be boolean");
        if (option.description !== undefined && typeof option.description !== "string") fail("description must be text");
      }
      const type = q.input_type === undefined ? (options.length ? "single_select" : "text") : q.input_type;
      if (!types.has(type)) fail("unsupported input_type");
      if (type.endsWith("_select") && options.length < 2) fail("expected at least two choices");
      if (!type.endsWith("_select") && options.length) fail("non-select questions ignore options");
    }
    examples.push(payload);
  }
  return examples;
}
