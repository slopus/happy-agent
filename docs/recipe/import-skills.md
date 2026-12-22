# Import existing skills

Use this recipe when the user wants Happy agents to use skills they already have: Claude Code's
`~/.claude/skills`, Codex's `~/.codex/skills`, another tool's skill folder, or a shared or team
folder. [Skills](../extending.md#skills) is the reference for the format; this recipe is the order
to do things in. It uses only what ships today: no new tools and no app changes.

Happy scans `~/.agents/skills` and each project's `.agents/skills` on its own. It does not scan
`~/.claude/skills` or `~/.codex/skills`, so skills there need one of the two paths below. Only an
active admin bot, such as the Chief of Staff, has the skill folder tools. Execute the recipe end to
end, as the [recipe rules](README.md) describe; ask only for choices that are still missing.

## 1. See what is already there

Call `list_skill_folders` for the extra folders already scanned, and `list_skills` for the current
catalog. List the source folder the user named, and the usual places when they did not, and note
which skills are new, which Happy already has, and which share a name with one it has. Don't add a
folder that is already listed or copy a skill Happy already finds.

## 2. Choose the path

- **Attach the folder.** The default, when the user wants everything in one folder and wants
  later edits there to reach Happy. Call `add_skill_folder` with the folder's absolute path on
  this machine, for example `/Users/me/.claude/skills`. The folder must exist; `~/` and relative
  paths are refused. It is saved in `runtime.toml`, is reviewed in Auto, and reaches every agent's
  next turn without a restart. `remove_skill_folder` detaches it again and leaves its files alone;
  a folder listed in the user's `happy.toml` can only be removed by editing that file.
- **Copy chosen skills.** When the user wants only some skills, or wants them in Happy's skills
  catalog (`/v0/skills`), where each can be switched off. Show what the folder holds and let the
  user pick. Copy each chosen skill folder whole into `~/.agents/skills/<name>`, or link the folder
  there to follow its edits. Link the folder, never `SKILL.md` alone: a linked `SKILL.md` is
  skipped. Reading `~/.claude` or `~/.codex` and writing outside the bot's folder may be reviewed
  in Auto. Never overwrite a skill already in `~/.agents/skills` without the user's say-so.

## 3. Check compatibility

Discovery walks a folder recursively, skipping dot-folders and `node_modules`. Each folder with a
`SKILL.md` becomes a skill if its frontmatter is valid:

- `description` is required, 1 to 1,024 characters.
- `name` defaults to the folder's name. It starts with a letter or digit, uses only letters,
  digits, `.`, `_`, and `-`, and has at most 128 characters.
- `SKILL.md` is at most 256 KiB.
- `disable-model-invocation: true` keeps it a `/name` command the model cannot pick on its own.

A skill that fails these checks is skipped without an error. Happy reads only those three keys.
Skills are instruction resources: frontmatter asking for hooks, shell execution, model switching,
or permissions does nothing, so a Claude Code skill that depends on them may only partly work.
Tell the user which skills rely on such fields instead of rewriting them.

When two skills share a name, a project's `.agents/skills` wins, then `~/.agents/skills`, then
attached folders, then the skills Happy ships. Attached folders and `~/.agents/skills` are paths
on the daemon's machine: runners get copies unless `sync_skills = false`, and Docker or other
remote sessions don't see them. A skill that must reach every machine belongs in the project's
`.agents/skills`.

## 4. Verify

On the next turn, call `list_skills` with each imported name and confirm it appears with the
expected location. A user-only skill never appears there; check its frontmatter instead. For a
skill that is missing, read its `SKILL.md` frontmatter and tell the user what is wrong, or which
same-named skill won. Edit an imported skill only with their OK, and leave the original files
where they were.

Report what was attached or copied, what was skipped and why, and how to undo it:
`remove_skill_folder`, or deleting the copy or link from `~/.agents/skills`.
