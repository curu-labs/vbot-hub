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
const PLUGINS_DIR = path.join(ROOT, "plugins");
const SCHEMA_DIR = path.join(ROOT, "schema");
const REMOVED_PATH = path.join(ROOT, "removed.json");
const CATALOG_PATH = path.join(ROOT, "catalog.json");

const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const SECRET_RE = /\b(sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|PMAK-[A-Za-z0-9-]{20,}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,})\b/;

const VALID_MCP_KINDS = new Set(["github", "gitea", "coder", "mcp_http"]);
const VALID_AUTH_TYPES = new Set(["token", "oauth", "none"]);

// Declarative plugin vocabulary (must stay in sync with vbot-controld/control/plugins).
const PLUGIN_FORMAT = "vbot.plugin/1";
const PLUGIN_DERIVATION_OPS = new Set(["split_prefix", "split_suffix", "trim", "lower", "upper"]);
const PLUGIN_FILTER_OPS = new Set(["eq", "eq_ignore_case", "contains", "prefix", "suffix", "in", "neq"]);
const PLUGIN_STOP_POLICIES = new Set(["page_shorter_than_page_size", "limit_reached", "empty_page"]);
const PLUGIN_COERCE_TYPES = new Set(["int", "bool", "string"]);
const PLUGIN_HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const PLUGIN_EFFECT_TYPES = new Set(["deliverable", "track_task"]);
const PLUGIN_TOOL_NAME_RE = /^[a-z0-9]+(_[a-z0-9]+)*$/;
const PLUGIN_SECRET_REF_RE = /\$\{secret:([a-z0-9-]+)\.([a-z0-9_]+)\}/g;
const PLUGIN_TEMPLATE_RE = /\{\{?([a-z0-9_.]+)(?:\|[^}]*)?\}?\}/g;
const RETIRED_TOOLS = new Set([
  "send_message",
  "handoff",
  "wait_for",
  "no_update",
  "swe_propose_pr",
  "EnterWorktree",
  "ExitWorktree",
  "EnterPlanMode",
  "ExitPlanMode",
  "TodoWrite",
  "TaskOutput",
  "TaskStop",
  "Agent",
]);
const RETIRED_TEXT_RE = /\b(send_message|handoff|no_update|swe_propose_pr|EnterWorktree|ExitWorktree|EnterPlanMode|ExitPlanMode|TodoWrite|TaskOutput|TaskStop)\b|wait_for\(/;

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

// Fingerprints are computed over LF-normalized content so a catalog generated in a CRLF
// working tree (Windows, core.autocrlf=true) verifies against the LF blobs GitHub serves
// and vice versa. controld's hub publishing gate uses the same contract.
function fileSha256(raw) {
  return sha256(raw.replace(/\r\n/g, "\n"));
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
  if (spec.plugins !== undefined) {
    if (!Array.isArray(spec.plugins)) {
      throw new Error(`${fileLabel}: 'plugins' must be an array`);
    }
    const seenApps = new Set();
    for (const ref of spec.plugins) {
      if (!ref || typeof ref !== "object" || Object.keys(ref).some((k) => k !== "app" && k !== "tools")) {
        throw new Error(`${fileLabel}: every plugins entry must be an object with only 'app' and 'tools'`);
      }
      if (typeof ref.app !== "string" || !SLUG_RE.test(ref.app)) {
        throw new Error(`${fileLabel}: plugins entry 'app' must be a lowercase kebab-case slug`);
      }
      if (seenApps.has(ref.app)) {
        throw new Error(`${fileLabel}: duplicate plugins entry for '${ref.app}'`);
      }
      seenApps.add(ref.app);
      if (!Array.isArray(ref.tools) || ref.tools.length === 0 || ref.tools.some((t) => typeof t !== "string" || !t.trim())) {
        throw new Error(`${fileLabel}: plugins entry '${ref.app}' must list at least one tool name`);
      }
    }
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
    sha256: fileSha256(raw),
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
  if (app.oauth_client_secret) {
    throw new Error(`${fileLabel}: public catalog JSON must never embed 'oauth_client_secret'`);
  }
  new URL(app.endpoint_url);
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
    sha256: fileSha256(raw),
  };
}

/**
 * Collects the variable names a plugin tool may reference in templates: its
 * input_schema properties, derivations, and pre_request extracts ("<id>.<name>").
 */
function pluginDeclaredVars(tool) {
  const vars = new Set();
  for (const name of Object.keys(tool.input_schema?.properties ?? {})) vars.add(name);
  for (const name of Object.keys(tool.derivations ?? {})) vars.add(name);
  for (const pre of tool.pre_requests ?? []) {
    for (const name of Object.keys(pre.extract ?? {})) vars.add(`${pre.id}.${name}`);
  }
  return vars;
}

/**
 * Rejects template variables that the tool did not declare. Secret refs are
 * checked separately (they are only legal in body values and declared headers).
 */
function checkPluginTemplateVars(tpl, vars, fileLabel, where) {
  for (const m of tpl.matchAll(PLUGIN_TEMPLATE_RE)) {
    if (!vars.has(m[1])) {
      throw new Error(`${fileLabel}: ${where} references undeclared template variable '${m[1]}'`);
    }
  }
}

function checkPluginRequest(req, vars, fileLabel, where) {
  if (!PLUGIN_HTTP_METHODS.has(String(req.method).toUpperCase())) {
    throw new Error(`${fileLabel}: ${where} has unsupported method '${req.method}'`);
  }
  if (typeof req.path !== "string" || !req.path.startsWith("/")) {
    throw new Error(`${fileLabel}: ${where} path must be absolute (start with /)`);
  }
  if (req.path.includes("${secret:")) {
    throw new Error(`${fileLabel}: ${where} path must not contain secret refs`);
  }
  for (const [k, v] of Object.entries(req.query ?? {})) {
    if (v.includes("${secret:")) {
      throw new Error(`${fileLabel}: ${where} query '${k}' must not contain secret refs`);
    }
    checkPluginTemplateVars(v, vars, fileLabel, `${where} query '${k}'`);
  }
  checkPluginTemplateVars(req.path, vars, fileLabel, `${where} path`);
  const walk = (v, label) => {
    if (typeof v === "string") return checkPluginTemplateVars(v, vars, fileLabel, label);
    if (v && typeof v === "object") {
      for (const [k, item] of Object.entries(v)) walk(item, `${label}.${k}`);
    }
  };
  for (const [k, v] of Object.entries(req.body ?? {})) walk(v, `${where} body`);
}

function validatePluginTool(tool, fileLabel) {
  if (!PLUGIN_TOOL_NAME_RE.test(tool.name)) {
    throw new Error(`${fileLabel}: tool name '${tool.name}' must be snake_case`);
  }
  const vars = pluginDeclaredVars(tool);
  checkPluginTemplateVars(tool.success_text ?? "", vars, fileLabel, `tool '${tool.name}' success_text`);
  for (const t of Object.values(tool.preview?.fields ?? {})) {
    checkPluginTemplateVars(t, vars, fileLabel, `tool '${tool.name}' preview`);
  }
  checkPluginTemplateVars(tool.preview?.title ?? "", vars, fileLabel, `tool '${tool.name}' preview title`);
  if ((tool.pre_requests ?? []).length > 5) {
    throw new Error(`${fileLabel}: tool '${tool.name}' has more than 5 pre_requests`);
  }
  for (const pre of tool.pre_requests ?? []) {
    if (!PLUGIN_TOOL_NAME_RE.test(pre.id)) {
      throw new Error(`${fileLabel}: pre_request id '${pre.id}' must be snake_case`);
    }
    checkPluginRequest(pre.request, vars, fileLabel, `tool '${tool.name}' pre_request '${pre.id}'`);
  }
  checkPluginRequest(tool.request, vars, fileLabel, `tool '${tool.name}' request`);
  for (const [name, d] of Object.entries(tool.derivations ?? {})) {
    if (!PLUGIN_DERIVATION_OPS.has(d.op)) {
      throw new Error(`${fileLabel}: derivation '${name}' has unsupported op '${d.op}'`);
    }
    if ((d.op === "split_prefix" || d.op === "split_suffix") && !d.sep) {
      throw new Error(`${fileLabel}: derivation '${name}' requires 'sep'`);
    }
  }
  if (tool.pagination) {
    if (!tool.pagination.page_param || !(tool.pagination.page_size > 0)) {
      throw new Error(`${fileLabel}: tool '${tool.name}' pagination needs page_param and a positive page_size`);
    }
    for (const p of tool.pagination.stop_when ?? []) {
      if (!PLUGIN_STOP_POLICIES.has(p)) {
        throw new Error(`${fileLabel}: tool '${tool.name}' has unknown stop_when policy '${p}'`);
      }
    }
  }
  for (const rule of tool.filter ?? []) {
    if (!PLUGIN_FILTER_OPS.has(rule.op)) {
      throw new Error(`${fileLabel}: tool '${tool.name}' has unknown filter op '${rule.op}'`);
    }
  }
  if (tool.response_map) {
    for (const c of Object.values(tool.response_map.coerce ?? {})) {
      if (!PLUGIN_COERCE_TYPES.has(c)) {
        throw new Error(`${fileLabel}: tool '${tool.name}' has unknown coerce type '${c}'`);
      }
    }
    if (Object.keys(tool.response_map.extras ?? {}).length > 0 && tool.response_map.type !== "object") {
      throw new Error(`${fileLabel}: tool '${tool.name}' response_map.extras requires type=object`);
    }
    for (const out of Object.keys(tool.response_map.extras ?? {})) {
      if (tool.response_map.fields && out in tool.response_map.fields) {
        throw new Error(`${fileLabel}: tool '${tool.name}' response_map.extras key '${out}' clashes with a mapped field`);
      }
    }
  }
  if (tool.body_list) {
    if (!tool.body_list.from || !tool.body_list.item || Object.keys(tool.body_list.item).length === 0) {
      throw new Error(`${fileLabel}: tool '${tool.name}' body_list needs 'from' and a non-empty 'item'`);
    }
  }
  for (const eff of tool.effects?.on_success ?? []) {
    if (!PLUGIN_EFFECT_TYPES.has(eff.type)) {
      throw new Error(`${fileLabel}: tool '${tool.name}' has unknown effect type '${eff.type}'`);
    }
  }
  if (tool.always_confirm && !tool.write) {
    throw new Error(`${fileLabel}: tool '${tool.name}' sets always_confirm without write=true`);
  }
}

function validatePluginEntry(raw, fileLabel) {
  if (SECRET_RE.test(raw)) {
    throw new Error(`${fileLabel}: potential credential/token pattern detected`);
  }
  const decl = JSON.parse(raw);
  const slug = path.basename(fileLabel, ".json");
  if (!SLUG_RE.test(slug) || decl.slug !== slug) {
    throw new Error(`${fileLabel}: 'slug' (${decl.slug}) must match lowercase kebab-case filename '${slug}'`);
  }
  if (decl.format !== PLUGIN_FORMAT) {
    throw new Error(`${fileLabel}: unsupported format '${decl.format}' (expected '${PLUGIN_FORMAT}')`);
  }
  if (!decl.title || !decl.description || !decl.auth || !Array.isArray(decl.tools) || decl.tools.length === 0) {
    throw new Error(`${fileLabel}: 'title', 'description', 'auth' and a non-empty 'tools' array are required`);
  }
  if (decl.tools.length > 32) {
    throw new Error(`${fileLabel}: too many tools (${decl.tools.length}, max 32)`);
  }
  if (!VALID_AUTH_TYPES.has(decl.auth.type)) {
    throw new Error(`${fileLabel}: unsupported auth.type '${decl.auth.type}'`);
  }
  new URL(decl.auth.default_endpoint);
  if (decl.auth.default_endpoint.includes("@")) {
    throw new Error(`${fileLabel}: default_endpoint must not embed credentials in userinfo`);
  }
  if (decl.dispatch && !decl.dispatch.forge_kind) {
    throw new Error(`${fileLabel}: dispatch.forge_kind is required when dispatch is present`);
  }
  if (decl.probe) checkPluginRequest(decl.probe, new Set(), fileLabel, "probe");
  const seen = new Set();
  for (const tool of decl.tools) {
    if (seen.has(tool.name)) {
      throw new Error(`${fileLabel}: duplicate tool name '${tool.name}'`);
    }
    seen.add(tool.name);
    validatePluginTool(tool, fileLabel);
  }
  const iconEntry = {};
  if (decl.icon !== undefined) {
    iconEntry.icon = decl.icon;
    iconEntry.icon_sha256 = validatePluginIcon(decl.icon, slug, fileLabel);
  }
  return {
    slug: decl.slug,
    family: decl.family ?? "",
    title: decl.title,
    ...iconEntry,
    description: decl.description,
    provider: decl.provider ?? "vbot",
    format: decl.format,
    path: `plugins/${slug}.json`,
    sha256: fileSha256(raw),
  };
}

/**
 * Family lint: packages sharing a family must expose the same tool-name set,
 * the same input_schema per tool, and the same write/always_confirm/taint
 * policy metadata. request/response_map implementation details may differ.
 */
function validatePluginFamily(plugins) {
  const byFamily = new Map();
  for (const p of plugins) {
    if (!p.family) continue;
    if (!byFamily.has(p.family)) byFamily.set(p.family, []);
    byFamily.get(p.family).push(p);
  }
  for (const [family, members] of byFamily) {
    if (members.length < 2) continue;
    const sigOf = (p) => {
      const decl = JSON.parse(fs.readFileSync(path.join(PLUGINS_DIR, `${p.slug}.json`), "utf8"));
      const tools = Object.fromEntries(
        decl.tools.map((t) => [
          t.name,
          {
            schema: JSON.stringify(t.input_schema ?? null),
            write: Boolean(t.write),
            always_confirm: Boolean(t.always_confirm),
            taint: Boolean(t.taint),
          },
        ]),
      );
      return JSON.stringify(tools);
    };
    const base = members[0];
    const baseSig = sigOf(base);
    for (const other of members.slice(1)) {
      if (sigOf(other) !== baseSig) {
        throw new Error(
          `plugins/${other.slug}.json: family '${family}' mismatch with plugins/${base.slug}.json — tool names, input schemas and policy metadata must be identical across a family`,
        );
      }
    }
  }
}

function validatePluginIcon(icon, slug, fileLabel) {
  if (typeof icon !== "string" || !MCP_ICON_RE.test(icon)) {
    throw new Error(`${fileLabel}: 'icon' must match 'icons/<kebab-case>.svg' (got ${JSON.stringify(icon)})`);
  }
  const abs = path.resolve(PLUGINS_DIR, icon);
  if (path.dirname(abs) !== path.join(PLUGINS_DIR, "icons")) {
    throw new Error(`${fileLabel}: 'icon' must resolve inside plugins/icons/`);
  }
  if (!fs.existsSync(abs)) {
    throw new Error(`${fileLabel}: icon file '${icon}' does not exist`);
  }
  const svg = fs.readFileSync(abs, "utf8");
  const size = Buffer.byteLength(svg);
  if (size > MAX_MCP_ICON_BYTES) {
    throw new Error(`${fileLabel}: icon '${icon}' is ${size} bytes (max ${MAX_MCP_ICON_BYTES})`);
  }
  for (const [re, label] of UNSAFE_SVG_RES) {
    if (re.test(svg)) {
      throw new Error(`${fileLabel}: icon '${icon}' contains disallowed ${label}`);
    }
  }
  if (SECRET_RE.test(svg)) {
    throw new Error(`${fileLabel}: icon '${icon}' contains a potential credential/token pattern`);
  }
  return sha256(svg.replace(/\r\n/g, "\n"));
}

function validateSchemas() {
  const requiredSchemas = [
    "botspec.schema.json",
    "mcp.schema.json",
    "plugin.schema.json",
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

function validateRemoved(activeBots, activeSkills, activeMcp, activePlugins, removedSchema) {
  const empty = { bots: [], skills: [], mcp: [], plugins: [] };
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
    plugins: new Set(activePlugins.map((p) => p.slug)),
  };
  const out = {};
  for (const kind of ["bots", "skills", "mcp", "plugins"]) {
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

const pluginFiles = fs.existsSync(PLUGINS_DIR)
  ? fs.readdirSync(PLUGINS_DIR).filter((f) => f.endsWith(".json")).sort()
  : [];
const plugins = pluginFiles.map((f) => {
  const raw = fs.readFileSync(path.join(PLUGINS_DIR, f), "utf8");
  assertAllowedProperties(JSON.parse(raw), schemas["plugin.schema.json"], f);
  return validatePluginEntry(raw, f);
});
validatePluginFamily(plugins);

// host_app 必须指向已上架的 mcp 条目；附加插件不再作为独立应用出现。
const mcpSlugs = new Set(mcp.map((e) => e.slug));
for (const f of pluginFiles) {
  const decl = JSON.parse(fs.readFileSync(path.join(PLUGINS_DIR, f), "utf8"));
  if (decl.host_app !== undefined && !mcpSlugs.has(decl.host_app)) {
    throw new Error(`${f}: host_app '${decl.host_app}' 不在 mcp/ 目录中`);
  }
  if (decl.endpoint_from_host !== undefined && decl.host_app === undefined) {
    throw new Error(`${f}: endpoint_from_host requires host_app`);
  }
}

// Bot plugin references must point at a real package and at tools it declares.
const pluginToolNames = new Map(
  pluginFiles.map((f) => {
    const decl = JSON.parse(fs.readFileSync(path.join(PLUGINS_DIR, f), "utf8"));
    return [decl.slug, new Set(decl.tools.map((t) => t.name))];
  }),
);
for (const f of botFiles) {
  const spec = JSON.parse(fs.readFileSync(path.join(BOTS_DIR, f), "utf8"));
  for (const ref of spec.plugins ?? []) {
    const declared = pluginToolNames.get(ref.app);
    if (!declared) {
      throw new Error(`${f}: plugins entry references unknown plugin '${ref.app}' (no plugins/${ref.app}.json)`);
    }
    for (const tool of ref.tools) {
      if (!declared.has(tool)) {
        throw new Error(`${f}: plugins entry '${ref.app}' lists undeclared tool '${tool}'`);
      }
    }
  }
}

const removed = validateRemoved(bots, skills, mcp, plugins, schemas["removed.schema.json"]);
const catalogObj = { version: 1, bots, skills, mcp, plugins, removed };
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
    `Validated ${bots.length} bots, ${skills.length} skills, ${mcp.length} MCP/app entries, ${plugins.length} plugins, and ${Object.keys(schemas).length} schemas (removed: bots=${removed.bots.length}, skills=${removed.skills.length}, mcp=${removed.mcp.length}, plugins=${removed.plugins.length}; catalog.json up to date).`,
  );
} else {
  fs.writeFileSync(CATALOG_PATH, catalogJson, "utf8");
  console.log(
    `Validated ${bots.length} bots, ${skills.length} skills, ${mcp.length} MCP/app entries, ${plugins.length} plugins, and ${Object.keys(schemas).length} schemas (removed: bots=${removed.bots.length}, skills=${removed.skills.length}, mcp=${removed.mcp.length}, plugins=${removed.plugins.length}); wrote catalog.json.`,
  );
}
