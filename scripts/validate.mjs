#!/usr/bin/env node
/**
 * Validates `bots/*.json` (`vcoderbot.grok/1`), `skills/*.md`, and `mcp/*.json` (declarative App/MCP catalog),
 * scans for accidental secrets, and generates or verifies `catalog.json`.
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
const MCP_DIR = path.join(ROOT, "mcp");
const MCP_ICONS_DIR = path.join(MCP_DIR, "icons");
const SCHEMA_DIR = path.join(ROOT, "schema");
const REMOVED_PATH = path.join(ROOT, "removed.json");
const CATALOG_PATH = path.join(ROOT, "catalog.json");

const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const SECRET_RE = /\b(sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|PMAK-[A-Za-z0-9-]{20,}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,})\b/;

const VALID_MCP_KINDS = new Set(["http_api", "mcp_http"]);
const VALID_AUTH_TYPES = new Set(["token", "oauth", "none"]);
const VALID_SCOPES = new Set(["user", "platform"]);
const CAPABILITY_RE = /^[a-z0-9]+([_-][a-z0-9]+)*(:[a-z0-9]+([_-][a-z0-9]+)*)?$/;
const RETIRED_TOOLS = new Set([
  "send_message",
  "handoff",
  "wait_for",
  "no_update",
  "swe_propose_pr",
  "repo_list",
  "pr_list",
  "pr_fetch",
  "pr_comment",
  "pr_resolve_thread",
  "EnterWorktree",
  "ExitWorktree",
  "EnterPlanMode",
  "ExitPlanMode",
  "TodoWrite",
  "TaskOutput",
  "TaskStop",
  "Agent",
  "notify_feishu",
  "request_feishu_connect",
  "request_feishu_pair_code",
  "coder_workspaces_list",
  "coder_workspace_wake",
  "vcoder_task_dispatch",
  "vcoder_task_status",
  "vcoder_task_steer",
  "vcoder_task_cancel",
]);
const RETIRED_TEXT_RE = /\b(send_message|handoff|no_update|swe_propose_pr|repo_list|pr_list|pr_fetch|pr_comment|pr_resolve_thread|EnterWorktree|ExitWorktree|EnterPlanMode|ExitPlanMode|TodoWrite|TaskOutput|TaskStop|notify_feishu|request_feishu_connect|request_feishu_pair_code|coder_workspaces_list|coder_workspace_wake|vcoder_task_dispatch|vcoder_task_status|vcoder_task_steer|vcoder_task_cancel)\b|wait_for\(/;

const MAX_SKILL_NAME_BYTES = 64;
const MAX_SKILL_DESC_BYTES = 1024;
const MAX_SKILL_BODY_BYTES = 32 * 1024;
const MAX_BOTSPEC_BYTES = 2 * 1024 * 1024;
const MAX_MCP_ICON_BYTES = 12 * 1024;
const MCP_ICON_RE = /^icons\/[a-z0-9]+(-[a-z0-9]+)*\.svg$/;
// SVG is rendered via <img> by clients, but the catalog is public content: reject anything active or external.
const UNSAFE_SVG_RES = [
  [/<script/i, "<script>"],
  [/\son[a-z]+\s*=/i, "inline event handler (on*=)"],
  [/<foreignObject/i, "<foreignObject>"],
  [/<!DOCTYPE|<!ENTITY/i, "DOCTYPE/ENTITY declaration"],
  [/<\?xml-stylesheet/i, "xml-stylesheet"],
  [/<(image|use|a)\b[^>]*\bhref\s*=\s*["'](?!#)/i, "external href"],
  [/\bdata:image/i, "embedded data:image"],
  [/url\(\s*["']?\s*(?!#)/i, "external url() reference"],
];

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
  if (!name || Buffer.byteLength(name) > MAX_SKILL_NAME_BYTES || !SLUG_RE.test(name)) {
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
  const retiredInSkill = body.match(RETIRED_TEXT_RE);
  if (retiredInSkill) {
    throw new Error(`${fileLabel}: references retired tool primitive '${retiredInSkill[0]}'`);
  }
  return {
    name,
    description,
    path: `skills/${path.basename(fileLabel)}`,
    sha256: sha256(`${name}\n${description}\n${body}`),
  };
}

function validateBotSpec(raw, fileLabel, publicSkillNames) {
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
  if (spec.tools_allowlist !== undefined) {
    if (!Array.isArray(spec.tools_allowlist) || spec.tools_allowlist.some((t) => typeof t !== "string" || !t.trim())) {
      throw new Error(`${fileLabel}: 'tools_allowlist' must be an array of non-empty tool names`);
    }
    for (const tool of spec.tools_allowlist) {
      if (RETIRED_TOOLS.has(tool)) {
        throw new Error(`${fileLabel}: 'tools_allowlist' contains retired tool '${tool}'`);
      }
    }
  }
  const retiredInInstructions = spec.instructions.match(RETIRED_TEXT_RE);
  if (retiredInInstructions) {
    throw new Error(`${fileLabel}: 'instructions' references retired tool primitive '${retiredInInstructions[0]}'`);
  }
  for (const field of ["require_rules", "allow_rules"]) {
    if (spec[field] !== undefined) {
      if (!Array.isArray(spec[field])) {
        throw new Error(`${fileLabel}: '${field}' must be an array of regex strings`);
      }
      for (const pat of spec[field]) {
        if (typeof pat !== "string" || !pat.trim()) {
          throw new Error(`${fileLabel}: '${field}' contains an empty pattern`);
        }
        if (/^[a-zA-Z]{1,7}$/.test(pat)) {
          throw new Error(`${fileLabel}: '${field}' pattern '${pat}' is an unanchored bare word that matches arbitrary tool arguments`);
        }
        try {
          new RegExp(pat);
        } catch (err) {
          throw new Error(`${fileLabel}: invalid regex '${pat}' in '${field}': ${err.message}`);
        }
      }
    }
  }
  for (const r of spec.routines) {
    if (!r?.name || !r?.prompt || typeof r?.cron_expr !== "string") {
      throw new Error(`${fileLabel}: every routine requires 'name', 'cron_expr', and 'prompt'`);
    }
    if (r.cron_expr.trim().split(/\s+/).length !== 5) {
      throw new Error(`${fileLabel}: routine '${r.name}' cron_expr '${r.cron_expr}' must have 5 fields`);
    }
    const retiredInRoutine = r.prompt.match(RETIRED_TEXT_RE);
    if (retiredInRoutine) {
      throw new Error(`${fileLabel}: routine '${r.name}' prompt references retired tool primitive '${retiredInRoutine[0]}'`);
    }
  }
  if (spec.default_primary !== undefined && typeof spec.default_primary !== "boolean") {
    throw new Error(`${fileLabel}: 'default_primary' must be a boolean when provided`);
  }
  if (spec.getting_started !== undefined) {
    if (typeof spec.getting_started !== "string" || !SLUG_RE.test(spec.getting_started)) {
      throw new Error(`${fileLabel}: 'getting_started' must be a valid skill slug`);
    }
    const bundled = new Set(spec.skills.map((s) => s?.name).filter(Boolean));
    if (!publicSkillNames.has(spec.getting_started) && !bundled.has(spec.getting_started)) {
      throw new Error(`${fileLabel}: 'getting_started' skill '${spec.getting_started}' not found in skills/ or bundled skills`);
    }
  }
  const id = path.basename(fileLabel, ".json");
  if (!SLUG_RE.test(id)) {
    throw new Error(`${fileLabel}: filename slug '${id}' must be lowercase kebab-case`);
  }
  return {
    id,
    name: spec.name,
    avatar: spec.avatar ?? "",
    role: spec.role ?? "",
    default_primary: Boolean(spec.default_primary),
    description: spec.description,
    path: `bots/${id}.json`,
    skill_count: spec.skills.length,
    routine_count: spec.routines.length,
    sha256: sha256(raw),
  };
}

/**
 * Validates the optional `icon` of an MCP catalog entry (a relative path under `mcp/icons/`) and returns
 * the SHA-256 of the SVG so catalog.json goes stale whenever the logo changes.
 */
