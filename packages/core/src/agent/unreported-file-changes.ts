/**
 * A CALL THAT MAY HAVE CHANGED FILES WITHOUT SAYING WHICH.
 *
 * Both tool loops answer a repeated call from memory. The sub-agent loop keeps the A→B→A cache of
 * its IDEMPOTENT_TOOLS and a per-tool "same arguments as last time" cache; the turn loop keeps the
 * second kind. Both take a tool's answer to depend on its arguments alone, and for a read of the
 * workspace that holds only until a file changes. The sub-agent loop forgets every answer on a write
 * it can see: write_file, edit_file, or any tool reporting an outputPath. Some calls change files
 * and report no path:
 *  - a program run in the sandbox (shell_exec, run_script);
 *  - a git checkout or clone, which rewrites the tree;
 *  - a delegation, whose agents write files of their own.
 * A read after such a call was answered with the bytes from before it. A script fixed a file and the
 * check read the broken one back; a writer revised the report and the coordinator's read_file
 * returned the draft. The turn loop forgot nothing at all, not even after its own writes.
 *
 * After any of these calls, ran or failed (a failed script may have written half its files), the
 * remembered answers of the OTHER tools are dropped. Reads that never look at the workspace keep
 * theirs: agents, tools, voices, the web. The calling tool keeps its own entries, so an identical
 * repeat of the same command is still answered, and refused by the loop brake, as before. Treating
 * the call as a write would empty the brake's count with every repeat, so the repeat would never be
 * refused. A visible write (writtenVisibly) drops the same answers in the turn loop; the sub-agent
 * loop drops all of its own.
 *
 * Pure and dependency-free: agent/loop-replay.ts replays the brake over audit logs with these sets,
 * and it must not load the sub-agent runner.
 */

/** Calls that may change workspace files and report no path. */
export const UNREPORTED_FILE_CHANGE_TOOLS: ReadonlySet<string> = new Set([
  // A program run in the sandbox, and a checkout or clone that rewrites the tree.
  "shell_exec", "run_script", "git_checkout", "git_clone",
  // A delegation: the agents it runs write files of their own. record_plan runs execute_plan inside
  // its own call when it folds the plan round. A remote agent writes on its own host, not here.
  "delegate_to_agent", "parallel_delegate", "run_task_graph", "run_workflow", "swarm_delegate",
  "create_ephemeral_agent", "execute_plan", "record_plan",
]);

/** Reads whose answer does not come from the workspace, so a file change cannot make it stale. */
export const READS_OUTSIDE_THE_WORKSPACE: ReadonlySet<string> = new Set([
  "list_agents", "search_agents", "search_tools", "search_workflows", "list_tts_voices", "web_search", "web_fetch",
]);

/** agent/sub-agent-prompt-guidance.ts STAGED_BUILD_REQUIRED_TOOLS, the writers that name their file
 *  in `path`. A copy, for the reason above; unreported-file-changes.test.ts holds the two equal. */
const PATH_WRITERS: ReadonlySet<string> = new Set(["write_file", "edit_file"]);

/** A successful call that says which file it wrote: write_file, edit_file, or an outputPath in its result. */
export function writtenVisibly(tool: string, success: boolean, metadata: Record<string, unknown> | undefined): boolean {
  if (!success) return false;
  if (PATH_WRITERS.has(tool)) return true;
  const outputPath = metadata?.["outputPath"];
  return typeof outputPath === "string" && outputPath.length > 0;
}

/**
 * Whether the remembered answer of `cachedTool` may no longer be true once a call of `ranTool`
 * changed files (a visible write, or a tool in UNREPORTED_FILE_CHANGE_TOOLS). The caller decides
 * that files changed; this decides which answers that reaches.
 */
export function answerStaleAfterFileChange(cachedTool: string, ranTool: string): boolean {
  return cachedTool !== ranTool && !READS_OUTSIDE_THE_WORKSPACE.has(cachedTool);
}

/** The tool an `${tool}::${args}` cache key belongs to. */
export function toolOfCacheKey(key: string): string {
  const cut = key.indexOf("::");
  return cut < 0 ? key : key.slice(0, cut);
}
