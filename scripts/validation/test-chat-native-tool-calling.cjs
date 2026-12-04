"use strict";

/**
 * Proves the chat coding agent can drive its folder tools through native
 * function-calling (Path B): structured `tools`/`tool_choice` sent to
 * llama-server, `tool_calls` collected from the stream, and each call dispatched
 * to the existing chat folder executor. When the backend was not started with
 * --jinja (llmSettings.toolCalling is false) the frontend keeps Path A.
 *
 * Run: node scripts/validation/test-chat-native-tool-calling.cjs
 */

const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..", "..");
const servePath = path.join(root, "scripts", "server", "serve.cjs");
const apiPath = path.join(root, "app", "frontend", "src", "services", "api.js");
const chatPath = path.join(root, "app", "frontend", "src", "components", "TextChat.jsx");
const toolsPath = path.join(root, "app", "frontend", "src", "lib", "agent-tools.mjs");
const repoIndexPath = path.join(root, "scripts", "server", "work-repo-index.cjs");
const fileManagerPath = path.join(root, "scripts", "server", "work-file-manager.cjs");
const projectSearchPath = path.join(root, "scripts", "server", "work-project-search.cjs");

let passed = 0;
let failed = 0;

function check(label, condition, detail = "") {
  if (condition) {
    passed += 1;
    console.log(`  PASS  ${label}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

function section(title) {
  console.log(`\n${title}`);
}

(async () => {
  section("backend: /api/llm/chat forwards tools only when tool-calling is live");
  const serve = fs.readFileSync(servePath, "utf8");
  check(
    "serve.cjs gates tools on llmSettings.toolCalling",
    /llmSettings\.toolCalling === true && Array\.isArray\(body\.tools\) && body\.tools\.length > 0/.test(serve),
  );
  check(
    "serve.cjs forwards the tools array",
    /tools: body\.tools,/.test(serve),
  );
  check(
    "serve.cjs forwards tool_choice when present",
    /body\.tool_choice \? \{ tool_choice: body\.tool_choice \}/.test(serve),
  );
  check(
    "serve.cjs keeps response_format only in the non-tools branch (mutually exclusive)",
    /llmSettings\.toolCalling === true[\s\S]*?tools: body\.tools,[\s\S]*?: \{\s*\n\s*response_format: normalizeLlmResponseFormatCandidate/.test(serve),
  );
  check(
    "toolCalling is published on /api/llm/status via settings",
    /settings: llmSettings,/.test(serve) && /toolCalling: llmSettings\.toolCalling === true/.test(serve),
  );
  check(
    "serve.cjs exposes a chat-scoped check-plan endpoint (lists detected command ids)",
    /if \(req\.url === "\/api\/chat\/folder\/check\/plan" && req\.method === "POST"\)/.test(serve)
      && /const plan = await detectProjectCommands\(root\);/.test(serve),
  );

  section("frontend: streamChatWithLlm sends tools and collects tool_calls");
  const api = fs.readFileSync(apiPath, "utf8");
  check(
    "api.js sends tools from options",
    /tools: options\.tools,/.test(api),
  );
  check(
    "api.js sends tool_choice from options",
    /tool_choice: options\.tool_choice,/.test(api),
  );
  check(
    "api.js accumulates tool_calls deltas",
    /if \(Array\.isArray\(choice\?\.delta\?\.tool_calls\)\) toolCalls = mergeToolCalls\(toolCalls, choice\.delta\.tool_calls\);/.test(api),
  );
  check(
    "api.js also reads message.tool_calls (non-stream fallback)",
    /if \(Array\.isArray\(choice\?\.message\?\.tool_calls\)\) toolCalls = mergeToolCalls\(toolCalls, choice\.message\.tool_calls\);/.test(api),
  );
  check(
    "api.js returns toolCalls",
    /return \{ content, reasoningContent, usage, timings, finishReason, webSources, toolCalls \};/.test(api),
  );
  check(
    "api.js mergeToolCalls reassembles by index",
    /const mergeToolCalls = \(acc, deltas\)/.test(api) && /existing\.function\.arguments = \(existing\.function\.arguments \|\| ""\) \+ delta\.function\.arguments;/.test(api),
  );
  check(
    "api.js treats a tool-call-only stream as a valid (non-empty) response",
    /if \(!content && !reasoningContent && toolCalls\.length === 0\) throw/.test(api),
  );

  section("frontend: TextChat builds tools, maps tool_calls, dispatches them");
  const chat = fs.readFileSync(chatPath, "utf8");
  check(
    "TextChat imports buildChatFolderTools",
    /import \{ buildChatFolderTools \} from "\.\.\/lib\/agent-tools\.mjs";/.test(chat),
  );
  check(
    "TextChat reads toolCalling from llm status",
    /llmStatus\?\.settings\?\.toolCalling === true/.test(chat),
  );
  check(
    "TextChat sends the folder tool schemas",
    /tools: folderTools\.length > 0 \? folderTools : undefined,/.test(chat),
  );
  check(
    "TextChat sets tool_choice auto",
    /tool_choice: folderTools\.length > 0 \? "auto" : undefined,/.test(chat),
  );
  check(
    "TextChat only enables Path B in folder chats, never Work mode",
    /const folderChatActive = assistantMode !== "work" && chatFolders\.length > 0;/.test(chat),
  );
  check(
    "TextChat converts tool_calls into executor actions",
    /function toolCallToAction\(call\)/.test(chat) && /const fn = call\?\.function \|\| \{\};/.test(chat),
  );
  check(
    "TextChat maps streamed tool_calls to nativeActions",
    /response\.toolCalls\.map\(toolCallToAction\)/.test(chat),
  );
  check(
    "TextChat dispatches native actions through the existing chat executor",
    /nativeActions\.length > 0 \? \[\] : parseWorkActions\(processed\.content\)\)\]/.test(chat)
      && /: await executeChatFolderActions\(workActions\);/.test(chat),
  );
  check(
    "TextChat surfaces a notice when tool calls are dropped at the round cap (no silent drop)",
    /else if \(workActions\.length > 0 && agentRound >= MAX_WORK_AGENT_ROUNDS\)/.test(chat)
      && /hit its round limit \(/.test(chat)
      && /were not run/.test(chat),
  );
  check(
    "TextChat shows which tools the agent called before the results",
    /function summariseCalls\(actions\)/.test(chat)
      && /const callSummary = summariseCalls\(workActions\)/.test(chat)
      && /Folder tools called: \$\{callSummary\}/.test(chat)
      && /Work tools called: \$\{callSummary\}/.test(chat),
  );
  check(
    "TextChat caps native tool calls per round to match Path A's eight-call cap",
    /const MAX_TOOL_CALLS_PER_ROUND = 8;/.test(chat)
      && /const nativeActions = allNativeActions\.slice\(0, MAX_TOOL_CALLS_PER_ROUND\);/.test(chat)
      && /droppedNativeCalls/.test(chat),
  );
  check(
    "the chat executor renders tool results as readable blocks, not a JSON dump",
    /function formatChatToolResults\(results\)/.test(chat)
      && /return capChatToolResults\(formatChatToolResults\(results\), MAX_WORK_TOOL_RESULT_CHARS\);/.test(chat),
  );
  check(
    "the chat executor never returns a raw JSON workToolResults blob",
    (() => {
      // Scope to executeChatFolderActions so the Work executor's allowed
      // JSON return (a different, out-of-scope code path) does not trip it.
      const chatExec = chat.slice(
        chat.indexOf("const executeChatFolderActions = async (actions) => {"),
        chat.indexOf("const sendMessage = async")
      );
      return /function formatChatToolResults\(results\)/.test(chat)
        && /return capChatToolResults\(formatChatToolResults\(\[\{ tool: "write_file"/.test(chat)
        && !/return JSON\.stringify\(\{ workToolResults/.test(chatExec);
    })(),
  );
  check(
    "readable tool-result blocks carry a per-call target (query/name/command)",
    /const target = r\.target \|\| r\.path \|\| r\.command \|\| r\.commandId/.test(chat)
      && /const resultTarget = tool === "terminal"/.test(chat)
      && /target: String\(resultTarget \|\| ""\)/.test(chat),
  );
  check(
    "the chat executor reads search hits (data.results), not just data.result",
    /data\.directory \|\| data\.file \|\| data\.results \|\| data\.result/.test(chat),
  );
  check(
    "readable tool-result output is capped at a block boundary with a truncation note",
    /function capChatToolResults\(text, maxChars\)/.test(chat)
      && /return capChatToolResults\(formatChatToolResults\(results\), MAX_WORK_TOOL_RESULT_CHARS\);/.test(chat)
      && /more tool results truncated to stay within the message limit/.test(chat),
  );
  check(
    "readable blocks render each tool's result as text, not a JSON envelope",
    /const renderToolDetail = \(tool, value\) => \{/.test(chat)
      && /typeof value\.content === "string"/.test(chat)
      && /typeof value\.map === "string"/.test(chat)
      && /Array\.isArray\(value\.entries\)/.test(chat)
      && /hit\.file/.test(chat),
  );
  check(
    "readable rendering keeps the symbol signature and flags truncated files",
    /def\?\.signature\]/.test(chat)
      && /file content was truncated by the server/.test(chat),
  );
  check(
    "the chat dispatch tells the model how to treat a failed tool result",
    /A result marked "failed" means that call did not run or was refused/.test(chat)
      && /do not repeat the exact same call/.test(chat),
  );
  check(
    "a timed-out run_check/terminal renders a clear timeout status",
    /value\.timedOut/.test(chat)
      && /"timed out"/.test(chat)
      && /killed after/.test(chat),
  );
  check(
    "the chat folder path is told its tool-round budget like Work Mode",
    /\(assistantMode === "work" \|\| chatFolders\.length > 0\)/.test(chat)
      && /This run is on tool round \$\{agentRound\} of \$\{MAX_WORK_AGENT_ROUNDS\}/.test(chat),
  );
  check(
    "repo_map shows entry points and read_outline shows file metadata",
    /Entry points: \$\{value\.entryPoints\.join/.test(chat)
      && /value\.lines \? `\$\{value\.lines\} lines`/.test(chat),
  );
  check(
    "read_outline symbols show their signature",
    /symbol\?\.signature/.test(chat) && /symbol\.signature/.test(chat),
  );
  check(
    "outlineFile reports when the symbol/import lists are truncated",
    /symbolsTruncated: symbols\.length > OUTLINE_SYMBOL_LIMIT/.test(fs.readFileSync(repoIndexPath, "utf8"))
      && /importsTruncated: imports\.length > 40/.test(fs.readFileSync(repoIndexPath, "utf8")),
  );
  check(
    "read_outline flags a truncated symbol/import list",
    /value\.symbolsTruncated/.test(chat) && /value\.importsTruncated/.test(chat),
  );
  check(
    "repo_map shows its summary and flags a truncated map",
    /value\.summary/.test(chat) && /value\.truncated/.test(chat),
  );
  check(
    "a search that hits its limit tells the model more matches may exist",
    /count: found\.count,/.test(serve)
      && /limitReached: found\.limitReached,/.test(serve)
      && /const resultValue = tool === "search_code"/.test(chat)
      && /the search limit was reached, so more may exist/.test(chat),
  );
  check(
    "a search always shows how many matches it found",
    /const countNote = !Array\.isArray\(value\) && typeof value\.count === "number"/.test(chat)
      && /match\(es\)/.test(chat),
  );
  check(
    "a search reports how many files were searched",
    /filesIndexed: data\.filesIndexed/.test(chat) && /searched \$\{value\.filesIndexed\} file\(s\)/.test(chat),
  );
  check(
    "a patch result shows the net line change (linesBefore -> linesAfter)",
    /value\.linesBefore != null && value\.linesAfter != null/.test(chat)
      && /\$\{value\.linesBefore\} -> \$\{value\.linesAfter\} lines/.test(chat),
  );
  check(
    "a write/patch result shows the new modification time",
    /value\.modifiedAt \? `, modified \$\{value\.modifiedAt\}`/.test(chat),
  );
  check(
    "a write_file result shows the line count",
    /lines: body\.split/.test(fs.readFileSync(fileManagerPath, "utf8"))
      && /value\.lines != null/.test(chat),
  );
  check(
    "a signal-killed check shows the signal and the duration is surfaced",
    /killed by \$\{value\.signal\}/.test(chat)
      && /value\.durationMs != null/.test(chat),
  );
  check(
    "a failed check shows the server's extracted failure signals",
    /value\.failureSignals/.test(chat) && /failures:/.test(chat),
  );
  check(
    "a check/terminal result flags when the server truncated the output",
    /value\.truncated/.test(chat) && /output truncated by the server/.test(chat),
  );
  check(
    "a check/terminal result shows the resolved command that ran",
    /value\.command/.test(chat) && /\$\{value\.command\}: /.test(chat),
  );
  check(
    "the executor's no-path check includes list_directory (its path is optional)",
    /\["terminal", "run_check", "search_code", "repo_map", "find_symbol", "list_directory"\]\.includes\(tool\)/.test(chat),
  );
  check(
    "list_directory shows the entry count and directory breakdown",
    /value\.entries\.length/.test(chat) && /dirs/.test(chat) && /entr/.test(chat),
  );
  check(
    "list_directory shows each entry's full path, not just its name",
    /entry\?\.path \?\? entry\?\.name/.test(chat),
  );
  check(
    "read_file shows the document source format when present",
    /value\.sourceFormat/.test(chat) && /sourceFormat\} document/.test(chat),
  );
  check(
    "read_file flags a read-only document so the model does not edit it as text",
    /value\.readOnly/.test(chat) && /read-only/.test(chat),
  );
  check(
    "read_file shows the file's modification time when present",
    /value\.modifiedAt/.test(chat) && /modified \$\{value\.modifiedAt\}/.test(chat),
  );
  check(
    "read_file shows the line count in its meta line",
    /const lineCount = value\.content\.split/.test(chat) && /line\$\{lineCount === 1/.test(chat),
  );
  check(
    "find_symbol flags when only partial matches were found",
    /value\.exactMatch === false/.test(chat) && /no exact match; showing partial matches/.test(chat),
  );
  check(
    "find_symbol says no matches found when there are none at all",
    /no matches found/.test(chat) && /!hasDefinitions && !hasUsages/.test(chat),
  );
  check(
    "find_symbol flags when its definition or usage list was truncated",
    /definitionsTruncated: allDefinitions\.length > cappedLimit/.test(fs.readFileSync(repoIndexPath, "utf8"))
      && /usagesTruncated: usageResults\.results\.length > cappedLimit/.test(fs.readFileSync(repoIndexPath, "utf8"))
      && /value\.definitionsTruncated/.test(chat)
      && /value\.usagesTruncated/.test(chat),
  );
  check(
    "a timed-out terminal command shows the server's recovery hint",
    /value\.hint/.test(chat) && /note \+=/.test(chat) && /value\.hint/.test(chat),
  );
  check(
    "TextChat falls back to Path A text parsing when tool-calling is off",
    /nativeToolCalling && chatFolderTools && Array\.isArray\(response\?\.toolCalls\)/.test(chat),
  );

  section("prompt coherence: the folder prompt describes the protocol actually in use");
  const chatIdx = (needle) => chat.indexOf(needle);
  check(
    "the tool-calling flag is decided before the folder prompt is built",
    chatIdx("folderToolCalling = llmStatus?.settings?.toolCalling === true") !== -1
      && chatIdx("folderToolCalling = llmStatus?.settings?.toolCalling === true") < chatIdx("let chatFolderContext"),
  );
  check(
    "folder-context line tells the model to call tools directly when tool-calling is on",
    chat.includes("by calling the tools provided to you: read_file, list_directory"),
  );
  check(
    "folder-context line keeps the fenced-block instruction as the Path A branch",
    /folderToolCalling[\s\S]*?by calling the tools provided to you[\s\S]*?: `\[You may read, search, edit and run commands inside these folders by emitting one fenced/.test(chat),
  );
  check(
    "system-prompt folder instruction says to call tools directly when tool-calling is on",
    chat.includes("Call the tools provided to you directly — there is no need to write JSON blocks."),
  );
  check(
    "system-prompt folder instruction keeps the fenced-block JSON instruction as the Path A branch",
    /folderToolCalling[\s\S]*?Call the tools provided to you directly[\s\S]*?: "You can work on those files directly[\s\S]*?emit one fenced ```luke-actions JSON block/.test(chat),
  );
  check(
    "the tools decision reuses the flag (no second llm status fetch in that block)",
    /const nativeToolCalling = folderToolCalling;/.test(chat)
      && !/const nativeToolCalling = folderToolCalling;[\s\S]*?getLlmStatus\(\)/.test(chat),
  );
  check(
    "Work Mode keeps its own fenced-block protocol, untouched by Path B",
    /Tools — emit ONE fenced ```luke-actions block containing/.test(chat),
  );
  check(
    "TextChat fetches the chat folder check plan and hands the model the real command ids",
    /\/api\/chat\/folder\/check\/plan/.test(chat)
      && /Verification commands available in this folder:/.test(chat),
  );
  check(
    "the chat folder context carries the check-plan line",
    /chatFolderContext = \[folderSections\.join\("\\n\\n"\)\.slice\(0, MAX_DOCUMENT_CONTEXT_CHARS\), permissionLine, checkPlanLine\]/.test(chat),
  );
  check(
    "the Path A fallback no longer hardcodes the wrong run_check ids",
    !/commandId":"test"\|"lint"\|"build"/.test(chat)
      && /commandId":"<one of the ids listed as available>"/.test(chat),
  );

  section("tool schemas: agent-tools.mjs builds the folder tool set");
  const toolsMod = await import(`file://${toolsPath}`);
  const readOnly = toolsMod.buildChatFolderTools({ canWrite: false });
  const writable = toolsMod.buildChatFolderTools({ canWrite: true });
  const names = (set) => set.map((t) => t.function.name);
  const readNames = ["list_directory", "read_file", "search_code", "repo_map", "find_symbol", "read_outline", "review_diff"];
  const writeNames = ["write_file", "apply_patch", "create_file", "run_check", "terminal", "update_tasks"];

  check("buildChatFolderTools is exported", typeof toolsMod.buildChatFolderTools === "function");
  check(
    "read-only folder advertises exactly the read tools",
    JSON.stringify(names(readOnly)) === JSON.stringify(readNames),
    `got ${JSON.stringify(names(readOnly))}`,
  );
  check(
    "writable folder advertises read tools plus the write/execute tools",
    JSON.stringify(names(writable)) === JSON.stringify([...readNames, ...writeNames]),
    `got ${JSON.stringify(names(writable))}`,
  );
  check(
    "every tool is a function-calling schema",
    readOnly.every((t) => t.type === "function" && t.function?.name && t.function?.parameters?.type === "object"),
  );
  check(
    "write_file requires path and content",
    writable.find((t) => t.function.name === "write_file").function.parameters.properties.path?.required === true
      && writable.find((t) => t.function.name === "write_file").function.parameters.properties.content?.required === true,
  );
  check(
    "list_directory's path is optional (omit to list the root)",
    readOnly.find((t) => t.function.name === "list_directory").function.parameters.properties.path?.required !== true,
  );

  const applyPatch = writable.find((t) => t.function.name === "apply_patch");
  const editProps = applyPatch?.function?.parameters?.properties?.edits?.items?.properties || {};
  const editOps = editProps.op?.enum || [];
  check(
    "apply_patch advertises every op the server applies",
    ["set", "replace", "delete", "insert_after", "insert_before", "append", "prepend"].every((op) => editOps.includes(op)),
    `got ${JSON.stringify(editOps)}`,
  );
  check(
    "apply_patch edits carry the fields each op needs",
    ["old", "new", "content", "text", "anchor", "count"].every((field) => field in editProps),
    `got ${JSON.stringify(Object.keys(editProps))}`,
  );

  const runCheck = writable.find((t) => t.function.name === "run_check");
  const commandIdSchema = runCheck?.function?.parameters?.properties?.commandId || {};
  check(
    "run_check commandId is a free string (not the wrong test/lint/build enum)",
    !Array.isArray(commandIdSchema.enum)
      && /Verification commands available/.test(String(commandIdSchema.description || "")),
  );

  section("repo_map: omitting the limit must not blank the map");

  // Both executors send `Number(action.limit) || 0`, so a model that omits the
  // limit (the prompt's own example is a bare `{"tool":"repo_map"}`) hands the
  // server 0. A bare `limit = MAX_MAP_CHARS` default only covers `undefined`,
  // so 0 used to truncate the entire map and the agent's first step returned
  // nothing. A non-positive or non-finite limit must fall back to the default.
  const repoIndexMod = require(repoIndexPath);
  const chatsExec = fs.readFileSync(chatPath, "utf8");
  // The baseline is the map with no limit at all — the behaviour a model that
  // omits the field is entitled to. Comparing against it keeps the check honest
  // whether or not this repo's map happens to fit inside the default budget.
  const baseline = await repoIndexMod.repoMap(root);
  check(
    "repo_map with no limit returns a non-empty map",
    typeof baseline.map === "string" && baseline.map.length > 0,
    `map length ${baseline.map.length}`,
  );
  const omitLimit = await repoIndexMod.repoMap(root, { limit: 0 });
  check(
    "repo_map with limit 0 returns the same map as omitting the limit",
    omitLimit.map === baseline.map && omitLimit.truncated === baseline.truncated,
    `map length ${omitLimit.map.length}, truncated ${omitLimit.truncated}`,
  );
  for (const [label, value] of [["NaN", NaN], ["-5", -5], ["null", null]]) {
    const odd = await repoIndexMod.repoMap(root, { limit: value });
    check(
      `repo_map with a ${label} limit falls back to the default`,
      odd.map === baseline.map && odd.truncated === baseline.truncated,
      `map length ${odd.map.length}`,
    );
  }
  const explicitLimit = await repoIndexMod.repoMap(root, { limit: 500 });
  check(
    "repo_map still honours an explicit positive limit",
    explicitLimit.map === baseline.map.slice(0, 500) && explicitLimit.map.length <= 500,
    `map length ${explicitLimit.map.length}`,
  );
  check(
    "repo_map's limit is described as characters, not entries",
    /Maximum characters of the map/.test(String(
      (writable.find((t) => t.function.name === "repo_map")?.function?.parameters?.properties?.limit?.description) || "",
    )),
  );
  check(
    "the executors still send a coerced numeric limit (the fixed input path)",
    /if \(tool === "repo_map"\) return \{ \.\.\.base, limit: Number\(action\.limit\) \|\| 0 \};/.test(chatsExec),
  );

  section("the approval prompt says a chat edit cannot be undone from here");

  // /api/work/run/{begin,review,revert} all call assertNotChatScope, so a chat
  // folder's edits never join a shadow backup. Work Mode's "one click undoes the
  // lot" is not true here, and the confirmation said nothing about it: the user
  // was told what the call would do, not that there is no way back.
  const riskSrc = fs.readFileSync(chatPath, "utf8");
  check(
    "the chat executors have a risk line for state-changing calls",
    /function chatEditRiskLine\(tool\)/.test(riskSrc),
  );
  check(
    "the risk line covers every tool that changes the folder",
    /\["write_file", "apply_patch", "create_file", "terminal"\]\.includes\(tool\)/.test(riskSrc),
  );
  check(
    "the risk line names the missing backup and how to reverse the change",
    /cannot be undone from here/.test(riskSrc) && /no run backup/.test(riskSrc),
  );
  check(
    "both confirmations include it",
    (riskSrc.match(/\$\{chatEditRiskLine\(tool\)\}/g) || []).length === 2,
  );

  // And the reason it is true: chat scope is refused by the run endpoints.
  const grantsMod = require(path.join(root, "scripts", "server", "work-folder-grants.cjs"));
  let chatScopeRefused = null;
  try { grantsMod.assertNotChatScope("chat:conversation-1"); } catch (error) { chatScopeRefused = error?.statusCode ?? null; }
  check("a chat-scoped project is refused a Work run (403)", chatScopeRefused === 403, `status ${chatScopeRefused}`);
  let projectAllowed = true;
  try { grantsMod.assertNotChatScope("project-1"); } catch { projectAllowed = false; }
  check("a Work project is not refused", projectAllowed);

  section("an outline says how far it got, and a map counts what it hid");

  // read_outline stops at 120 symbols. On a 32,000-line file that list ended at
  // line 2,763 — 9% of the file — while `symbolsTruncated: true` said only
  // "truncated". A model reading a skeleton assumes the skeleton is the file.
  const outlineSrc = fs.readFileSync(repoIndexPath, "utf8");
  check(
    "the outline reports how many symbols it showed and where it stopped",
    /symbolsShown: shown\.length,/.test(outlineSrc)
      && /symbolsLastLine: lastLine,/.test(outlineSrc)
      && /symbolsNextLine: symbols\.length > OUTLINE_SYMBOL_LIMIT/.test(outlineSrc),
  );
  const bigOutline = await require(repoIndexPath).outlineFile(root, "scripts/server/serve.cjs");
  check(
    "a real outline of a big file carries its coverage",
    typeof bigOutline.symbolsShown === "number"
      && typeof bigOutline.symbolsTotal === "number"
      && typeof bigOutline.symbolsLastLine === "number",
    JSON.stringify({ shown: bigOutline.symbolsShown, total: bigOutline.symbolsTotal, last: bigOutline.symbolsLastLine }),
  );
  check(
    "that outline genuinely stops well before the end of the file",
    bigOutline.symbolsTruncated === true
      && bigOutline.symbolsTotal > bigOutline.symbolsShown
      && bigOutline.symbolsLastLine < bigOutline.lines,
    `${bigOutline.symbolsShown}/${bigOutline.symbolsTotal} symbols, line ${bigOutline.symbolsLastLine} of ${bigOutline.lines}`,
  );

  // repo_map elides names past a per-directory cap and reported truncated:false.
  const mapSrc = fs.readFileSync(repoIndexPath, "utf8");
  check(
    "the repo map counts the files its per-directory cap hides",
    /let filesHiddenByDirectoryCap = 0;/.test(mapSrc)
      && /filesHiddenByDirectoryCap \+= hidden;/.test(mapSrc)
      && /truncated: index\.truncated \|\| shortened \|\| filesHiddenByDirectoryCap > 0,/.test(mapSrc),
  );
  const bigMap = await require(repoIndexPath).repoMap(root, { limit: 1_000_000 });
  check(
    "a map that hid files is not reported as complete",
    bigMap.filesHiddenByDirectoryCap > 0 ? bigMap.truncated === true : true,
    `hidden ${bigMap.filesHiddenByDirectoryCap}, truncated ${bigMap.truncated}`,
  );

  const coverageRender = fs.readFileSync(chatPath, "utf8");
  check(
    "the outline renderer says which line the list stops at",
    /this list stops at line \$\{value\.symbolsLastLine\}/.test(coverageRender),
  );
  check(
    "the outline renderer points at the next symbol and warns against assuming",
    /The next symbol is at line/.test(coverageRender) && /Do not assume the file ends there/.test(coverageRender),
  );
  check(
    "the repo map renderer names how many files the directory cap hid",
    /filesHiddenByDirectoryCap/.test(coverageRender) && /hidden by the per-directory cap/.test(coverageRender),
  );

  section("a symbol search says when it could not see a whole file");

  // The repo index skips any file over MAX_INDEX_FILE_BYTES when it gathers
  // symbols, and said nothing about it. serve.cjs is 894 KB against a 512 KB
  // cap in this very checkout, so `find_symbol` could report "no matches found"
  // about a symbol that is defined there — a confident false negative.
  const repoIndexSrc = fs.readFileSync(repoIndexPath, "utf8");
  check(
    "the index counts code files it skipped for size",
    /let oversizedCodeFiles = 0;/.test(repoIndexSrc)
      && /oversizedCodeFiles \+= 1;/.test(repoIndexSrc)
      && /oversizedCodeFiles,/.test(repoIndexSrc),
  );
  check(
    "findSymbol reports the coverage it had",
    /filesIndexed: index\.filesIndexed,/.test(repoIndexSrc)
      && /filesSkippedTooLarge: index\.oversizedCodeFiles,/.test(repoIndexSrc)
      && /indexTruncated: index\.truncated === true,/.test(repoIndexSrc),
  );
  check(
    "the content search reports the coverage it had too",
    /filesSkippedTooLarge,\n    indexTruncated: index\.truncated === true,/.test(repoIndexSrc)
      || /filesSkippedTooLarge: index/.test(repoIndexSrc),
  );

  const repoIndexForCoverage = require(repoIndexPath);
  const realSymbol = await repoIndexForCoverage.findSymbol(root, { name: "grantChatFolder" });
  check(
    "a real symbol search carries filesIndexed and filesSkippedTooLarge",
    typeof realSymbol.filesIndexed === "number"
      && typeof realSymbol.filesSkippedTooLarge === "number"
      && typeof realSymbol.indexTruncated === "boolean",
    JSON.stringify({ filesIndexed: realSymbol.filesIndexed, skipped: realSymbol.filesSkippedTooLarge }),
  );
  // The service file is over the cap, so the count must not be zero here — if it
  // ever is, this checkout is unlike the one the bug was found in and the
  // assertion below would be meaningless.
  const serveBytes = fs.statSync(servePath).size;
  if (serveBytes > 512 * 1024) {
    check(
      "the oversized file in this checkout is counted, not silently skipped",
      realSymbol.filesSkippedTooLarge > 0,
      `serve.cjs is ${serveBytes} bytes; skipped ${realSymbol.filesSkippedTooLarge}`,
    );
  } else {
    check("this checkout has no oversized source file (assertion skipped)", true);
  }

  // And the chat renderer must not let "no matches found" stand alone.
  const covSrc = fs.readFileSync(chatPath, "utf8");
  check(
    "find_symbol refuses to say no-match when the index was incomplete",
    /this is not a complete answer/.test(covSrc)
      && /so the symbol may exist there/.test(covSrc),
  );
  check(
    "find_symbol still flags an incomplete index when it did find something",
    /so more matches may exist/.test(covSrc),
  );
  check(
    "search_code warns when files were too large to index",
    /too large to index and were not searched/.test(covSrc)
      && /filesSkippedTooLarge/.test(covSrc),
  );
  check(
    "the chat search endpoint forwards the too-large count",
    /filesSkippedTooLarge: found\.filesSkippedTooLarge \?\? 0,/.test(fs.readFileSync(servePath, "utf8")),
  );

  section("a long directory listing says how much of it was cut");

  // A folder with hundreds of entries renders past the per-result budget and is
  // clipped. The count line still said "800 entries" and the page note only
  // reported characters, so the model could not tell that 659 of them were
  // missing — a file absent from the visible part looked like it did not exist.
  const listSrc = fs.readFileSync(chatPath, "utf8");
  check(
    "the listing budget is tied to the per-result budget, not a magic number",
    /const TOOL_RESULT_CHAR_BUDGET = 4000;/.test(listSrc)
      && /const DIR_LISTING_RENDER_BUDGET = TOOL_RESULT_CHAR_BUDGET/.test(listSrc),
  );

  // And the real server returns a predictable order, so "the first N" is the
  // same N files every time rather than whatever the filesystem happened to say.
  const sortRoot = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "chat-sort-"));
  for (const name of ["zebra.js", "Apple.js", "node10.js", "node9.js", "beta.js"]) {
    fs.writeFileSync(path.join(sortRoot, name), "x");
  }
  fs.mkdirSync(path.join(sortRoot, "src"));
  fs.mkdirSync(path.join(sortRoot, "assets"));
  const sortedListing = await require(fileManagerPath).listWorkDirectory({ root: sortRoot, directoryPath: "" });
  const order = sortedListing.entries.map((entry) => `${entry.isDirectory ? "d:" : "f:"}${entry.name}`);
  check(
    "a listing puts directories first, then names case-insensitively",
    JSON.stringify(order) === JSON.stringify(["d:assets", "d:src", "f:Apple.js", "f:beta.js", "f:node9.js", "f:node10.js", "f:zebra.js"]),
    JSON.stringify(order),
  );
  const repeatListing = await require(fileManagerPath).listWorkDirectory({ root: sortRoot, directoryPath: "" });
  check(
    "the listing order is stable across calls",
    JSON.stringify(repeatListing.entries) === JSON.stringify(sortedListing.entries),
  );
  fs.rmSync(sortRoot, { recursive: true, force: true });

  // Render both a small and an oversized listing through the real formatter.
  const listFmtPath = path.join(require("node:os").tmpdir(), `chat-list-fmt-${process.pid}.mjs`);
  const lStart = listSrc.indexOf("function formatChatToolResults(results) {");
  const lEnd = listSrc.indexOf("function capChatToolResults(text, maxChars) {");
  fs.writeFileSync(listFmtPath, `const TOOL_RESULT_CHAR_BUDGET = 4000;\nconst DIR_LISTING_RENDER_BUDGET = TOOL_RESULT_CHAR_BUDGET - 400;\n${listSrc.slice(lStart, lEnd)}\nexport { formatChatToolResults };\n`);
  const { formatChatToolResults: fmtList } = await import(`file://${listFmtPath}`);
  fs.rmSync(listFmtPath, { force: true });
  const manyEntries = [];
  for (let index = 0; index < 800; index += 1) manyEntries.push({ name: `file_${index}.js`, path: `file_${index}.js`, isDirectory: false });
  const bigListing = fmtList([{ tool: "list_directory", ok: true, target: ".", result: { path: "", entries: manyEntries } }]);
  check(
    "an oversized listing says how many entries are shown and how many are not",
    /only the first \d+ of 800 entries are shown/.test(bigListing) && /more were cut for length/.test(bigListing),
  );
  check(
    "an oversized listing fits inside the per-result budget",
    bigListing.length <= 4000,
    `${bigListing.length} chars`,
  );
  const smallListing = fmtList([{ tool: "list_directory", ok: true, target: ".", result: { path: "", entries: [{ name: "a.js", path: "a.js", isDirectory: false }] } }]);
  check("a listing that fits carries no cut note", !/only the first/.test(smallListing));

  section("two attached folders: a call must say which one it means");

  // The prompt lists every attached folder's files, but the executor pinned
  // every call to the first writable folder. With two attached, both holding
  // `src/index.js`, a read the model aimed at the read-only folder silently
  // returned the other folder's file. The call has to name its folder instead.
  const multiSrc = fs.readFileSync(chatPath, "utf8");
  check(
    "a call can name its folder",
    /const folderFor = \(action\) => \{/.test(multiSrc) && /action\?\.folder \?\? action\?\.root/.test(multiSrc),
  );
  check(
    "folder resolution is per call, not once for the whole round",
    /const chosen = chatFolders\.length > 1 \? folderFor\(action\) : folder;/.test(multiSrc),
  );
  check(
    "an unnamed folder with more than one attached is refused, not guessed",
    /so this call has to say which one it means/.test(multiSrc),
  );
  check(
    "a folder that is not attached is reported as such",
    /is not an attached folder/.test(multiSrc),
  );
  check(
    "the remembered file version is keyed by the folder the call chose",
    /versionKey\(activeFolder\.root, filePath\)/.test(multiSrc)
      && !/readState\.get\(versionKey\(filePath\)\)/.test(multiSrc),
  );
  check(
    "the prompt tells the model to name its folder when several are attached",
    /every tool call must say which one it means/.test(multiSrc),
  );

  // The schema has to advertise the field, or a native call cannot carry it.
  const writableForFolder = toolsMod.buildChatFolderTools({ canWrite: true });
  const folderTools = writableForFolder
    .filter((t) => t.function.parameters.properties.folder)
    .map((t) => t.function.name);
  check(
    "every filesystem tool advertises the folder parameter",
    ["list_directory", "read_file", "search_code", "repo_map", "find_symbol", "read_outline",
      "review_diff", "write_file", "apply_patch", "create_file", "run_check", "terminal"]
      .every((name) => folderTools.includes(name)),
    `got ${JSON.stringify(folderTools)}`,
  );
  check(
    "update_tasks does not ask for a folder (it touches no filesystem)",
    !folderTools.includes("update_tasks"),
  );
  check(
    "the folder parameter is declared once per tool, not leaked into a nested object",
    writableForFolder.every((t) => (JSON.stringify(t.function.parameters.properties).match(/"folder"/g) || []).length <= 1),
  );

  section("a write is checked against the version the model actually read");

  // The server has always refused a write whose `expectedModifiedAt` is stale
  // (409, "modified by another writer"), but nothing sent the value, so the
  // guard could never fire. The chat executor now remembers each file's
  // modification time when it reads it and sends it on the next write or patch.
  const chatWired = fs.readFileSync(chatPath, "utf8");
  check(
    "the executor remembers the version of every file it reads",
    /const readState = readStateRef\.current/.test(chatWired)
      && /readState\.set\(versionKey\(activeFolder\.root, filePath\), data\.file\.modifiedAt\)/.test(chatWired),
  );
  check(
    "a write_file carries the remembered version",
    /if \(tool === "write_file"\) return \{ \.\.\.base, path: filePath, content: String\(action\.content \?\? ""\), approvalGranted: true, expectedModifiedAt: readState\.get\(versionKey\(activeFolder\.root, filePath\)\) \};/.test(chatWired),
  );
  check(
    "an apply_patch carries the remembered version too",
    /if \(tool === "apply_patch"\) return \{ \.\.\.base, path: filePath, edits: [^}]*expectedModifiedAt: readState\.get\(versionKey\(activeFolder\.root, filePath\)\) \};/.test(chatWired),
  );
  check(
    "the remembered version is keyed by folder as well as path",
    /const versionKey = \(rootValue, value\) => `\$\{rootValue\}/.test(chatWired),
  );
  check(
    "a write updates the remembered version so a second edit in the round is checked",
    /if \(nextModified\) readState\.set\(versionKey\(activeFolder\.root, filePath\), nextModified\)/.test(chatWired),
  );
  check(
    "the model is told what a modified-by-another-writer refusal means",
    /If a write says the file was modified by another writer, the file changed since you read it/.test(chatWired),
  );

  // And the server contract those calls rely on actually holds.
  const fileManagerLocal = require(fileManagerPath);
  const versionRoot = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "chat-version-"));
  const versionFile = path.join(versionRoot, "v.js");
  fs.writeFileSync(versionFile, "const x = 1;\n");
  const firstRead = await fileManagerLocal.readWorkFile({ root: versionRoot, filePath: "v.js" });
  let matchedWrite = false;
  try {
    const saved = await fileManagerLocal.writeWorkFile({ root: versionRoot, filePath: "v.js", content: "const x = 2;\n", approvalGranted: true, expectedModifiedAt: firstRead.modifiedAt });
    matchedWrite = saved.saved === true;
  } catch { matchedWrite = false; }
  check("a write at the version the model read is accepted", matchedWrite);
  // A rewrite in the same millisecond keeps the same mtime, so the change has to
  // be old enough to be visible — otherwise this check is flaky, not the server.
  fs.writeFileSync(versionFile, "const x = 99; // changed underneath\n");
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(versionFile, future, future);
  let staleStatus = null;
  try {
    await fileManagerLocal.writeWorkFile({ root: versionRoot, filePath: "v.js", content: "const x = 2;\n", approvalGranted: true, expectedModifiedAt: firstRead.modifiedAt });
  } catch (error) { staleStatus = error?.statusCode ?? null; }
  check("a write at a stale version is refused with 409", staleStatus === 409, `status ${staleStatus}`);
  fs.rmSync(versionRoot, { recursive: true, force: true });

  section("a clipped read is labelled a prefix, not the whole file");

  // A read_file result is cut at 4000 characters, which for any real file is a
  // prefix. A model that then writes that text back — the obvious "edit this
  // file" move — silently replaces the whole file with the part it could see.
  // The cut has to say so, and say not to.
  const fmtSrc = fs.readFileSync(chatPath, "utf8");
  const fStart = fmtSrc.indexOf("function formatChatToolResults(results) {");
  const fEnd = fmtSrc.indexOf("function capChatToolResults(text, maxChars) {");
  check("TextChat has the result formatter", fStart !== -1 && fEnd > fStart);
  const fmtPath = path.join(require("node:os").tmpdir(), `chat-fmt-${process.pid}.mjs`);
  fs.writeFileSync(fmtPath, `const TOOL_RESULT_CHAR_BUDGET = 4000;\nconst DIR_LISTING_RENDER_BUDGET = TOOL_RESULT_CHAR_BUDGET - 400;\n${fmtSrc.slice(fStart, fEnd)}\nexport { formatChatToolResults };\n`);
  const { formatChatToolResults } = await import(`file://${fmtPath}`);
  fs.rmSync(fmtPath, { force: true });

  const bigLines = [];
  for (let index = 1; index <= 300; index += 1) bigLines.push(`const line${index} = ${index};`);
  const bigContent = bigLines.join("\n");
  const clipped = formatChatToolResults([{
    tool: "read_file",
    ok: true,
    target: "big.js",
    result: { content: bigContent, filePath: "big.js", size: bigContent.length },
  }]);
  check(
    "a clipped read names the file and says it is only a prefix",
    /this is a prefix of big\.js, not the whole file/.test(clipped),
  );
  check(
    "a clipped read tells the model not to write the text back",
    /Do NOT write this text back/.test(clipped),
  );
  check(
    "a clipped read points at apply_patch and read_outline instead",
    /apply_patch with an exact anchor/.test(clipped) && /read_outline/.test(clipped),
  );
  const smallRead = formatChatToolResults([{
    tool: "read_file",
    ok: true,
    target: "a.js",
    result: { content: "const a = 1;\n", filePath: "a.js", size: 13 },
  }]);
  check("a read that fits carries no prefix warning", !/prefix of/.test(smallRead));
  const clippedTerminal = formatChatToolResults([{
    tool: "terminal",
    ok: true,
    target: "ls",
    result: { command: "ls", exitCode: 0, output: "x".repeat(9000) },
  }]);
  check(
    "a clipped command output keeps the plain truncation note",
    /output truncated, \d+ more characters/.test(clippedTerminal),
  );

  section("Path A: the fenced-block parser survives what models write");

  // Path A is the fallback whenever tool-calling is off or the model answers in
  // prose. It matched ```luke-actions blocks with a lazy `[\s\S]*?`, so a
  // payload containing a nested ```js fence (i.e. writing a markdown file) was
  // cut at the inner fence and the whole action was dropped; and any messy JSON
  // was swallowed by a bare `catch {}`. Both ended with the turn doing nothing.
  const pathSrc = fs.readFileSync(chatPath, "utf8");
  const pStart = pathSrc.indexOf("function parseWorkActions(content) {");
  const pEnd = pathSrc.indexOf("\n/**", pathSrc.indexOf("function parseJsonLoosely(value) {"));
  check("TextChat has a candidate-body action parser", pStart !== -1 && pEnd > pStart);
  const workPath = path.join(require("node:os").tmpdir(), `chat-path-a-${process.pid}.mjs`);
  fs.writeFileSync(workPath, `${pathSrc.slice(pStart, pEnd)}\nexport { parseWorkActions };\n`);
  const { parseWorkActions } = await import(`file://${workPath}`);
  fs.rmSync(workPath, { force: true });

  const fence = "```luke-actions\n";
  const pathCases = [
    ["a clean block", `${fence}{"actions":[{"tool":"write_file","path":"a.js","content":"x"}]}\n\`\`\``, 1],
    ["a trailing comma", `${fence}{"actions":[{"tool":"read_file","path":"a.js"},]}\n\`\`\``, 1],
    ["single quotes", `${fence}{'actions':[{'tool':'read_file','path':'a.js'}]}\n\`\`\``, 1],
    ["prose around the object", `${fence}Here you go: {"actions":[{"tool":"read_file","path":"a.js"}]}\n\`\`\``, 1],
    ["a nested code fence in the content", `${fence}{"actions":[{"tool":"write_file","path":"a.md","content":"\`\`\`js\\ncode\\n\`\`\`"}]}\n\`\`\``, 1],
    ["a bare array", `${fence}[{"tool":"read_file","path":"a.js"}]\n\`\`\``, 1],
    ["no block at all", "just prose", 0],
    ["an empty batch", `${fence}{"actions":[]}\n\`\`\``, 0],
  ];
  for (const [label, text, want] of pathCases) {
    const got = parseWorkActions(text).length;
    check(`Path A parses ${label}`, got === want, `got ${got}, want ${want}`);
  }
  const nestedParsed = parseWorkActions(`${fence}{"actions":[{"tool":"write_file","path":"a.md","content":"\`\`\`js\\ncode\\n\`\`\`"}]}\n\`\`\``);
  check(
    "a nested fence survives intact inside the written content",
    nestedParsed[0]?.content === "```js\ncode\n```",
    JSON.stringify(nestedParsed[0]?.content),
  );
  const twoBlocks = `${fence}{"actions":[{"tool":"read_file","path":"a"}]}\n\`\`\`\nand\n${fence}{"actions":[{"tool":"read_file","path":"b"}]}\n\`\`\``;
  check("two fence blocks each contribute their actions", parseWorkActions(twoBlocks).length === 2);

  section("tool arguments: messy JSON is repaired, unreadable JSON is reported");

  // Small local models emit trailing commas, single quotes, fences, prose around
  // the object, and sometimes double-encode it. Every one of those used to parse
  // to `{}`, so `{"path":"a.js"}` arrived as a call with no path and the model was
  // told "a path is required" about a path it had just supplied.
  const chatsForArgs = fs.readFileSync(chatPath, "utf8");
  const argStart = chatsForArgs.indexOf("function parseToolArguments(raw) {");
  const argEnd = chatsForArgs.indexOf("\nfunction toolCallToAction(call) {");
  check("TextChat has a dedicated tool-argument parser", argStart !== -1 && argEnd > argStart);
  const argModulePath = path.join(require("node:os").tmpdir(), `chat-args-${process.pid}.mjs`);
  fs.writeFileSync(argModulePath, `${chatsForArgs.slice(argStart, argEnd)}\nexport { parseToolArguments };\n`);
  const { parseToolArguments } = await import(`file://${argModulePath}`);
  fs.rmSync(argModulePath, { force: true });

  const argCases = [
    ["a clean object", "{\"path\":\"a.js\"}", "a.js", null],
    ["a trailing comma", "{\"path\":\"a.js\",}", "a.js", null],
    ["single quotes", "{'path':'a.js'}", "a.js", null],
    ["a fenced block", "```json\n{\"path\":\"a.js\"}\n```", "a.js", null],
    ["prose around the object", "here: {\"path\":\"a.js\"} done", "a.js", null],
    ["a double-encoded string", JSON.stringify(JSON.stringify({ path: "a.js" })), "a.js", null],
    ["an array wrapper", "[{\"path\":\"a.js\"}]", "a.js", null],
  ];
  for (const [label, raw, want, wantError] of argCases) {
    const parsed = parseToolArguments(raw);
    check(
      `parses ${label}`,
      (parsed.args?.path ?? null) === want && parsed.error === wantError,
      JSON.stringify(parsed),
    );
  }
  const truncatedArgs = parseToolArguments("{\"path\":\"a.js\"");
  check(
    "truncated JSON is reported, not silently treated as no arguments",
    truncatedArgs.error !== null && Object.keys(truncatedArgs.args).length === 0,
    JSON.stringify(truncatedArgs),
  );
  check(
    "empty arguments stay a clean no-op, not an error",
    parseToolArguments("").error === null && parseToolArguments("   ").error === null,
  );
  check(
    "a malformed call is carried to the executor as argumentError",
    /argumentError: error/.test(chatsForArgs),
  );
  check(
    "both executors report a malformed call instead of a missing path",
    (chatsForArgs.match(/if \(action\.argumentError\) \{/g) || []).length === 2
      && /could not be read/.test(chatsForArgs),
  );

  section("write_file: a blank write must not wipe an existing file");

  // A truncated or malformed tool call arrives with no `content`, the executor
  // coerces it to "", and the write used to succeed — replacing a file that had
  // text with nothing and reporting `saved: true`. Both executors now refuse it
  // before asking for approval, and the server refuses it as a last resort.
  const fileManagerMod = require(fileManagerPath);
  const blankRoot = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "chat-blank-write-"));
  const blankFile = path.join(blankRoot, "keep.js");
  fs.writeFileSync(blankFile, "const important = 42;\n");
  const before = fs.readFileSync(blankFile, "utf8");
  for (const [label, content] of [["empty", ""], ["whitespace-only", "  \n\t\n "]]) {
    let refused = false;
    try {
      await fileManagerMod.writeWorkFile({ root: blankRoot, filePath: "keep.js", content, approvalGranted: true });
    } catch (error) {
      refused = error?.statusCode === 400;
    }
    check(`a write with ${label} content is refused when the file has text`, refused);
    check(`the ${label} write left the file untouched`, fs.readFileSync(blankFile, "utf8") === before);
  }
  let replaced = false;
  try {
    await fileManagerMod.writeWorkFile({ root: blankRoot, filePath: "keep.js", content: "const replaced = 1;\n", approvalGranted: true });
    replaced = fs.readFileSync(blankFile, "utf8") === "const replaced = 1;\n";
  } catch { replaced = false; }
  check("a real overwrite is still allowed", replaced);
  let emptied = false;
  try {
    await fileManagerMod.writeWorkFile({ root: blankRoot, filePath: "empty.txt", content: "", approvalGranted: true });
    emptied = true;
  } catch { emptied = false; }
  check("clearing a file that is already empty is still allowed", emptied);
  fs.rmSync(blankRoot, { recursive: true, force: true });

  check(
    "both chat executors refuse a blank write before asking to approve it",
    /function isBlankWrite/.test(fs.readFileSync(chatPath, "utf8"))
      && (fs.readFileSync(chatPath, "utf8").match(/if \(isBlankWrite\(tool, action\)\) \{/g) || []).length === 2,
  );

  section("search_code: hits are real file:line matches over all the code");

  // search_code advertises a regex content search, and the agent prompt tells
  // the model not to read a whole file to find one thing. The chat endpoint used
  // to answer with ranked 1400-character context chunks (scored blobs with
  // character offsets, no file/line), so the model had to read files anyway —
  // and the "0 matches" it now reports would be a lie whenever the index skipped
  // a directory. Both are fixed below and asserted here.
  const projectSearch = require(projectSearchPath);
  const chatsSrc = fs.readFileSync(chatPath, "utf8");
  const serveSrc = fs.readFileSync(servePath, "utf8");
  const projectSearchSrc = fs.readFileSync(projectSearchPath, "utf8");

  check(
    "the chat search index covers .cjs and .mjs source files",
    /"\.js", "\.jsx", "\.ts", "\.tsx", "\.mjs", "\.cjs"/.test(projectSearchSrc),
  );
  const foundSymbol = await projectSearch.searchProjectFiles({ root, query: "assertWorkFolderGrant", limit: 5 });
  check(
    "search returns literal file:line matches, not only chunks",
    Array.isArray(foundSymbol.matches) && foundSymbol.matches.length > 0
      && typeof foundSymbol.matches[0].file === "string"
      && typeof foundSymbol.matches[0].line === "number",
    `matches ${foundSymbol.matches?.length}`,
  );
  check(
    "every reported match line really contains the query",
    foundSymbol.matches.every((match) => {
      const line = (fs.readFileSync(path.join(root, match.file), "utf8").split("\n")[match.line - 1] || "");
      return line.toLowerCase().includes("assertworkfoldergrant");
    }),
    `checked ${foundSymbol.matches.length} line(s)`,
  );
  check(
    "search can find code in scripts/server (the Node backend is indexed)",
    foundSymbol.matches.some((match) => match.file.startsWith("scripts/server/")),
  );
  check(
    "search reports when the index stopped before covering the folder",
    typeof foundSymbol.filesTruncated === "boolean" && "filesTruncated" in foundSymbol,
  );
  check(
    "the chat search endpoint forwards the literal matches and the index cap",
    /matches: found\.matches,/.test(serveSrc) && /filesTruncated: found\.filesTruncated === true,/.test(serveSrc),
  );
  check(
    "the chat executor prefers matches over context chunks",
    /hits: Array\.isArray\(data\.matches\) \? data\.matches : data\.results/.test(chatsSrc),
  );
  check(
    "search_code renders a context chunk by file and span instead of raw JSON",
    chatsSrc.includes("if (hit && hit.path)")
      && chatsSrc.includes("${hit.path}${from}${to}"),
  );
  check(
    "search_code warns that an unindexed file cannot be ruled out",
    /value\.filesTruncated/.test(chatsSrc) && /partially indexed/.test(chatsSrc),
  );

  const listDir = readOnly.find((t) => t.function.name === "list_directory");
  check(
    "list_directory accepts an optional subfolder path",
    Boolean(listDir?.function?.parameters?.properties?.path),
  );

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})();
