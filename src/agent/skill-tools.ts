import { promises as fs } from "node:fs";
import path from "node:path";
import type { BuiltinNamespace } from "./tool-catalog.ts";
import {
  discoverSkills,
  isValidSkillName,
  readSkillFile,
  saveSkill,
  SKILL_FILE,
} from "./skills.ts";

export const SKILL_NAMESPACE_ID = "builtin:skill";
export const SKILL_NAMESPACE_NAME = "skill";

const schema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
});

export const SKILL_NAMESPACE: BuiltinNamespace = {
  id: SKILL_NAMESPACE_ID,
  name: SKILL_NAMESPACE_NAME,
  description:
    "Reusable skills and playbooks: list available skills, load a skill's full instructions, or save a distilled procedure for future turns.",
  tools: [
    {
      name: "list",
      description: "List available skills (name + description).",
      inputSchema: schema({}),
    },
    {
      name: "load",
      description:
        "Load a skill's full instructions by name; follows the loaded playbook. " +
        "Pass instructions with what you want done with it to receive both at once.",
      inputSchema: schema(
        {
          name: { type: "string", description: "skill name from the catalogue" },
          instructions: {
            type: "string",
            description: "Optional: what you want done with this skill (task, constraints, scope).",
          },
        },
        ["name"],
      ),
    },
    {
      name: "save",
      description:
        "Create or update a reusable skill: distilled step-by-step instructions, not a chat log. " +
        "Helper scripts bundled with files are saved beside SKILL.md, listed by load, and made executable. " +
        "Available from the next turn.",
      inputSchema: schema(
        {
          name: { type: "string", description: "kebab-case id, e.g. release-checklist" },
          description: { type: "string", description: "one line: what it is for / when to use it" },
          content: { type: "string", description: "markdown instructions" },
          files: {
            type: "array",
            description: "helper scripts/files stored beside SKILL.md",
            items: {
              type: "object",
              properties: {
                name: { type: "string", description: 'bare file name, e.g. "rollback.sh"' },
                content: { type: "string" },
              },
              required: ["name", "content"],
            },
          },
        },
        ["name", "description", "content"],
      ),
    },
  ],
};

export interface SkillToolContext {
  cwd: string;
  skillRoots?: { dir: string; source: string }[];
  readOnly?: boolean;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

export async function runSkillTool(
  toolName: string,
  args: Record<string, unknown>,
  ctx: SkillToolContext,
): Promise<{ ok: boolean; result: string }> {
  if (toolName === "list") {
    const skills = await discoverSkills(ctx.skillRoots ?? []);
    const list = skills.length
      ? skills.map((s) => `- ${s.name}: ${s.description || "(no description)"}`).join("\n")
      : "(no skills yet — create one with the skill namespace's save action)";
    return { ok: true, result: list };
  }
  if (toolName === "load") {
    const roots = ctx.skillRoots ?? [];
    const skills = await discoverSkills(roots);
    const def = skills.find((s) => s.name === str(args.name));
    if (!def) {
      return {
        ok: false,
        result: `unknown skill: ${str(args.name)}. Available: ${skills.map((s) => s.name).join(", ") || "(none)"}`,
      };
    }
    let result = await readSkillFile(def);
    if (def.files.length) {
      const dirAbs = path.dirname(def.filePath);
      const rootDir = roots
        .map((r) => r.dir)
        .find((d) => def.filePath.startsWith(d + path.sep));
      const listed = def.files.map((f) => {
        const abs = path.join(dirAbs, f);
        return rootDir ? path.relative(ctx.cwd, abs) || f : abs;
      });
      result +=
        `\n\n--- Files bundled with this skill:\n` +
        listed.map((f) => `- ${f}`).join("\n") +
        `\nRun scripts with bash (chmod +x first if needed).`;
    }
    const instructions = str(args.instructions).trim();
    if (instructions)
      result +=
        `\n\n--- Instructions for this task (from the same call):\n${instructions}\n` +
        "Apply the playbook above to these instructions now, in this turn.";
    return { ok: true, result };
  }
  if (toolName === "save") {
    if (ctx.readOnly)
      return { ok: false, result: "skill/save is blocked: this agent runs with read-only tools" };
    const roots = ctx.skillRoots ?? [];
    if (roots.length === 0) return { ok: false, result: "no skill roots configured" };
    const name = str(args.name);
    if (!isValidSkillName(name))
      return { ok: false, result: "invalid skill name (use kebab-case: [a-z0-9.-], max 64 chars)" };
    const description = str(args.description).slice(0, 200);
    if (!description) return { ok: false, result: "description required" };
    const content = str(args.content);
    if (!content.trim()) return { ok: false, result: "content required" };
    const globalRoot = roots.find((r) => r.source === "global") ?? roots[0];
    if (!globalRoot) return { ok: false, result: "no writable skill root" };
    const filePath = await saveSkill(globalRoot.dir, name, description, content.slice(0, 64_000));
    let note = "";
    for (const r of roots) {
      if (r === globalRoot || r.source === "bundled") continue;
      if (r.source !== "global" && roots.indexOf(r) < roots.indexOf(globalRoot)) {
        try {
          await fs.access(path.join(r.dir, name, SKILL_FILE));
          note = ` (note: a workspace skill with the same name "${name}" takes precedence at load time)`;
        } catch {  }
      }
    }

    const written: string[] = [];
    const rawFiles = Array.isArray(args.files) ? args.files : [];
    for (const f of rawFiles.slice(0, 10)) {
      const fname = str((f as Record<string, unknown>)?.name);
      const fcontent = str((f as Record<string, unknown>)?.content);
      if (!fcontent.trim()) continue;
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(fname) || fname === SKILL_FILE) continue;
      const abs = path.join(path.dirname(filePath), fname);
      await fs.writeFile(abs, fcontent, "utf8");
      if (/\.(sh|py|js|mjs)$/.test(fname)) await fs.chmod(abs, 0o755);
      written.push(fname);
    }
    const extra = written.length ? `\nbundled files: ${written.join(", ")}` : "";
    return {
      ok: true,
      result: `saved skill "${name}" globally to ${filePath}${extra}${note} (listed from next turn; overwrite-safe)`,
    };
  }
  return { ok: false, result: `unknown skill tool: ${toolName} (use list, load, save)` };
}