function validateMcpIcon(icon, slug, fileLabel) {
  if (typeof icon !== "string" || !MCP_ICON_RE.test(icon)) {
    throw new Error(`${fileLabel}: 'icon' must match 'icons/<kebab-case>.svg' (got ${JSON.stringify(icon)})`);
  }
  const abs = path.resolve(MCP_DIR, icon);
  if (path.dirname(abs) !== MCP_ICONS_DIR) {
    throw new Error(`${fileLabel}: 'icon' must resolve inside mcp/icons/`);
  }
  if (!fs.existsSync(abs)) {
    throw new Error(`${fileLabel}: icon file '${icon}' does not exist`);
  }
  const svg = fs.readFileSync(abs, "utf8");
  const size = Buffer.byteLength(svg);
  if (size > MAX_MCP_ICON_BYTES) {
    throw new Error(`${fileLabel}: icon '${icon}' is ${size} bytes (max ${MAX_MCP_ICON_BYTES})`);
  }
  // Leading XML comments are allowed (they carry upstream copyright/licence notices); nothing else may precede <svg>.
  const body = svg.replace(/^\s*(<!--[\s\S]*?-->\s*)*/, "");
  if (!/^<svg[\s>]/.test(body) || !/<svg\b[^>]*\bviewBox\s*=/.test(body)) {
    throw new Error(`${fileLabel}: icon '${icon}' must start with <svg> (after optional comments) and declare a viewBox`);
  }
  for (const [re, label] of UNSAFE_SVG_RES) {
    if (re.test(svg)) {
      throw new Error(`${fileLabel}: icon '${icon}' contains disallowed ${label}`);
    }
  }
  if (SECRET_RE.test(svg)) {
    throw new Error(`${fileLabel}: icon '${icon}' contains a potential credential/token pattern`);
  }
  // Same normalization as other hashes: independent of the checkout's line endings.
  return sha256(svg.replace(/\r\n/g, "\n"));
}

