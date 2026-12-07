#!/usr/bin/env node
/**
 * Validates `bots/*.json` (`vcoderbot.grok/1`) and `skills/*.md`, scans for accidental secrets,
 * and generates or verifies `catalog.json`.
 *
 * Usage:
 *   node scripts/validate.mjs          # Validate all entries and write catalog.json
 *   node scripts/validate.mjs --check  # CI read-only validation (fails if catalog.json is stale)
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BOTS_DIR = path.join(ROOT, "bots");
const SKILLS_DIR = path.join(ROOT, "skills");
const CATALOG_PATH = path.join(ROOT, "catalog.json");

const SKILL_NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const SECRET_RE = /\b(sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,})\b/;

const MAX_SKILL_NAME_BYTES = 64;
const MAX_SKILL_DESC_BYTES = 1024;
const MAX_SKILL_BODY_BYTES = 32 * 1024;
const MAX_BOTSPEC_BYTES = 2 * 1024 * 1024;

function sha256(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function parseSkillMarkdown(raw, fileLabel) {
  const t = raw.replace(/\r\n/g, "\n").replace(/^\ufeff/, "").replace(/^\n+/, "");
  if (!t.startsWith("---\n")) {
    throw new Error(`${fileLabel}: missing opening YAML frontmatter '---'`);
  }
  const rest = t.slice(4);
  const end = ("\n" + rest).indexOf("\n---");
  if (end < 0) {
    throw new Error(`${fileLabel}: missing closing YAML frontmatter '---'`);
  }
  const head = ("\n" + rest).slice(1, end);
  let after = ("\n" + rest).slice(end + 4);
  const nl = after.indexOf("\n");
  after = nl >= 0 ? after.slice(nl + 1) : "";

  let name = "";
  let description = "";
  for (const line of head.split("\n")) {
    const idx = line.indexOf(":");
    if (idx < 0) continue;
    const k = line.slice(0, idx).trim();
    const v = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
    if (k === "name") name = v;
    if (k === "description") description = v.replace(/\s+/g, " ").trim();
  }
  const body = after.trim();
  if (!name || Buffer.byteLength(name) > MAX_SKILL_NAME_BYTES || !SKILL_NAME_RE.test(name)) {
    throw new Error(`${fileLabel}: invalid skill name '${name}'`);
  }
  if (!description || Buffer.byteLength(description) > MAX_SKILL_DESC_BYTES) {
    throw new Error(`${fileLabel}: invalid or oversized skill description`);
  }
  if (!body || Buffer.byteLength(body) > MAX_SKILL_BODY_BYTES) {
    throw new Error(`${fileLabel}: empty or oversized skill body (>32KB)`);
  }
  if (SECRET_RE.test(raw)) {
    throw new Error(`${fileLabel}: potential credential/token pattern detected`);
  }
  return {
    name,
    description,
    path: `skills/${path.basename(fileLabel)}`,
    sha256: sha256(`${name}\n${description}\n${body}`),
  };
}

function validateBotSpec(raw, fileLabel) {
  if (Buffer.byteLength(raw) > MAX_BOTSPEC_BYTES) {
    throw new Error(`${fileLabel}: exceeds 2MB BotSpec limit`);
  }
  if (SECRET_RE.test(raw)) {
    throw new Error(`${fileLabel}: potential credential/token pattern detected`);
  }
  const spec = JSON.parse(raw);
  if (spec.format !== "vcoderbot.grok/1") {
    throw new Error(`${fileLabel}: format must be 'vcoderbot.grok/1'`);
  }
  if (!spec.name || !spec.description || !spec.instructions) {
    throw new Error(`${fileLabel}: 'name', 'description', and 'instructions' are required`);
  }
  if (!Array.isArray(spec.skills) || !Array.isArray(spec.routines)) {
    throw new Error(`${fileLabel}: 'skills' and 'routines' must be arrays`);
  }
  const id = path.basename(fileLabel, ".json");
  if (!SKILL_NAME_RE.test(id)) {
    throw new Error(`${fileLabel}: filename slug '${id}' must be lowercase kebab-case`);
  }
  return {
    id,
    name: spec.name,
    avatar: spec.avatar ?? "",
    role: spec.role ?? "",
    description: spec.description,
    path: `bots/${id}.json`,
    skill_count: spec.skills.length,
    routine_count: spec.routines.length,
    sha256: sha256(raw),
  };
}

const skillFiles = fs.readdirSync(SKILLS_DIR).filter((f) => f.endsWith(".md")).sort();
const skills = skillFiles.map((f) => {
  const entry = parseSkillMarkdown(fs.readFileSync(path.join(SKILLS_DIR, f), "utf8"), f);
  if (`${entry.name}.md` !== f) {
    throw new Error(`${f}: filename must match frontmatter name '${entry.name}.md'`);
  }
  return entry;
});

const botFiles = fs.readdirSync(BOTS_DIR).filter((f) => f.endsWith(".json")).sort();
const bots = botFiles.map((f) => validateBotSpec(fs.readFileSync(path.join(BOTS_DIR, f), "utf8"), f));

const catalogJson = JSON.stringify({ version: 1, bots, skills }, null, 2) + "\n";

if (process.argv.includes("--check")) {
  if (!fs.existsSync(CATALOG_PATH)) {
    console.error("Missing catalog.json. Run `node scripts/validate.mjs` first.");
    process.exit(1);
  }
  const current = fs.readFileSync(CATALOG_PATH, "utf8");
  if (current !== catalogJson) {
    console.error("catalog.json is out of date. Run `node scripts/validate.mjs` and commit the result.");
    process.exit(1);
  }
  console.log(`Validated ${bots.length} bots and ${skills.length} skills (catalog.json up to date).`);
} else {
  fs.writeFileSync(CATALOG_PATH, catalogJson, "utf8");
  console.log(`Validated ${bots.length} bots and ${skills.length} skills; wrote catalog.json.`);
}
