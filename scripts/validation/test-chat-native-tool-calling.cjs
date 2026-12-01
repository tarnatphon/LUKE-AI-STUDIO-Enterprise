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
    "TextChat falls back to Path A text parsing when tool-calling is off",
    /nativeToolCalling && chatFolderTools && Array\.isArray\(response\?\.toolCalls\)/.test(chat),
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

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})();
