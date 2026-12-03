/**
 * Native function-calling tool schemas for the chat coding agent (Path B).
 *
 * The chat folder executor (TextChat.jsx `executeChatFolderActions`) already
 * understands a fixed set of tools over the approved folder. Path A lets the
 * model emit them as JSON inside a ```luke-actions text block. Path B sends
 * the same tools as a structured `tools` array so llama-server (started with
 * --jinja) returns them as proper `tool_calls` — no text parsing, no fragile
 * fenced blocks.
 *
 * Each schema mirrors the arguments the executor already reads, so the dispatch
 * layer is unchanged: a `tool_call` from the model maps straight onto the same
 * action object the text protocol produced. When the backend was not started
 * with --jinja (llmSettings.toolCalling is false), the frontend keeps Path A.
 */

const stringParam = (description, extra = {}) => ({ type: "string", description, ...extra });
const numberParam = (description, extra = {}) => ({ type: "number", description, ...extra });

/** One tool, in the OpenAI/llama-server function-calling shape. */
const tool = (name, description, parameters) => ({
  type: "function",
  function: { name, description, parameters: { type: "object", properties: parameters, ...(parameters ? {} : { properties: {} }) } },
});

/**
 * The tools a chat with an approved folder may call. `canWrite` decides whether
 * the write/execute tools are advertised: a read-only folder gets only reads,
 * exactly as the executor refuses those calls at run time.
 */
export function buildChatFolderTools({ canWrite = false } = {}) {
  const readTools = [
    tool(
      "list_directory",
      "List the files and folders inside the approved folder, or inside a subfolder when a relative path is given.",
      { path: stringParam("Optional subfolder path relative to the approved folder. Omit to list the folder root.") },
    ),
    tool(
      "read_file",
      "Read one file inside the approved folder by its relative path.",
      { path: stringParam("Path relative to the approved folder.", { required: true }) },
    ),
    tool(
      "search_code",
      "Search file contents inside the approved folder for a regex pattern.",
      {
        pattern: stringParam("Regex pattern to search for.", { required: true }),
        limit: numberParam("Maximum results to return (1-8).", { minimum: 1, maximum: 8 }),
      },
    ),
    tool(
      "repo_map",
      "Return a shaped map of the approved folder so the project can be understood without reading every file.",
      { limit: numberParam("Maximum characters of the map to return. Omit it for the default (the whole map unless the folder is very large).") },
    ),
    tool(
      "find_symbol",
      "Find where a symbol (function/class name) is defined and used inside the approved folder.",
      {
        name: stringParam("Symbol name to look for.", { required: true }),
        limit: numberParam("Maximum results to return."),
      },
    ),
    tool(
      "read_outline",
      "Return the skeleton (headings/structure) of one file without reading it all.",
      { path: stringParam("Path relative to the approved folder.", { required: true }) },
    ),
    tool(
      "review_diff",
      "Read a file so its current content can be reviewed before changing it.",
      { path: stringParam("Path relative to the approved folder.", { required: true }) },
    ),
  ];

  if (!canWrite) return readTools;

  return [
    ...readTools,
    tool(
      "write_file",
      "Create or fully overwrite a file inside the approved folder. Asks the user for approval first.",
      {
        path: stringParam("Path relative to the approved folder.", { required: true }),
        content: stringParam("The complete new file content.", { required: true }),
      },
    ),
    tool(
      "apply_patch",
      "Apply targeted edits to an existing file inside the approved folder. Asks the user for approval first.",
      {
        path: stringParam("Path relative to the approved folder.", { required: true }),
        edits: {
          type: "array",
          description: "Ordered edits to apply, in the order they should be applied. Each edit has an \"op\" plus the fields that op needs; \"old\" and \"anchor\" must match the file EXACTLY, including indentation.",
          items: {
            type: "object",
            properties: {
              op: { type: "string", enum: ["set", "replace", "delete", "insert_after", "insert_before", "append", "prepend"], description: "The edit operation." },
              old: stringParam("Exact text to find. Required for replace and delete."),
              new: stringParam("Replacement text for replace."),
              content: stringParam("For set: the complete replacement text. Also accepted as the replacement for replace."),
              text: stringParam("For insert_after, insert_before, append and prepend: the text to insert."),
              anchor: stringParam("Exact text to anchor on. Required for insert_after and insert_before."),
              count: numberParam("If the matched text appears more than once, how many times to apply. Optional."),
            },
            required: ["op"],
          },
        },
      },
    ),
    tool(
      "create_file",
      "Create a new file inside the approved folder from content. Asks the user for approval first.",
      {
        path: stringParam("Path relative to the approved folder.", { required: true }),
        content: stringParam("The file content to write.", { required: true }),
      },
    ),
    tool(
      "run_check",
      "Run one of the project's detected test, lint or build commands inside the approved folder. Asks the user for approval first.",
      {
        commandId: stringParam("The id of the check to run, exactly as listed under \"Verification commands available\" (e.g. \"npm-test\", \"pytest\", \"cargo-test\").", { required: true }),
        timeoutMs: numberParam("Timeout in milliseconds."),
      },
    ),
    tool(
      "terminal",
      "Run a bounded shell command inside the approved folder (e.g. ls, cat, git status, npm test). Asks the user for approval before anything that changes state.",
      {
        command: stringParam("The shell command to run, relative to the approved folder.", { required: true }),
      },
    ),
    tool(
      "update_tasks",
      "Update the visible multi-step task plan. Does not touch the filesystem.",
      {
        tasks: {
          type: "array",
          description: "The full task list to show.",
          items: {
            type: "object",
            properties: {
              id: stringParam("Task id."),
              text: stringParam("Task description."),
              status: stringParam("Task status.", { enum: ["todo", "doing", "done"] }),
            },
          },
        },
      },
    ),
  ];
}