function validateMcpCatalogEntry(raw, fileLabel) {
  if (SECRET_RE.test(raw)) {
    throw new Error(`${fileLabel}: potential credential/token pattern detected`);
  }
  const app = JSON.parse(raw);
  const slug = path.basename(fileLabel, ".json");
  if (!SLUG_RE.test(slug) || app.slug !== slug) {
    throw new Error(`${fileLabel}: 'slug' (${app.slug}) must match lowercase kebab-case filename '${slug}'`);
  }
  if (!app.app_id || !app.title || !app.description || !app.endpoint_url) {
    throw new Error(`${fileLabel}: 'app_id', 'title', 'description', and 'endpoint_url' are required`);
  }
  if (!VALID_MCP_KINDS.has(app.kind)) {
    throw new Error(`${fileLabel}: unsupported kind '${app.kind}'`);
  }
  if (!VALID_AUTH_TYPES.has(app.auth_type)) {
    throw new Error(`${fileLabel}: unsupported auth_type '${app.auth_type}'`);
  }
  if (app.oauth_client_secret || app.platform_secret) {
    throw new Error(`${fileLabel}: public catalog JSON must never embed secrets`);
  }
  if (app.scope !== undefined && !VALID_SCOPES.has(app.scope)) {
    throw new Error(`${fileLabel}: unsupported scope '${app.scope}' (expected 'user' or 'platform')`);
  }
  new URL(app.endpoint_url);
  if (app.service_url !== undefined) {
    new URL(app.service_url);
  }
  if (app.token_create_url !== undefined) {
    new URL(app.token_create_url);
  }
  if (app.probe_path !== undefined) {
    if (typeof app.probe_path !== "string" || !app.probe_path.startsWith("/") || /\s/.test(app.probe_path)) {
      throw new Error(`${fileLabel}: 'probe_path' must be a relative path starting with '/'`);
    }
  }
  if (app.provides !== undefined) {
    if (!Array.isArray(app.provides) || app.provides.some((c) => typeof c !== "string" || !CAPABILITY_RE.test(c))) {
      throw new Error(`${fileLabel}: 'provides' must be an array of lowercase capability tags`);
    }
  }
  if (app.always_confirm !== undefined) {
    if (!Array.isArray(app.always_confirm) || app.always_confirm.some((t) => typeof t !== "string" || !t.trim())) {
      throw new Error(`${fileLabel}: 'always_confirm' must be an array of non-empty tool names`);
    }
  }
  if (app.device_flow !== undefined) {
    if (!app.device_flow || typeof app.device_flow !== "object" || Array.isArray(app.device_flow)) {
      throw new Error(`${fileLabel}: 'device_flow' must be an object`);
    }
    if (!app.device_flow.device_code_url || !app.device_flow.token_url) {
      throw new Error(`${fileLabel}: 'device_flow' requires 'device_code_url' and 'token_url'`);
    }
    new URL(app.device_flow.device_code_url);
    new URL(app.device_flow.token_url);
  }
  const iconEntry = {};
  if (app.icon !== undefined) {
    iconEntry.icon = app.icon;
    iconEntry.icon_sha256 = validateMcpIcon(app.icon, slug, fileLabel);
  }
  return {
    app_id: app.app_id,
    slug: app.slug,
    title: app.title,
    ...iconEntry,
    description: app.description,
    kind: app.kind,
    auth_type: app.auth_type,
    endpoint_url: app.endpoint_url,
    path: `mcp/${slug}.json`,
    sha256: sha256(raw),
  };
}

function validateSchemas() {
  const requiredSchemas = [
    "botspec.schema.json",
    "mcp.schema.json",
    "removed.schema.json",
    "catalog.schema.json",
  ];
  const loaded = {};
  for (const file of requiredSchemas) {
    const abs = path.join(SCHEMA_DIR, file);
    if (!fs.existsSync(abs)) {
      throw new Error(`schema/${file}: required JSON Schema file is missing`);
    }
    const raw = fs.readFileSync(abs, "utf8");
    const doc = JSON.parse(raw);
    if (!doc.$schema || !doc.$id || doc.type !== "object") {
      throw new Error(`schema/${file}: must declare '$schema', '$id', and 'type: "object"'`);
    }
    loaded[file] = doc;
  }
  return loaded;
}

function assertAllowedProperties(obj, schemaDoc, fileLabel) {
  if (schemaDoc.additionalProperties !== false || !schemaDoc.properties) return;
  const allowed = new Set(Object.keys(schemaDoc.properties));
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new Error(`${fileLabel}: unexpected property '${key}' not declared in schema`);
    }
  }
}

function validateRemoved(activeBots, activeSkills, activeMcp, removedSchema) {
  const empty = { bots: [], skills: [], mcp: [] };
  if (!fs.existsSync(REMOVED_PATH)) {
    return empty;
  }
  const raw = fs.readFileSync(REMOVED_PATH, "utf8");
  if (SECRET_RE.test(raw)) {
    throw new Error("removed.json: potential credential/token pattern detected");
  }
  const doc = JSON.parse(raw);
  assertAllowedProperties(doc, removedSchema, "removed.json");
  const activeByKind = {
    bots: new Set(activeBots.map((b) => b.id)),
    skills: new Set(activeSkills.map((s) => s.name)),
    mcp: new Set(activeMcp.map((m) => m.slug)),
  };
  const out = {};
  for (const kind of ["bots", "skills", "mcp"]) {
    if (!Array.isArray(doc[kind])) {
      throw new Error(`removed.json: '${kind}' must be an array of slugs`);
    }
    const seen = new Set();
    for (const slug of doc[kind]) {
      if (typeof slug !== "string" || !SLUG_RE.test(slug)) {
        throw new Error(`removed.json: '${kind}' contains invalid slug ${JSON.stringify(slug)}`);
      }
      if (seen.has(slug)) {
        throw new Error(`removed.json: '${kind}' contains duplicate slug '${slug}'`);
      }
      if (activeByKind[kind].has(slug)) {
        throw new Error(`removed.json: '${kind}' tombstone '${slug}' conflicts with an active entry`);
      }
      seen.add(slug);
    }
    const sorted = [...seen].sort();
    if (sorted.some((v, idx) => v !== doc[kind][idx])) {
      throw new Error(`removed.json: '${kind}' must be sorted lexicographically`);
    }
    out[kind] = sorted;
  }
  return out;
}

const schemas = validateSchemas();

const skillFiles = fs.readdirSync(SKILLS_DIR).filter((f) => f.endsWith(".md")).sort();
const skills = skillFiles.map((f) => {
  const entry = parseSkillMarkdown(fs.readFileSync(path.join(SKILLS_DIR, f), "utf8"), f);
  if (`${entry.name}.md` !== f) {
    throw new Error(`${f}: filename must match frontmatter name '${entry.name}.md'`);
  }
  return entry;
});

const publicSkillNames = new Set(skills.map((s) => s.name));
const botFiles = fs.readdirSync(BOTS_DIR).filter((f) => f.endsWith(".json")).sort();
const bots = botFiles.map((f) => {
  const raw = fs.readFileSync(path.join(BOTS_DIR, f), "utf8");
  assertAllowedProperties(JSON.parse(raw), schemas["botspec.schema.json"], f);
  return validateBotSpec(raw, f, publicSkillNames);
});
const primaryBots = bots.filter((b) => b.default_primary);
if (primaryBots.length > 1) {
  throw new Error(
    `At most one bot template may set default_primary=true (found: ${primaryBots.map((b) => b.id).join(", ")})`,
  );
}

const mcpFiles = fs.existsSync(MCP_DIR)
  ? fs.readdirSync(MCP_DIR).filter((f) => f.endsWith(".json")).sort()
  : [];
const mcp = mcpFiles.map((f) => {
  const raw = fs.readFileSync(path.join(MCP_DIR, f), "utf8");
  assertAllowedProperties(JSON.parse(raw), schemas["mcp.schema.json"], f);
  return validateMcpCatalogEntry(raw, f);
});

const removed = validateRemoved(bots, skills, mcp, schemas["removed.schema.json"]);
const catalogObj = { version: 1, bots, skills, mcp, removed };
assertAllowedProperties(catalogObj, schemas["catalog.schema.json"], "catalog.json");
const catalogJson = JSON.stringify(catalogObj, null, 2) + "\n";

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
  console.log(
    `Validated ${bots.length} bots, ${skills.length} skills, ${mcp.length} MCP/app entries, and ${Object.keys(schemas).length} schemas (removed: bots=${removed.bots.length}, skills=${removed.skills.length}, mcp=${removed.mcp.length}; catalog.json up to date).`,
  );
} else {
  fs.writeFileSync(CATALOG_PATH, catalogJson, "utf8");
  console.log(
    `Validated ${bots.length} bots, ${skills.length} skills, ${mcp.length} MCP/app entries, and ${Object.keys(schemas).length} schemas (removed: bots=${removed.bots.length}, skills=${removed.skills.length}, mcp=${removed.mcp.length}); wrote catalog.json.`,
  );
}
