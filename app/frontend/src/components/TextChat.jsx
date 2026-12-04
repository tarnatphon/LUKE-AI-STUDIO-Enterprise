import React, { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import readXlsxFile from "read-excel-file/browser";
import { ArrowDown, ArrowUp, Bot, Brain, Check, ChevronLeft, ChevronRight, Copy, FolderPlus, GitBranch, Hand, ListChecks, LoaderCircle, PanelBottom, PanelRight, Pencil, RefreshCw, Search, Send, Settings2, ShieldAlert, ShieldCheck, Trash2, Square, History, Paperclip, X, ChevronDown, Globe2, Plus } from "lucide-react";
import WorkToolsPanel from "./WorkToolsPanel";
import WorkAgentPanel from "./WorkAgentPanel";
import WorkTerminalDock from "./WorkTerminalDock";
import WorkGithubPanel from "./WorkGithubPanel";
import ProjectMemoryPanel, { createWorkCheckpoint, getProjectMemory } from "./ProjectMemoryPanel";
import ModelArenaPanel from "./ModelArenaPanel";
import { expandJsonAnswer, looksLikeInstructionEcho, splitAnswerBlocks, terminalCommandLines } from "../lib/work-answer-blocks.mjs";
import { safeExternalUrl } from "../lib/safe-link.mjs";
import { isWorkReadyModel, recommendWorkModel } from "../lib/text-model-library.mjs";
import { buildChatFolderTools } from "../lib/agent-tools.mjs";
import {
  ZIP_MAX_BYTES,
  describeZipLimit,
  extractZipAttachment,
  isZipFile,
} from "../lib/zip-attachment.mjs";
import {
  getDownloadProgress,
  getSpeechStatus,
  getLlmStatus,
  listSpeechModels,
  listLlmModels,
  streamChatWithLlm,
  archiveChatMarkdown,
  appendChatHistory,
  readChatHistoryReference,
  startLlm,
  startSpeech,
  stopLlm,
  getTextProfiles,
  saveTextProfile,
  activateTextProfile,
  transcribeSpeech,
  getModelArenaPolicy,
  updateModelArenaPolicy,
  getModelArenaStatus,
  loadModelArenaModels,
  unloadAllModelArenaModels,
  stopModelArenaGeneration,
  submitModelArenaChoice,
  streamModelArena,
} from "../services/api";
import "./TextChat.css";

const processMessageContent = (rawText, apiReasoning = "", enableThinking = true) => {
  if (typeof rawText !== "string") {
    return { content: rawText, reasoning: apiReasoning || "" };
  }

  const cleanReasoningControlTags = (value) => String(value || "")
    .replace(/<\|channel\|>thought/g, "")
    .replace(/<\|channel\|>model/g, "")
    .replace(/<\|turn\|>model/g, "")
    .replace(/<\|im_start\|>model/g, "")
    .replace(/<\|think\|>|<\|thought\|>|<thinking>|<thought>/g, "")
    .replace(/<\|\/think\|>|<\|\/thought\|>|<\/thinking>|<\/thought>/g, "")
    .trim();

  const startTags = ["<|channel|>thought", "<|think|>", "<|thought|>", "<thinking>", "<thought>"];
  const endTags = ["<|channel|>model", "<|turn>model", "<|im_start|>model", "</thinking>", "</thought>", "<|/think|>", "<|/thought|>"];

  if (!enableThinking) {
    return { content: cleanReasoningControlTags(rawText), reasoning: "" };
  }

  let startIdx = -1;
  let matchedStartTag = "";

  for (const tag of startTags) {
    const idx = rawText.indexOf(tag);
    if (idx !== -1 && (startIdx === -1 || idx < startIdx)) {
      startIdx = idx;
      matchedStartTag = tag;
    }
  }

  if (startIdx === -1) {
    return { content: cleanReasoningControlTags(rawText), reasoning: "" };
  }

  let endIdx = -1;
  for (const tag of endTags) {
    const idx = rawText.indexOf(tag, startIdx + matchedStartTag.length);
    if (idx !== -1 && (endIdx === -1 || idx < endIdx)) {
      endIdx = idx;
    }
  }

  if (endIdx === -1) {
    const rawReasoning = rawText.substring(startIdx + matchedStartTag.length);
    return { content: "", reasoning: cleanReasoningControlTags(rawReasoning) };
  }

  const rawReasoning = rawText.substring(startIdx + matchedStartTag.length, endIdx);
  const rawContent = rawText.substring(endIdx);

  return {
    content: cleanReasoningControlTags(rawContent),
    reasoning: cleanReasoningControlTags(rawReasoning)
  };
};

const MAX_WORK_AGENT_ROUNDS = 6;
// Path A caps a round's tool calls at eight (parseWorkActions slices to 8).
// Native tool_calls get the same cap so a model that emits a runaway batch in
// one reply cannot dispatch an unbounded list of actions.
const MAX_TOOL_CALLS_PER_ROUND = 8;
// Once a turn is archived, the model keeps this many messages (about three
// exchanges) so it can still follow "do that again" without the whole
// transcript. Everything older is read back from the archive on demand.
//
// This is the one real cost of the design: an empty history prefills faster
// and it forgets. Six messages are enough to hold a thread, and anything
// longer belongs in the archive, not in every request. It is deliberately the
// same number the compaction config keeps (keepLastMessages).
const ARCHIVE_LIVE_MESSAGES = 6;
/** How long something has been going, in the units a load is measured in. */
// Below this, waiting again is cheaper than a multi-gigabyte copy, so no offer
// is made. Above it, the wait was long enough that the copy pays for itself on
// the second load.
const LOAD_WORTH_CACHING_MS = 60000;

const formatLoadDuration = (ms) => {
  const total = Math.max(0, Math.round(Number(ms || 0) / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes > 0 ? `${minutes}m ${String(seconds).padStart(2, "0")}s` : `${seconds}s`;
};

const MAX_WORK_TOOL_RESULT_CHARS = 24000;
// The per-result budget for rendered tool output (see formatChatToolResults).
// A directory listing is cut to leave room for its own count line and the note
// that says how much of it the model cannot see.
const TOOL_RESULT_CHAR_BUDGET = 4000;
const DIR_LISTING_RENDER_BUDGET = TOOL_RESULT_CHAR_BUDGET - 400;
/**
 * How many times a cut-off answer is carried on automatically. Two means an
 * answer can grow to three times the token cap before it stops and asks —
 * long enough to finish a file, short enough that a model stuck in a loop
 * cannot run away with the machine.
 */
const MAX_AUTO_CONTINUES = 2;

const MAX_ATTACHED_TEXT_CHARS = 2_000_000;
const MAX_ATTACHED_AUDIO_BYTES = 100 * 1024 * 1024;
const DOCUMENT_CHUNK_CHARS = 1400;
const DOCUMENT_CHUNK_OVERLAP = 250;
const MAX_DOCUMENT_CONTEXT_CHARS = 12000;

function tokenizeForRetrieval(value) {
  const words = String(value || "").toLocaleLowerCase().match(/[\p{L}\p{N}_-]{2,}/gu) || [];
  const tokens = new Set(words);
  for (const word of words) {
    if (word.length >= 5) for (let index = 0; index <= word.length - 3; index += 1) tokens.add(word.slice(index, index + 3));
  }
  return [...tokens];
}

function selectRelevantDocumentChunks(attachments, query) {
  const queryTokens = tokenizeForRetrieval(query);
  const chunks = [];
  for (const attachment of attachments) {
    const content = String(attachment.content || "");
    let start = 0;
    let chunkIndex = 0;
    while (start < content.length) {
      let end = Math.min(content.length, start + DOCUMENT_CHUNK_CHARS);
      if (end < content.length) {
        const boundary = Math.max(content.lastIndexOf("\n", end), content.lastIndexOf(" ", end));
        if (boundary > start + DOCUMENT_CHUNK_CHARS / 2) end = boundary;
      }
      const text = content.slice(start, end).trim();
      if (text) {
        const haystack = new Set(tokenizeForRetrieval(`${attachment.name} ${text}`));
        const score = queryTokens.reduce((total, token) => total + (haystack.has(token) ? (token.length >= 5 ? 4 : 1) : 0), 0);
        chunks.push({ attachment, text, chunkIndex, score });
      }
      if (end >= content.length) break;
      start = Math.max(start + 1, end - DOCUMENT_CHUNK_OVERLAP);
      chunkIndex += 1;
    }
  }
  const ranked = chunks.sort((a, b) => b.score - a.score || a.chunkIndex - b.chunkIndex);
  const selected = [];
  const selectedPerAttachment = new Map();
  let characters = 0;
  for (const chunk of ranked) {
    const attachmentCount = selectedPerAttachment.get(chunk.attachment.id) || 0;
    if (attachmentCount >= 3) continue;
    if (selected.length >= 8 || characters + chunk.text.length > MAX_DOCUMENT_CONTEXT_CHARS) continue;
    selected.push(chunk);
    selectedPerAttachment.set(chunk.attachment.id, attachmentCount + 1);
    characters += chunk.text.length;
  }
  return selected;
}

async function extractPdfText(file) {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  // A PDF that leans on the 14 standard fonts, or on a CJK/Thai encoding, sends
  // pdf.js looking for glyph data it does not ship in the bundle. Without a URL
  // it warns and substitutes glyphs, so the extracted text can come out wrong
  // for exactly the documents people attach. vite copies pdfjs-dist's
  // standard_fonts/ and cmaps/ to pdfjs/ beside index.html; everything stays on
  // this origin, because the app has to work with no network.
  const pdfData = new URL("pdfjs/", document.baseURI).href;
  const task = getDocument({
    data: new Uint8Array(await file.arrayBuffer()),
    disableWorker: true,
    standardFontDataUrl: `${pdfData}standard_fonts/`,
    cMapUrl: `${pdfData}cmaps/`,
    cMapPacked: true,
  });
  const pdf = await task.promise;
  const pages = [];
  try {
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
      const page = await pdf.getPage(pageNumber);
      const text = await page.getTextContent();
      pages.push(`[Page ${pageNumber}]\n${text.items.map((item) => item.str || "").join(" ")}`);
    }
  } finally {
    await pdf.destroy();
  }
  return pages.join("\n\n").trim();
}

async function extractWordText(file) {
  if (/\.docx$/i.test(file.name)) {
    const { default: mammoth } = await import("mammoth/mammoth.browser");
    const result = await mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() });
    return { content: String(result.value || "").trim(), legacy: false };
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const ascii = new TextDecoder("windows-1252").decode(bytes).match(/[\x20-\x7E\u00A0-\u024F]{4,}/g) || [];
  const utf16 = new TextDecoder("utf-16le").decode(bytes).match(/[\p{L}\p{N}\p{P}\p{Zs}]{4,}/gu) || [];
  const content = [...utf16, ...ascii]
    .map((value) => value.replace(/\s+/g, " ").trim())
    .filter((value, index, values) => value && values.indexOf(value) === index)
    .join("\n")
    .trim();
  return { content, legacy: true };
}

async function extractPowerPointText(file) {
  const { default: JSZip } = await import("jszip");
  const zip = await JSZip.loadAsync(await file.arrayBuffer());
  const slides = Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
    .sort((left, right) => Number(left.match(/slide(\d+)/i)?.[1]) - Number(right.match(/slide(\d+)/i)?.[1]))
    .slice(0, 500);
  const output = [];
  let characters = 0;
  for (const [index, name] of slides.entries()) {
    const xml = await zip.file(name).async("string");
    const document = new DOMParser().parseFromString(xml, "application/xml");
    const text = [...document.getElementsByTagNameNS("*", "t")].map((node) => node.textContent?.trim()).filter(Boolean).join("\n");
    if (text) {
      const section = `[Slide ${index + 1}]\n${text}`;
      output.push(section);
      characters += section.length;
      if (characters >= MAX_ATTACHED_TEXT_CHARS) break;
    }
  }
  return output.join("\n\n").trim();
}

function encodeAudioBufferAsWav(audioBuffer) {
  const sampleRate = 16000;
  const sourceRate = audioBuffer.sampleRate;
  const sourceSamples = audioBuffer.length;
  const mono = new Float32Array(sourceSamples);
  for (let channel = 0; channel < audioBuffer.numberOfChannels; channel += 1) {
    const data = audioBuffer.getChannelData(channel);
    for (let index = 0; index < sourceSamples; index += 1) mono[index] += data[index] / audioBuffer.numberOfChannels;
  }
  const samples = Math.max(1, Math.round(sourceSamples * sampleRate / sourceRate));
  const buffer = new ArrayBuffer(44 + samples * 2);
  const view = new DataView(buffer);
  const write = (offset, value) => [...value].forEach((character, index) => view.setUint8(offset + index, character.charCodeAt(0)));
  write(0, "RIFF"); view.setUint32(4, buffer.byteLength - 8, true); write(8, "WAVE"); write(12, "fmt ");
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); write(36, "data"); view.setUint32(40, samples * 2, true);
  let offset = 44;
  for (let sampleIndex = 0; sampleIndex < samples; sampleIndex += 1) {
    const sourcePosition = sampleIndex * sourceRate / sampleRate;
    const left = Math.min(sourceSamples - 1, Math.floor(sourcePosition));
    const right = Math.min(sourceSamples - 1, left + 1);
    const mix = sourcePosition - left;
    const sample = Math.max(-1, Math.min(1, mono[left] + (mono[right] - mono[left]) * mix));
    view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
    offset += 2;
  }
  return new Blob([buffer], { type: "audio/wav" });
}

function parseWorkActions(content) {
  const actions = [];
  // Path A is the fallback whenever tool-calling is off or the model answers in
  // prose, so it has to survive what a model actually writes: prose inside the
  // fence, a trailing comma, single quotes, and — because the payload is a
  // JSON *string* containing a whole file — a ```js fence nested inside the
  // content. A lazy `[\s\S]*?` stops at that inner closing fence and leaves a
  // truncated object, which `JSON.parse` then rejected into an empty batch, so
  // the action was dropped and the turn answered with nothing.
  const text = String(content || "");
  const open = /```luke-actions[^\n]*\n/gi;
  let match;
  while ((match = open.exec(text))) {
    const bodyStart = match.index + match[0].length;
    for (const body of candidateActionBodies(text, bodyStart)) {
      const parsed = parseJsonLoosely(body);
      const batch = Array.isArray(parsed) ? parsed : parsed?.actions;
      if (Array.isArray(batch) && batch.length) {
        actions.push(...batch);
        // Continue scanning after this block, not from inside it.
        open.lastIndex = Math.max(open.lastIndex, bodyStart + body.length + 3);
        break;
      }
    }
  }
  return actions.slice(0, 8);
}

/**
 * Bodies to try for one ```luke-actions block, longest first.
 *
 * 1. up to the last closing fence in the remaining text (keeps a nested fence
 *    inside a JSON string intact),
 * 2. up to the first closing fence (the old behaviour, for a block whose body
 *    really does end at the first fence),
 * 3. just the `{...}` span, when the body has prose around the object.
 */
function candidateActionBodies(text, bodyStart) {
  const rest = text.slice(bodyStart);
  const bodies = [];
  const push = (value) => {
    const trimmed = String(value || "").trim();
    if (trimmed && !bodies.includes(trimmed)) bodies.push(trimmed);
  };
  const lastFence = rest.lastIndexOf("```");
  if (lastFence > 0) push(rest.slice(0, lastFence));
  const firstFence = rest.indexOf("```");
  if (firstFence > 0) push(rest.slice(0, firstFence));
  const braceStart = rest.indexOf("{");
  const braceEnd = rest.lastIndexOf("}");
  if (braceStart !== -1 && braceEnd > braceStart) push(rest.slice(braceStart, braceEnd + 1));
  return bodies;
}

/**
 * Parse a JSON string the way a tolerant reader would: as-is first, then with
 * trailing commas removed, then with single quotes requoted. Returns undefined
 * when none of those read, so the caller can try the next candidate body.
 */
function parseJsonLoosely(value) {
  const text = String(value ?? "").trim();
  if (!text) return undefined;
  const attempts = [text, text.replace(/,\s*([}\]])/g, "$1")];
  for (const attempt of attempts) {
    try { return JSON.parse(attempt); } catch { /* next */ }
  }
  const requoted = text.replace(/'([^'\\]*(?:\\.[^'\\]*)*)'/g, (_match, inner) => `"${inner.replace(/"/g, '\\"')}"`);
  try { return JSON.parse(requoted.replace(/,\s*([}\]])/g, "$1")); } catch { return undefined; }
}

/**
 * Parse the JSON a model put in a tool call's `arguments`.
 *
 * Small local models do not always emit clean JSON: a trailing comma, a
 * truncated object, a single-quoted string or a wrapped "```json" fence are all
 * common. `JSON.parse` rejects each of them, and the old code answered every
 * rejection with `{}` — so a call that said `{"path":"a.js"}` arrived as a call
 * with no path, and the model was told "a path is required" about a path it had
 * plainly supplied. That sends it off to fix the wrong thing, or to retry the
 * same call, which fails identically.
 *
 * Returns `{ args, error }`: `error` is null when the text parsed, and a short
 * reason when it did not, so the caller can say what was wrong instead of
 * pretending the model omitted every field.
 */
function parseToolArguments(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return { args: {}, error: null };
  const accept = (value) => {
    if (Array.isArray(value)) return value.length ? { args: value[0], error: null } : { args: {}, error: "the arguments were an empty array" };
    if (value && typeof value === "object") return { args: value, error: null };
    return null;
  };
  const direct = (() => {
    try { return { args: JSON.parse(text), error: null }; } catch { return null; }
  })();
  if (direct) {
    // Some backends double-encode the object as a JSON string: `"{\"a\":1}"`.
    // Unwrap before the brace scan, which would otherwise pick up the escaped
    // braces inside the string and repair nothing.
    if (typeof direct.args === "string") {
      const nested = parseToolArguments(direct.args);
      if (nested.error === null) return nested;
    }
    const accepted = accept(direct.args);
    if (accepted) return accepted;
  }
  // A fenced block, or prose before/after the object: take the outermost braces.
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first !== -1 && last > first) {
    const slice = text.slice(first, last + 1);
    for (const candidate of [slice, slice.replace(/,\s*([}\]])/g, "$1")]) {
      try {
        const accepted = accept(JSON.parse(candidate));
        if (accepted) return accepted;
      } catch { /* try the next repair */ }
    }
    // Single-quoted keys/values, as some models emit.
    const requoted = slice.replace(/'([^'\\]*(?:\\.[^'\\]*)*)'/g, (match, inner) => `"${inner.replace(/"/g, '\\"')}"`);
    try {
      const accepted = accept(JSON.parse(requoted.replace(/,\s*([}\]])/g, "$1")));
      if (accepted) return accepted;
    } catch { /* fall through to the error */ }
    return { args: {}, error: "the arguments were not valid JSON" };
  }
  return { args: {}, error: "the arguments were not valid JSON" };
}

/**
 * Convert a native function-calling `tool_call` (Path B) into the action object
 * `executeChatFolderActions` already expects. The schemas in agent-tools.mjs use
 * the same parameter names the executor reads (path, content, pattern, edits,
 * command, tasks, ...), so the parsed arguments spread straight onto `tool`.
 * `argumentError` is carried through so a malformed call is reported as
 * malformed rather than as a call that omitted everything.
 */
function toolCallToAction(call) {
  const fn = call?.function || {};
  const { args, error } = parseToolArguments(fn.arguments);
  return { tool: String(fn.name || ""), ...args, argumentError: error };
}

/**
 * One-line summary of the tools an agent round called, so the user can see what
 * the agent did rather than only the results. Each call renders as
 * `tool(primary-arg)` — the path, command, pattern or id that identifies it.
 */
/**
 * What the user is taking on by approving this chat-folder action.
 *
 * A chat folder is not a Work project: its grant belongs to the conversation,
 * and the Work run endpoints (begin/review/revert) refuse chat scope, so nothing
 * here joins a shadow backup. Work Mode's "one click undoes the lot" therefore
 * does not apply, and the confirmation used to say nothing about it. Say what is
 * true: the change is real, and undoing it means editing the file again. A
 * command that writes is the same story.
 */
function chatEditRiskLine(tool) {
  if (["write_file", "apply_patch", "create_file", "terminal"].includes(tool)) {
    return "This cannot be undone from here: chat folders have no run backup, so reversing it means editing the file back (or a git revert).";
  }
  return "";
}

/**
 * A write whose content is missing, empty or only whitespace would replace the
 * file with nothing. That is what a truncated or malformed tool call looks
 * like, not an instruction to clear a file, and it loses the user's work while
 * reporting success. Both executors refuse it before asking anyone to approve.
 */
const BLANK_WRITE_REFUSAL = "This write has no content, so it would replace the file with nothing. Send the complete new content, or use apply_patch to change specific lines.";

function isBlankWrite(tool, action) {
  if (tool !== "write_file" && tool !== "create_file") return false;
  return String(action?.content ?? "").trim().length === 0;
}

function summariseCalls(actions) {
  return (Array.isArray(actions) ? actions : [])
    .map((action) => {
      const tool = String(action?.tool || "");
      if (!tool) return "";
      let detail = "";
      if (tool === "terminal") detail = String(action.command || "").slice(0, 80);
      else if (tool === "run_check") detail = String(action.commandId || "");
      else if (tool === "search_code") detail = String(action.pattern || action.query || "").slice(0, 60);
      else if (tool === "find_symbol") detail = String(action.name || action.symbol || "");
      else if (tool === "list_directory") detail = String(action.path || "").slice(0, 60) || ".";
      else detail = String(action.path || "").slice(0, 80);
      return detail ? `${tool}(${detail})` : tool;
    })
    .filter(Boolean)
    .join(", ");
}
/**
 * Render a chat folder tool round's results as readable blocks instead of a
 * raw JSON blob. Each call becomes `- tool(target): ok|failed` followed by its
 * actual output — the model still sees the file contents, search hits and
 * command output it needs to carry on, but the user reads structured text
 * rather than a JSON dump.
 */
function formatChatToolResults(results) {
  const perResultCap = TOOL_RESULT_CHAR_BUDGET;
  const renderValue = (value) => {
    if (value == null) return "";
    if (typeof value === "string") return value;
    if (Array.isArray(value)) {
      return value
        .map((item) => (typeof item === "string" ? item : JSON.stringify(item)))
        .join("\n");
    }
    if (typeof value === "object") return JSON.stringify(value, null, 2);
    return String(value);
  };
  // Render each tool's result in its readable form rather than a JSON envelope.
  // The server returns structured objects whose meaningful content is already
  // text (file content, a pre-formatted map, directory entries, search hits);
  // JSON-stringifying the whole object would bury that text in escaping.
  const renderToolDetail = (tool, value) => {
    if (value == null) return "";
    if (tool === "read_file" || tool === "review_diff") {
      if (typeof value === "string") return value;
      if (typeof value === "object" && typeof value.content === "string") {
        const lineCount = value.content.split("\n").length;
        const meta = [value.filePath, `${value.size ?? "?"} bytes`, `${lineCount} line${lineCount === 1 ? "" : "s"}`, value.modifiedAt ? `modified ${value.modifiedAt}` : null].filter(Boolean).join(" — ");
        const fmt = value.sourceFormat ? ` (${value.sourceFormat} document${value.readOnly ? ", read-only" : ""})` : "";
        const note = value.truncated
          ? "\n[file content was truncated by the server; use read_outline for its structure or read a smaller file]"
          : "";
        return `${meta}${fmt}
${value.content}${note}`;
      }
      return renderValue(value);
    }
    if (tool === "list_directory" && typeof value === "object" && Array.isArray(value.entries)) {
      const dirs = value.entries.filter((entry) => entry && entry.isDirectory).length;
      const count = `${value.entries.length} entr${value.entries.length === 1 ? "y" : "ies"}${dirs ? ` (${dirs} director${dirs === 1 ? "y" : "ies"})` : ""}`;
      const listing = value.entries
        .map((entry) => {
          const label = entry?.path ?? entry?.name ?? String(entry);
          return entry && entry.isDirectory ? `${label}/` : label;
        })
        .join("\n");
      // A big folder is cut at the per-result budget, and the page note only
      // reports characters. Say the listing is incomplete and name how much, or
      // "800 entries" reads as "800 entries you can see", and a file that is not
      // in the visible part looks like it does not exist.
      const shownChars = count.length + 1 + listing.length;
      if (shownChars <= DIR_LISTING_RENDER_BUDGET) return `${count}\n${listing}`;
      let kept = listing.slice(0, DIR_LISTING_RENDER_BUDGET - count.length - 120);
      kept = kept.slice(0, kept.lastIndexOf("\n") + 1 || kept.length).trimEnd();
      const shown = kept ? kept.split("\n").length : 0;
      const left = value.entries.length - shown;
      return `${count}\n${kept}\n[only the first ${shown} of ${value.entries.length} entries are shown — ${left} more were cut for length. List a subfolder, or read a file by name.]`;
    }
    if (tool === "search_code" && typeof value === "object") {
      const hits = Array.isArray(value) ? value : (Array.isArray(value.hits) ? value.hits : []);
      const body = hits
        .map((hit) => {
          if (hit && hit.file) return `${hit.file}:${hit.line ?? "?"} — ${hit.text ?? ""}`;
          // A context chunk: no single line, so show the span it covers rather
          // than dumping an object the reader has to decode.
          if (hit && hit.path) {
            const from = hit.line ? `:${hit.line}` : "";
            const to = hit.end ? `-${hit.end}` : "";
            const excerpt = String(hit.text ?? "").trim().split("\n").slice(0, 3).join("\n    ");
            return `${hit.path}${from}${to}\n    ${excerpt}`;
          }
          return renderValue(hit);
        })
        .join("\n");
      const countNote = !Array.isArray(value) && typeof value.count === "number"
        ? `${value.count} match(es)`
        : "";
      const scopeNote = !Array.isArray(value) && typeof value.filesIndexed === "number" && value.filesIndexed > 0
        ? `searched ${value.filesIndexed} file(s)`
        : "";
      const limitNote = !Array.isArray(value) && value.limitReached
        ? "the search limit was reached, so more may exist — narrow the pattern to see them"
        : "";
      // "No matches" is a claim about the whole folder; it is only true if the
      // index did not stop early. Say which one this is.
      const truncatedNote = !Array.isArray(value) && value.filesTruncated
        ? "the folder was only partially indexed, so a file that was not indexed cannot be ruled out — name the file and read it directly"
        : "";
      // A file over the size cap is skipped even when the walk finished, so an
      // empty result is not proof the pattern is absent.
      const oversizedNote = !Array.isArray(value) && typeof value.filesSkippedTooLarge === "number" && value.filesSkippedTooLarge > 0
        ? `${value.filesSkippedTooLarge} file(s) were too large to index and were not searched — read them directly if the match may be there`
        : "";
      const notes = [countNote, scopeNote, limitNote, truncatedNote, oversizedNote].filter(Boolean).join("; ");
      return `${body}${body && notes ? "\n" : ""}${notes ? `[${notes}]` : ""}`.trim();
    }
    if (tool === "repo_map" && typeof value === "object" && typeof value.map === "string") {
      const lines = [];
      if (value.summary && typeof value.summary === "object") {
        const summary = value.summary;
        const langs = Array.isArray(summary.languages) && summary.languages.length
          ? `, ${summary.languages.map((language) => `${language.language} ×${language.count}`).join(", ")}`
          : "";
        lines.push(`${summary.fileCount ?? "?"} file(s), ${summary.totalBytes ?? "?"} bytes${langs}`);
      }
      if (Array.isArray(value.entryPoints) && value.entryPoints.length) {
        lines.push(`Entry points: ${value.entryPoints.join(", ")}`);
      }
      lines.push(value.map);
      if (value.truncated) {
        const hidden = typeof value.filesHiddenByDirectoryCap === "number" && value.filesHiddenByDirectoryCap > 0
          ? ` ${value.filesHiddenByDirectoryCap} file(s) are hidden by the per-directory cap — read their filenames with list_directory on that folder.`
          : "";
        lines.push(`[repo map truncated; raise the limit or use list_directory for more.${hidden}]`);
      }
      return lines.join("\n");
    }
    if (tool === "find_symbol" && typeof value === "object") {
      const lines = [];
      const hasDefinitions = Array.isArray(value.definitions) && value.definitions.length > 0;
      const hasUsages = Array.isArray(value.usages) && value.usages.length > 0;
      if (!hasDefinitions && !hasUsages) {
        lines.push("no matches found");
      } else if (value.exactMatch === false) {
        lines.push("no exact match; showing partial matches");
      }
      if (Array.isArray(value.definitions) && value.definitions.length) {
        lines.push("definitions:");
        for (const def of value.definitions) {
          lines.push(`  ${def?.file ?? "?"}:${def?.line ?? "?"} — ${[def?.kind, def?.name, def?.signature].filter(Boolean).join(" ")}`.trimEnd());
        }
      }
      if (Array.isArray(value.usages) && value.usages.length) {
        lines.push("usages:");
        for (const use of value.usages) lines.push(`  ${use?.file ?? "?"}:${use?.line ?? "?"} — ${use?.text ?? ""}`);
      }
      if (value.definitionsTruncated) lines.push("[definition list truncated; narrow the name or use search_code]");
      if (value.usagesTruncated) lines.push("[usage list truncated; narrow the name or use search_code]");
      // "not defined anywhere" and "defined in a file too big to index" are
      // different answers. Never let the first be said when the second is true.
      const oversized = typeof value.filesSkippedTooLarge === "number" ? value.filesSkippedTooLarge : 0;
      const partialIndex = value.indexTruncated === true;
      if ((!hasDefinitions && !hasUsages) && (oversized > 0 || partialIndex)) {
        lines.push(`[but this is not a complete answer: ${[
          oversized > 0 ? `${oversized} file(s) were too large to index` : "",
          partialIndex ? "the folder walk stopped early" : "",
        ].filter(Boolean).join(" and ")}, so the symbol may exist there. Use read_file on the file you suspect, or search_code.]`);
      } else if (oversized > 0 || partialIndex) {
        lines.push(`[${[
          oversized > 0 ? `${oversized} file(s) were too large to index` : "",
          partialIndex ? "the folder walk stopped early" : "",
        ].filter(Boolean).join(" and ")}, so more matches may exist]`);
      }
      if (lines.length) return lines.join("\n");
    }
    if (tool === "read_outline" && typeof value === "object") {
      const header = [value.language, value.lines ? `${value.lines} lines` : null, value.bytes ? `${value.bytes} bytes` : null].filter(Boolean).join(" — ");
      const lines = header ? [header] : [];
      if (Array.isArray(value.symbols) && value.symbols.length) {
        lines.push("symbols:");
        for (const symbol of value.symbols) {
          const sig = symbol?.signature ? ` — ${symbol.signature}` : "";
          lines.push(`  ${[symbol?.kind, symbol?.name].filter(Boolean).join(" ")}${symbol?.line ? ` (line ${symbol.line})` : ""}${sig}`.trimEnd());
        }
      }
      if (Array.isArray(value.imports) && value.imports.length) {
        lines.push("imports:");
        for (const imp of value.imports) lines.push(`  ${typeof imp === "string" ? imp : renderValue(imp)}`);
      }
      if (value.symbolsTruncated) {
        // "truncated" alone reads like a footnote. On a big file the shown
        // symbols can stop at 9% of the length, so say how far the list reaches
        // and where to pick up — otherwise the model assumes the rest is empty.
        const reached = value.symbolsLastLine
          ? `this list stops at line ${value.symbolsLastLine} of ${value.lines ?? "?"}`
          : "this list stops early";
        const resume = value.symbolsNextLine
          ? ` The next symbol is at line ${value.symbolsNextLine}.`
          : "";
        const counts = value.symbolsTotal
          ? `${value.symbolsShown ?? "?"} of ${value.symbolsTotal} symbol(s)`
          : "not every symbol";
        lines.push(`[${counts} shown — ${reached}.${resume} Do not assume the file ends there: use find_symbol for a name, or read_file for the lines you need.]`);
      }
      if (value.importsTruncated) lines.push("[import list truncated]");
      if (lines.length) return lines.join("\n");
    }
    if (tool === "write_file" && typeof value === "object") {
      if (value.saved) {
        const lines = value.lines != null ? `, ${value.lines} line${value.lines === 1 ? "" : "s"}` : "";
        const mtime = value.modifiedAt ? `, modified ${value.modifiedAt}` : "";
        return `saved ${value.filePath ?? ""} (${value.bytes ?? "?"} bytes${lines}${mtime})`.trim();
      }
      if (value.message) return value.message;
    }
    if ((tool === "apply_patch" || tool === "create_file") && typeof value === "object") {
      if (value.changed === false && value.message) return value.message;
      if (value.saved) {
        const lines = (value.linesBefore != null && value.linesAfter != null)
          ? `, ${value.linesBefore} -> ${value.linesAfter} lines`
          : "";
        const mtime = value.modifiedAt ? `, modified ${value.modifiedAt}` : "";
        return `${value.created ? "created" : "patched"} ${value.path ?? ""} (${value.applied?.length ?? 0} edit(s), ${value.bytes ?? "?"} bytes${lines}${mtime})`.trim();
      }
    }
    if ((tool === "run_check" || tool === "terminal") && typeof value === "object") {
      let status;
      let note = "";
      if (value.timedOut) {
        status = "timed out";
        note = ` [killed after ${value.durationMs ?? "?"}ms; the output below is what was printed before the kill]`;
        if (value.hint) note += `\n${value.hint}`;
      } else if (value.signal) {
        status = `killed by ${value.signal}`;
        note = value.durationMs != null ? ` (after ${value.durationMs}ms)` : "";
      } else {
        status = tool === "run_check"
          ? (value.passed ? "passed" : `exit ${value.exitCode ?? "?"}`)
          : `exit ${value.exitCode ?? "?"}`;
        note = value.durationMs != null ? ` (${value.durationMs}ms)` : "";
      }
      const output = typeof value.output === "string" ? value.output : "";
      const failures = Array.isArray(value.failureSignals) && value.failureSignals.length
        ? `failures:\n${value.failureSignals.map((signal) => `  ${signal}`).join("\n")}`
        : "";
      const command = typeof value.command === "string" && value.command ? `${value.command}: ` : "";
      const truncatedNote = value.truncated ? "\n[output truncated by the server; re-run with narrower output for the rest]" : "";
      return `${command}${status}${note}${failures ? `\n${failures}` : ""}${output ? `\n${output}` : ""}${truncatedNote}`;
    }
    return renderValue(value);
  };
  return (Array.isArray(results) ? results : [])
    .map((r) => {
      const target = r.target || r.path || r.command || r.commandId || "";
      const head = `- ${r.tool}${target ? ` (${target})` : ""}: ${r.ok ? "ok" : "failed"}`;
      if (!r.ok) return `${head} — ${r.error || "no detail"}`;
      if (r.tool === "update_tasks") return `${head} — ${r.tasks ?? 0} task(s) updated`;
      const detail = renderToolDetail(r.tool, r.result).trim();
      if (!detail) return head;
      if (detail.length <= perResultCap) return `${head}\n${detail}`;
      const kept = detail.slice(0, perResultCap);
      // What the model loses here decides what it does next. A clipped
      // read_file is a *prefix of a real file*: a model that then writes the
      // content back — the obvious "edit this file" move — replaces 300 lines
      // with the 60 it could see. So the note says what was dropped and forbids
      // the rewrite, rather than only reporting a character count.
      const lossy = !r.ok ? null
        : r.tool === "read_file" || r.tool === "review_diff" ? `this is a prefix of ${r.target || "the file"}, not the whole file — the rest was cut from this message. Do NOT write this text back, or the parts you cannot see will be lost. Use apply_patch with an exact anchor, or read_outline first and then read the lines you need.`
        : null;
      const note = lossy
        ? `\n[... ${detail.length - perResultCap} more characters were cut from the end of this result — ${lossy}]`
        : `\n[... output truncated, ${detail.length - perResultCap} more characters ...]`;
      return `${head}\n${kept}${note}`;
    })
    .join("\n\n");
}

/**
 * Cap a formatted tool-result string to a character budget. A raw slice can
 * cut a block mid-output, leaving a dangling `- tool: ok` the reader mistakes
 * for the end. Instead, cut at the last block boundary and append a clear
 * truncation note so the model and the user both know more followed.
 */
function capChatToolResults(text, maxChars) {
  const note = "\n[... more tool results truncated to stay within the message limit ...]";
  if (typeof text !== "string" || text.length <= maxChars) return text;
  const room = Math.max(0, maxChars - note.length);
  const head = text.slice(0, room);
  const cut = head.lastIndexOf("\n");
  return `${cut > 0 ? head.slice(0, cut) : head}${note}`;
}

function ChatThinkingSection({ reasoning, timeElapsed, isComplete }) {
  const [isExpanded, setIsExpanded] = useState(true);

  const formattedTime = timeElapsed > 0 
    ? ` (${timeElapsed.toFixed(timeElapsed < 10 ? 1 : 0)}s)`
    : "";

  return (
    <div className="chat-thinking-container">
      <button
        onClick={() => setIsExpanded(!isExpanded)}
        className="chat-thinking-header"
      >
        <span className="chat-thinking-title">
          {isComplete ? `Thought process${formattedTime}` : `Thinking...${formattedTime}`}
        </span>
        <ChevronDown
          size={14}
          style={{
            transform: isExpanded ? "rotate(180deg)" : "rotate(0deg)",
            transition: "transform 0.2s ease",
          }}
        />
      </button>
      {isExpanded && (
        <div className="chat-thinking-content">
          {reasoning}
        </div>
      )}
    </div>
  );
}

const messageContainsImage = (message) => (
  Array.isArray(message?.content) &&
  message.content.some((item) => item?.type === "image_url" && item?.image_url?.url)
);

async function copyToClipboard(value) {
  const text = String(value || "");
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  document.execCommand("copy");
  textarea.remove();
}

function CopyContentButton({ value, label = "Copy" }) {
  const [copied, setCopied] = useState(false);
  const timeoutRef = useRef(null);

  useEffect(() => () => clearTimeout(timeoutRef.current), []);

  const handleCopy = async () => {
    await copyToClipboard(value);
    setCopied(true);
    clearTimeout(timeoutRef.current);
    timeoutRef.current = setTimeout(() => setCopied(false), 1800);
  };

  return (
    <button type="button" className="chat-copy-button" onClick={handleCopy} aria-label={copied ? "Copied" : label} title={copied ? "Copied" : label}>
      {copied ? <Check size={14} /> : <Copy size={14} />}
      <span>{copied ? "Copied" : label}</span>
    </button>
  );
}

const MAX_PERSISTED_CHAT_DRAFT_CHARS = 65536;
const MAX_RECOVERED_QUEUE_ITEMS = 20;
const MAX_RECOVERED_QUEUE_TEXT_CHARS = 8000;

function readChatDraft(key) {
  try {
    return String(localStorage.getItem(key) || "").slice(0, MAX_PERSISTED_CHAT_DRAFT_CHARS);
  } catch {
    return "";
  }
}

function persistChatDraft(key, value) {
  try {
    const draft = String(value || "");
    if (draft) localStorage.setItem(key, draft.slice(0, MAX_PERSISTED_CHAT_DRAFT_CHARS));
    else localStorage.removeItem(key);
  } catch {
    // Storage availability must never interrupt composer input.
  }
}

function readRecoveredMessageQueue(key) {
  try {
    const saved = JSON.parse(localStorage.getItem(key) || "[]");
    if (!Array.isArray(saved)) return [];
    return saved.slice(0, MAX_RECOVERED_QUEUE_ITEMS).flatMap((item, index) => {
      const text = typeof item?.text === "string" ? item.text.slice(0, MAX_RECOVERED_QUEUE_TEXT_CHARS) : "";
      return text.trim() ? [{ id: `recovered_${Date.now()}_${index}`, text, attachments: [], recovered: true }] : [];
    });
  } catch {
    return [];
  }
}

function persistRecoverableMessageQueue(key, queue) {
  try {
    const recoverable = queue.filter((item) => !item.attachments?.length && String(item.text || "").trim()).slice(0, MAX_RECOVERED_QUEUE_ITEMS).map((item) => ({ text: String(item.text).slice(0, MAX_RECOVERED_QUEUE_TEXT_CHARS) }));
    if (recoverable.length) localStorage.setItem(key, JSON.stringify(recoverable));
    else localStorage.removeItem(key);
  } catch {
    // Queue recovery is best-effort and must never interrupt composer input.
  }
}

function TextChat({ 
  specs, 
  showAlert, 
  showConfirm, 
  textSettings, 
  setTextSettings, 
  setActiveModel, 
  setServerRunning,
  conversations,
  setConversations,
  activeConversationId,
  setActiveConversationId,
  showHistory,
  setShowHistory,
  saveConversationState,
  setIsLlmLoaded,
  assistantMode = "chat",
  activeProject = null,
  setProjects = null,
  speechSettings = {},
}) {
  // Refs the streaming and archive helpers reach for. Declaring them here,
  // above every function that touches them, keeps them out of the temporal dead
  // zone: a handler that runs before the declaration is a ReferenceError, and
  // in a render pass it takes the whole panel down.
  const followGenerationRef = useRef(false);
  const freshContextRef = useRef(false);

  const formatGenerationTime = (seconds) => {
    const value = Number(seconds) || 0;
    if (value < 1) return `${Math.round(value * 1000)} ms`;
    return `${value.toFixed(value < 10 ? 2 : 1)} s`;
  };

  const [models, setModels] = useState([]);
  const [status, setStatus] = useState({ ready: false, running: false, settings: {} });
  const [selectedModel, setSelectedModel] = useState("");
  const [messages, setMessages] = useState([]);
  const draftStorageKey = `luke_chat_draft:${assistantMode}:${activeProject?.id || "general"}:${activeConversationId || "new"}`;
  const [draftAvailable, setDraftAvailable] = useState(() => Boolean(readChatDraft(draftStorageKey).trim()));
  const [isBusy, setIsBusy] = useState(false);
  const [useWebSearch, setUseWebSearch] = useState(false);
  const [webTimeFilter, setWebTimeFilter] = useState("any");
  const [loadingModel, setLoadingModel] = useState(null);
  // A model load can try several backends, each allowed minutes. Saying which
  // one is running — and what llama.cpp last printed — is the difference
  // between "slow" and "broken", which a spinner alone cannot tell apart.
  const [loadProgress, setLoadProgress] = useState(null);
  // What the wait turned out to cost, kept on screen after the spinner goes
  // away. The number existed only in the terminal and on the Text Models card,
  // which is not where the wait happened.
  const [lastLoadNote, setLastLoadNote] = useState(null);
  // The copy offer, made at the moment the wait ended: the four minutes are on
  // screen, so the fix belongs next to them and not one tab away on the card.
  const [cacheOffer, setCacheOffer] = useState(null);
  const [cacheStarted, setCacheStarted] = useState(false);
  const [cacheCopy, setCacheCopy] = useState(null);
  const [cacheError, setCacheError] = useState("");
  // Set when the model writes the round instructions back instead of doing the
  // work twice over. Better a sentence explaining it than a run that spins.
  const [workEchoNotice, setWorkEchoNotice] = useState("");
  // Work asks for tool use, file edits and reading the failures. A model too
  // small for that answers by writing the tools out as prose, and no amount of
  // patching this app changes it — so say so, and say what to install.
  const [workModelNotice, setWorkModelNotice] = useState("");
  // Which cloud providers Work will answer through, in order. Once one is
  // connected the "this model is too small" warning is simply wrong — Work is
  // not going to use the local model for the turn.
  const [cloudChain, setCloudChain] = useState([]);
  // Chat and Work each keep their own GGUF, window and sampling. The server owns
  // the slots (scripts/server/text-profiles.cjs); this is only the view of them.
  const [textProfileState, setTextProfileState] = useState(null);
  const [activeSlot, setActiveSlot] = useState("");

  // Work is a coding agent: low temperature keeps tool calls in one shape.
  // Chat is conversation: wider sampling. The slot decides, but only once a
  // model is actually saved for it — otherwise Settings stays in charge.
  const activeSlotProfile = activeSlot ? textProfileState?.profiles?.[activeSlot] : null;
  // `??`, not `||`: a temperature of 0 is a valid choice and `||` silently
  // turned it into 0.7.
  const requestTemperature = Number.isFinite(Number(activeSlotProfile?.temperature))
    ? Number(activeSlotProfile.temperature)
    : (textSettings?.temperature ?? 0.7);

  // What the banner says: which slot is serving this tab, and whether the other
  // tab is pointed somewhere else (which is why switching tabs reloads).
  const slotModelName = activeSlotProfile?.model || "";
  const otherSlotKey = activeSlot === "work" ? "chat" : "work";
  const otherSlotModelName = activeSlot ? (textProfileState?.profiles?.[otherSlotKey]?.model || "") : "";
  const slotNeedsSwap = Boolean(slotModelName && otherSlotModelName && slotModelName !== otherSlotModelName);

  const [tokenUsage, setTokenUsage] = useState({
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0
  });
  const [memoryStatus, setMemoryStatus] = useState({ compressed: false, archivedCount: 0 });
  const [approvalMode, setApprovalMode] = useState(() => {
    const saved = localStorage.getItem("luke_work_approval_mode");
    return ["ask", "auto", "full", "custom"].includes(saved) ? saved : "auto";
  });
  const [showApprovalMenu, setShowApprovalMenu] = useState(false);
  const [showWorkTools, setShowWorkTools] = useState(false);
  const [showWorkGithub, setShowWorkGithub] = useState(false);
  const [requestedWorkFile, setRequestedWorkFile] = useState(null);
  const [showBottomTerminal, setShowBottomTerminal] = useState(false);

  const sendCodeToTerminal = useCallback((code) => {
    // A ```code block is one command per line. Handing the whole block to the
    // Terminal at once used to strand it in the input, where Enter refused it
    // for containing a newline — so the block is split here and the lines are
    // run one after another instead.
    const lines = terminalCommandLines(code);
    setShowBottomTerminal(true);
    setTimeout(() => window.dispatchEvent(new CustomEvent("luke:work-terminal-command", {
      detail: { command: String(code || "").trim(), lines },
    })), 0);
  }, []);
  const [showProjectMemory, setShowProjectMemory] = useState(false);
  const [messageQueue, setMessageQueue] = useState([]);
  const [messageQueuePaused, setMessageQueuePaused] = useState(false);
  const [showMessageSearch, setShowMessageSearch] = useState(false);
  const [messageSearchQuery, setMessageSearchQuery] = useState("");
  const [messageSearchIndex, setMessageSearchIndex] = useState(0);
  const [composerAssist, setComposerAssist] = useState("");
  const approvalMenuRef = useRef(null);

  useEffect(() => {
    if (assistantMode === "work") return;
    setShowApprovalMenu(false);
    setShowWorkTools(false);
    setShowBottomTerminal(false);
    setShowProjectMemory(false);
  }, [assistantMode]);

  useEffect(() => {
    localStorage.setItem("luke_work_approval_mode", approvalMode);
  }, [approvalMode]);

  useEffect(() => {
    const closeApprovalMenu = (event) => {
      if (approvalMenuRef.current && !approvalMenuRef.current.contains(event.target)) setShowApprovalMenu(false);
    };
    document.addEventListener("mousedown", closeApprovalMenu);
    return () => document.removeEventListener("mousedown", closeApprovalMenu);
  }, []);

  useEffect(() => {
    if (setIsLlmLoaded) {
      setIsLlmLoaded(status.ready ? (status.settings?.model || true) : false);
    }
  }, [status.ready, status.settings?.model, setIsLlmLoaded]);

  const [showModelMenu, setShowModelMenu] = useState(false);

  // LUKE_AI_TEXT_MODEL_ARENA_STATE_V1
  const [arenaPolicy, setArenaPolicy] = useState(null);
  const [arenaStatus, setArenaStatus] = useState({ instances: [], feedback: {}, maximumModels: 3, minimumModels: 2 });
  const [arenaEnabled, setArenaEnabled] = useState(() => {
    try {
      return localStorage.getItem("luke-arena-enabled") === "true";
    } catch (_) {
      return false;
    }
  });
  const [arenaSelectedIds, setArenaSelectedIds] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem("luke-arena-model-ids") || "[]");
      return Array.isArray(saved) ? saved.filter((id) => typeof id === "string") : [];
    } catch (_) {
      return [];
    }
  });
  const [arenaRunning, setArenaRunning] = useState(false);
  const [arenaResults, setArenaResults] = useState({});
  const [arenaEvaluation, setArenaEvaluation] = useState(null);
  const [arenaWarnings, setArenaWarnings] = useState([]);
  const [arenaLoadingIds, setArenaLoadingIds] = useState([]);
  const [arenaChosenModelId, setArenaChosenModelId] = useState(null);
  const arenaAbortRef = useRef(null);
  const modelMenuRef = useRef(null);

  useEffect(() => {
    function handleClickOutside(event) {
      if (modelMenuRef.current && !modelMenuRef.current.contains(event.target)) {
        setShowModelMenu(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  const estimateTokens = (text) => {
    const value = String(text || "").trim();
    if (!value) return 0;
    const wordCount = value.split(/\s+/).filter(Boolean).length;
    return Math.max(wordCount, Math.ceil(value.length / 4));
  };

  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

  const getHardwareContextTarget = () => {
    const ramGb = Math.max(0, Number(specs?.ram_total_gb) || 0);
    const cpuCores = Math.max(1, Number(specs?.cpu_cores_physical) || 1);
    let target = ramGb >= 64 ? 32768 : ramGb >= 32 ? 16384 : ramGb >= 16 ? 8192 : 4096;
    if (cpuCores <= 4) target = Math.min(target, 8192);
    return target;
  };

  const getAdaptiveContextLimit = () => {
    const hardwareTarget = getHardwareContextTarget();
    const runtimeLimit = Number(status.settings?.contextSize) || hardwareTarget;
    return Math.max(2048, Math.min(hardwareTarget, runtimeLimit));
  };

  const messageText = (message) => {
    if (!message) return "";
    if (Array.isArray(message.content)) {
      return message.content.map((item) => item?.text || "").join(" ").trim();
    }
    return String(message.content || "").trim();
  };

  const normalizedSearchQuery = messageSearchQuery.trim().toLowerCase();
  const searchConversations = activeProject?.id
    ? conversations.filter((conversation) => conversation.projectId === activeProject.id)
    : conversations;
  const messageSearchResults = normalizedSearchQuery
    ? searchConversations.flatMap((conversation) => (conversation.messages || []).flatMap((message, messageIndex) => {
        const text = messageText(message);
        return text.toLowerCase().includes(normalizedSearchQuery)
          ? [{ conversationId: conversation.id, conversationTitle: conversation.title || "Chat Session", messageIndex, role: message.role, text }]
          : [];
      }))
    : [];
  const activeSearchResult = messageSearchResults[messageSearchIndex] || null;

  const openSearchResult = (result) => {
    if (!result) return;
    if (result.conversationId !== activeConversationId) setActiveConversationId(result.conversationId);
    setTimeout(() => document.getElementById(`chat-message-${result.messageIndex}`)?.scrollIntoView({ behavior: "auto" }), 50);
  };

  const moveMessageSearch = (delta) => {
    if (messageSearchResults.length === 0) return;
    const nextIndex = (messageSearchIndex + delta + messageSearchResults.length) % messageSearchResults.length;
    setMessageSearchIndex(nextIndex);
    openSearchResult(messageSearchResults[nextIndex]);
  };

  const messagesToMarkdown = (allMessages, title = "Chat") => {
    const lines = [`# ${title}`, "", "Exported for history review. This file is not sent back to the model.", ""];
    for (const message of allMessages || []) {
      const role = message.role === "assistant" ? "Assistant" : message.role === "user" ? "You" : message.role;
      let text = "";
      if (Array.isArray(message.content)) {
        text = message.content.map((item) => item && item.text ? item.text : "").join("\n").trim();
      } else {
        text = String(message.content || "").trim();
      }
      if (!text) continue;
      lines.push(`## ${role}`, "", text, "");
    }
    return lines.join("\n");
  };

  /**
   * Archive the turn that just finished, then keep only the last few turns in
   * the model's context. The conversation the user sees is never shortened.
   */
  const archiveTurnToHistory = async (convId, allMessages, modelName) => {
    const rows = allMessages || [];
    const lastUser = [...rows].reverse().find((message) => message.role === "user");
    const lastAssistant = [...rows].reverse().find((message) => message.role === "assistant" && !message.error);
    if (convId && (lastUser?.content || lastAssistant?.content)) {
      try {
        await appendChatHistory({
          conversationId: convId,
          userText: typeof lastUser?.content === "string" ? lastUser.content : "",
          assistantText: typeof lastAssistant?.content === "string" ? lastAssistant.content : "",
          model: modelName,
        });
      } catch (err) {
        console.warn("History archive skipped:", err);
      }
    }
    if (assistantMode !== "work") {
      freshContextRef.current = true;
    }
    setMemoryStatus((prev) => ({
      ...(prev || {}),
      compressed: true,
      archivedCount: rows.length,
      activeMessageCount: Math.min(ARCHIVE_LIVE_MESSAGES, rows.length),
      conversationId: convId,
    }));
  };

  const archiveFinishedChat = async (convId, allMessages, modelName) => {
    const title = (conversations.find((c) => c.id === convId) || {}).title || "Chat Session";
    const markdown = messagesToMarkdown(allMessages, title);
    try {
      await archiveChatMarkdown({ id: convId, title, markdown });
    } catch (err) {
      console.warn("Markdown archive skipped:", err);
    }
    if (assistantMode !== "work") {
      freshContextRef.current = true;
    }
    setMemoryStatus((prev) => ({
      ...(prev || {}),
      compressed: true,
      archivedCount: (allMessages || []).length,
      activeMessageCount: 0,
      conversationId: convId,
    }));
  };

  const resetModelContextToStart = async () => {
    freshContextRef.current = true;
    if (activeConversationId) {
      await archiveFinishedChat(activeConversationId, messages, selectedModel);
    }
    setMemoryStatus({ compressed: true, archivedCount: messages.length, activeMessageCount: 0, conversationId: activeConversationId });
  };

    const sanitizeMessagesForTemplate = (msgs) => {
    const systems = [];
    const rest = [];
    for (const message of msgs || []) {
      if (message?.role === "system") {
        const text = Array.isArray(message.content) ? message.content.map((item) => item?.text || "").join("\n") : String(message.content || "");
        if (text.trim()) systems.push(text.trim());
        continue;
      }
      if (message?.role === "user" || message?.role === "assistant") rest.push(message);
    }
    const merged = [];
    for (const message of rest) {
      const last = merged[merged.length - 1];
      if (last && last.role === message.role && typeof last.content === "string" && typeof message.content === "string") {
        last.content = last.content + "\n\n" + message.content;
      } else merged.push({ ...message });
    }
    while (merged.length && merged[0].role !== "user") merged.shift();
    const prefix = systems.join("\n\n");
    if (prefix && merged[0]?.role === "user" && typeof merged[0].content === "string") {
      merged[0] = { ...merged[0], content: prefix + "\n\n" + merged[0].content };
    } else if (prefix && merged[0]?.role === "user" && Array.isArray(merged[0].content)) {
      merged[0] = { ...merged[0], content: [{ type: "text", text: prefix }, ...merged[0].content] };
    } else if (prefix) {
      merged.unshift({ role: "user", content: prefix });
    }
    return merged;
  };

  const compactConversationContext = (allMessages, contextLimit, reservedTokens = 0) => {
    const totalBudget = Math.max(1024, Math.floor(Number(contextLimit || 4096) * 0.72));
    const usableBudget = Math.max(768, totalBudget - Math.max(0, Number(reservedTokens) || 0));
    const recentBudget = Math.max(512, Math.floor(usableBudget * 0.72));
    const recent = [];
    const older = [];
    let recentTokens = 0;

    const clipForContext = (message, tokenCap) => {
      const text = messageText(message);
      const charCap = Math.max(320, Math.floor(tokenCap * 3.2));
      if (text.length <= charCap) return message;
      const headChars = Math.floor(charCap * 0.42);
      const tailChars = charCap - headChars;
      return {
        ...message,
        content: `${text.slice(0, headChars)}\n\n[Earlier content clipped from active model context; full text remains visible in Chat history.]\n\n${text.slice(-tailChars)}`,
      };
    };

    for (let index = allMessages.length - 1; index >= 0; index -= 1) {
      const message = allMessages[index];
      const tokens = estimateTokens(messageText(message)) + 8;
      const remaining = recentBudget - recentTokens;
      if (remaining > 96 && (recentTokens + tokens <= recentBudget || recent.length < 2)) {
        const clipped = clipForContext(message, Math.min(tokens, remaining));
        recent.unshift(clipped);
        recentTokens += estimateTokens(messageText(clipped)) + 8;
      } else {
        older.unshift(message);
      }
    }

    if (older.length === 0) {
      return {
        messages: recent,
        compressed: false,
        archivedCount: 0,
        activeMessageCount: recent.length,
      };
    }

    const facts = [];
    const decisions = [];
    const openItems = [];
    for (const message of older) {
      const text = messageText(message).replace(/\s+/g, " " ).trim();
      if (!text) continue;
      const clipped = text.slice(0, 260);
      if (message.role === "user") {
        if (/\b(remember|prefer|always|never|ต้องการ|อยาก|จำ|จากนี้|ต่อไป)\b/i.test(text)) facts.push(clipped);
        else if (/\?|ไหม|หรือไม่|ทำอย่างไร|next|ต่อ/i.test(text)) openItems.push(clipped);
        else decisions.push(clipped);
      } else if (message.role === "assistant") {
        if (/\b(done|completed|added|fixed|implemented|เรียบร้อย|เพิ่ม|แก้ไข)\b/i.test(text)) decisions.push(clipped);
      }
    }

    const unique = (items, limit) => [...new Set(items)].slice(-limit);
    const summary = [
      "Automatic memory summary from earlier messages. Preserve these details unless the user changes them.",
      ...unique(facts, 6).map((item) => `Persistent fact/preference: ${item}`),
      ...unique(decisions, 8).map((item) => `Prior decision/progress: ${item}`),
      ...unique(openItems, 5).map((item) => `Open item: ${item}`),
    ].join("\n").slice(0, Math.max(1200, Math.floor((usableBudget - recentTokens) * 3.2)));

    return {
      messages: [{ role: "system", content: summary }, ...recent],
      compressed: true,
      archivedCount: older.length,
      activeMessageCount: recent.length,
    };
  };

  const getAutoMaxResponseTokens = (promptTokens, thinkingEnabled) => {
    const contextLimit = getAdaptiveContextLimit();
    const safetyBuffer = thinkingEnabled ? 768 : 512;
    const preferredMinimum = thinkingEnabled ? 512 : 256;
    const available = contextLimit - promptTokens - safetyBuffer;
    if (available <= 0) return 64;
    return clamp(available, Math.min(preferredMinimum, available), 4096);
  };
  
  const bottomRef = useRef(null);
  // Reading a long answer means scrolling up, and getting back down again used
  // to mean a lot of wheeling. The button only exists while there is somewhere
  // to go.
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const textareaRef = useRef(null);
  const completedDownloadRef = useRef("");
  const loadingModelRef = useRef(null);
  const chatMessagesRef = useRef(null);
  // The modification time of each file the agent has read, keyed by path, so a
  // later write can say "only if it is still this version" (see executeChatFolderActions).
  const readStateRef = useRef(new Map());

  const jumpToLatest = useCallback(() => {
    const container = chatMessagesRef.current;
    if (!container) return;
    container.scrollTo({ top: container.scrollHeight, behavior: "smooth" });
    followGenerationRef.current = true;
    setShowJumpToLatest(false);
  }, []);
  const prevMessagesLengthRef = useRef(0);
  const abortControllerRef = useRef(null);

  // rAF batching: accumulate token updates and flush once per frame
  const tokenBufferRef = useRef(null);
  const rafRef = useRef(null);
  const streamFlushTimerRef = useRef(null);
  const lastStreamPaintRef = useRef(0);
  const draftSaveTimerRef = useRef(null);
  const queueSaveTimerRef = useRef(null);
  const composerResizeRafRef = useRef(null);
  const draftLatestRef = useRef({ [draftStorageKey]: readChatDraft(draftStorageKey) });
  const queueStorageKey = `luke_chat_queue:${assistantMode}:${activeProject?.id || "general"}:${activeConversationId || "new"}`;

  const [attachments, setAttachments] = useState([]);
  const fileInputRef = useRef(null);

  // Chat folders: the user picks ONE folder, approves it by hand, and LUKE AI
  // may read inside it for this conversation only. The grant lives in the
  // server's memory and disappears when the app closes, so nothing is stored.
  const [chatFoldersByConversation, setChatFoldersByConversation] = useState({});
  const [folderPickerBusy, setFolderPickerBusy] = useState(false);
  const [folderApproval, setFolderApproval] = useState(null);
  const chatScopeRef = useRef(`chat_${Date.now()}`);
  const chatScope = activeConversationId || chatScopeRef.current;
  const chatFolders = chatFoldersByConversation[chatScope] || [];
  const audioTranscriptionChainRef = useRef(Promise.resolve());
  const supportsVision = Boolean(status.ready && status.settings?.supportsVision);
  const supportsThinking = Boolean(status.ready && status.settings?.supportsThinking);
  const deepThinkEnabled = status.ready
    ? status.settings?.enableThinking === true
    : textSettings?.enableThinking === true;
  const visionStatus = status.settings?.visionStatus || "Image input requires a matching mmproj projector file.";

  const resizeComposerInput = useCallback(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const maxHeight = 104;
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(textarea.scrollHeight, maxHeight)}px`;
    textarea.style.overflowY = textarea.scrollHeight > maxHeight ? "auto" : "hidden";
  }, []);

  const scheduleComposerResize = useCallback(() => {
    if (composerResizeRafRef.current !== null) return;
    composerResizeRafRef.current = requestAnimationFrame(() => {
      composerResizeRafRef.current = null;
      resizeComposerInput();
    });
  }, [resizeComposerInput]);

  const flushStreamBuffer = useCallback(() => {
    const pending = tokenBufferRef.current;
    if (pending) {
      const buffer = pending.render();
      setMessages((prev) => {
        const updated = [...prev];
        if (updated.length > 0 && updated[updated.length - 1].role === "assistant") {
          updated[updated.length - 1] = {
            ...updated[updated.length - 1],
            content: buffer.content,
            reasoning: buffer.reasoning,
            thinkingDuration: buffer.thinkingDuration,
            generationStats: buffer.stats,
          };
        }
        return updated;
      });
      tokenBufferRef.current = null;
      lastStreamPaintRef.current = performance.now();
    }
    rafRef.current = null;
    streamFlushTimerRef.current = null;
  }, []);

  const scheduleStreamPaint = useCallback(() => {
    if (streamFlushTimerRef.current || rafRef.current) return;
    const frameBudget = document.visibilityState === "visible" ? 40 : 160;
    const elapsed = performance.now() - lastStreamPaintRef.current;
    const delay = Math.max(0, frameBudget - elapsed);
    streamFlushTimerRef.current = setTimeout(() => {
      streamFlushTimerRef.current = null;
      if (document.visibilityState === "visible") rafRef.current = requestAnimationFrame(flushStreamBuffer);
      else flushStreamBuffer();
    }, delay);
  }, [flushStreamBuffer]);

  const cancelPendingStreamPaint = useCallback(() => {
    clearTimeout(streamFlushTimerRef.current);
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    streamFlushTimerRef.current = null;
    rafRef.current = null;
    tokenBufferRef.current = null;
  }, []);

  useEffect(() => () => cancelPendingStreamPaint(), [cancelPendingStreamPaint]);

  useEffect(() => () => {
    if (composerResizeRafRef.current !== null) cancelAnimationFrame(composerResizeRafRef.current);
  }, []);

  useLayoutEffect(() => {
    draftLatestRef.current[draftStorageKey] = readChatDraft(draftStorageKey);
    resizeComposerInput();
    setDraftAvailable(Boolean(readChatDraft(draftStorageKey).trim()));
  }, [draftStorageKey, resizeComposerInput]);

  useEffect(() => () => {
    clearTimeout(draftSaveTimerRef.current);
    const latestDraft = draftLatestRef.current[draftStorageKey];
    persistChatDraft(draftStorageKey, latestDraft);
  }, [draftStorageKey]);

  const updateComposerDraft = useCallback((value) => {
    draftLatestRef.current[draftStorageKey] = value;
    const hasText = Boolean(String(value || "").trim());
    setDraftAvailable((current) => current === hasText ? current : hasText);
    clearTimeout(draftSaveTimerRef.current);
    draftSaveTimerRef.current = setTimeout(() => {
      persistChatDraft(draftStorageKey, value);
    }, 240);
    scheduleComposerResize();
  }, [draftStorageKey, scheduleComposerResize]);

  const fillComposer = useCallback((value) => {
    if (!textareaRef.current) return;
    textareaRef.current.value = value;
    updateComposerDraft(value);
    textareaRef.current.focus();
  }, [updateComposerDraft]);

  const insertComposerValue = useCallback((value) => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const current = textarea.value;
    const next = current.replace(/(?:^|\s)([@/][^\s]*)$/, (match) => `${match.startsWith(" ") ? " " : ""}${value} `);
    fillComposer(next === current ? `${current}${current ? " " : ""}${value} ` : next);
    setComposerAssist("");
  }, [fillComposer]);

  useEffect(() => {
    const recovered = readRecoveredMessageQueue(queueStorageKey);
    setMessageQueue(recovered);
    setMessageQueuePaused(recovered.length > 0);
  }, [queueStorageKey]);

  useEffect(() => {
    clearTimeout(queueSaveTimerRef.current);
    queueSaveTimerRef.current = setTimeout(() => persistRecoverableMessageQueue(queueStorageKey, messageQueue), 300);
    return () => clearTimeout(queueSaveTimerRef.current);
  }, [messageQueue, queueStorageKey]);

  useEffect(() => {
    if (messageQueue.length === 0) setMessageQueuePaused(false);
  }, [messageQueue.length]);

  const isImage = (file) => {
    return /\.(jpe?g|png|webp)$/i.test(file.name) || file.type.startsWith("image/");
  };

  // Browsers can only decode jpeg/png/webp on a canvas. iPhone photos and some
  // macOS exports arrive as HEIC/HEIF/AVIF and would fail later with a cryptic
  // error, so they are recognised up front with an actionable message.
  const isUndecodableImage = (file) => {
    return /\.(heic|heif|heifs|hevc|avif|tiff?)$/i.test(file.name) ||
      ["image/heic", "image/heif", "image/avif", "image/tiff"].includes(String(file.type || "").toLowerCase());
  };

  const isTextFile = (file) => {
    return /\.(txt|md|csv|log|rtf|tex|diff|patch|properties|conf|cfg|js|jsx|ts|tsx|py|json|jsonl|css|scss|html|java|cpp|c|h|rs|go|sh|bat|ps1|xml|yaml|yml|toml|ini|env|sql|vue|svelte|php|rb|swift|kt|gradle|cmake)$/i.test(file.name) || /^(Dockerfile|Makefile)$/i.test(file.name) || file.type.startsWith("text/") || file.type === "application/rtf";
  };

  const isSpreadsheet = (file) => /\.xlsx$/i.test(file.name) || file.type === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  const isPdfFile = (file) => /\.pdf$/i.test(file.name) || file.type === "application/pdf";
  const isWordFile = (file) => /\.docx?$/i.test(file.name) || ["application/msword", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"].includes(file.type);
  const isPowerPointFile = (file) => /\.pptx$/i.test(file.name) || file.type === "application/vnd.openxmlformats-officedocument.presentationml.presentation";
  const isAudioFile = (file) => /\.(wav|mp3|m4a|aac|ogg|webm|flac)$/i.test(file.name) || file.type.startsWith("audio/");

  const transcribeAudioAttachment = async (file, attachmentId) => {
    if (file.size > MAX_ATTACHED_AUDIO_BYTES) throw new Error(`“${file.name}” exceeds the 100 MB audio attachment limit.`);
    const [speechStatus, speechModels] = await Promise.all([getSpeechStatus(), listSpeechModels()]);
    const installed = speechModels.filter((model) => model.installed);
    const selectedModel = speechSettings?.model || speechStatus.settings?.model || installed.find((model) => model.recommended)?.filename || installed[0]?.filename;
    if (!speechStatus.backendInstalled) throw new Error("Install the Speech transcription backend before attaching audio.");
    if (!selectedModel) throw new Error("Install a Whisper Speech model before attaching audio.");
    if (!speechStatus.ready || speechStatus.settings?.model !== selectedModel) {
      await startSpeech(selectedModel, {
        language: speechSettings?.language || "auto",
        threads: speechSettings?.threads || specs?.cpu_cores_physical || 4,
        backendPreference: speechSettings?.backendPreference || "auto",
      });
    }
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) throw new Error("Audio decoding is not available in this browser.");
    const audioContext = new AudioContextClass();
    let wavBlob;
    try {
      const decoded = await audioContext.decodeAudioData(await file.arrayBuffer());
      wavBlob = encodeAudioBufferAsWav(decoded);
    } finally {
      await audioContext.close();
    }
    const transcription = await transcribeSpeech(wavBlob, {
      model: selectedModel,
      language: speechSettings?.language || "auto",
      threads: speechSettings?.threads || specs?.cpu_cores_physical || 4,
      backendPreference: speechSettings?.backendPreference || "auto",
      translate: speechSettings?.translate === true,
      filename: file.name.replace(/\.[^.]+$/, ".wav"),
    });
    const content = String(transcription?.text || "").trim();
    if (!content) throw new Error(`No speech was detected in “${file.name}”.`);
    setAttachments((current) => current.map((attachment) => attachment.id === attachmentId
      ? { ...attachment, type: "document", transcript: true, content: content.slice(0, MAX_ATTACHED_TEXT_CHARS), truncated: content.length > MAX_ATTACHED_TEXT_CHARS, status: "ready" }
      : attachment));
  };

  const optimizeImageForVision = (file, maxSide = 1024, quality = 0.92) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
    reader.onload = () => {
      const originalDataUrl = reader.result;
      const img = new Image();
      img.onerror = () => reject(new Error(`Could not decode ${file.name}`));
      img.onload = () => {
        const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
        const width = Math.max(1, Math.round(img.width * scale));
        const height = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0, width, height);
        const sendDataUrl = canvas.toDataURL("image/jpeg", quality);
        resolve({
          previewDataUrl: originalDataUrl,
          sendDataUrl,
          originalWidth: img.width,
          originalHeight: img.height,
          width,
          height,
        });
      };
      img.src = originalDataUrl;
    };
    reader.readAsDataURL(file);
  });

  const addAttachmentFiles = (fileList) => {
    const files = Array.from(fileList || []);
    if (!files || files.length === 0) return;

    files.forEach((file) => {
      if (isAudioFile(file)) {
        const attachmentId = Math.random().toString(36).substring(7);
        setAttachments((prev) => [...prev, { id: attachmentId, file, type: "audio", name: file.name, status: "transcribing" }]);
        audioTranscriptionChainRef.current = audioTranscriptionChainRef.current.catch(() => {}).then(() => transcribeAudioAttachment(file, attachmentId)).catch((err) => {
          setAttachments((current) => current.filter((attachment) => attachment.id !== attachmentId));
          showAlert({ title: "Audio Transcription Failed", message: err.message || String(err), danger: true });
        });
      } else if (isUndecodableImage(file)) {
        showAlert({
          title: "Convert this image first",
          message: `“${file.name}” is in a format browsers cannot open (HEIC/HEIF/AVIF/TIFF). Open it in Preview and export it as JPEG or PNG, then attach it again.`,
          danger: false,
        });
        return;
      } else if (isImage(file)) {
        if (!supportsVision) {
          showAlert({ title: "Vision Model Required", message: `Load a vision-capable model to analyze image “${file.name}”. Text, code and spreadsheet files can still be attached with the current model.`, danger: false });
          return;
        }
        optimizeImageForVision(file)
          .then((image) => {
          setAttachments((prev) => [
            ...prev,
            {
              id: Math.random().toString(36).substring(7),
              file,
              type: "image",
              name: file.name,
                dataUrl: image.previewDataUrl,
                sendDataUrl: image.sendDataUrl,
                width: image.width,
                height: image.height,
                originalWidth: image.originalWidth,
                originalHeight: image.originalHeight,
            },
          ]);
          })
          .catch((err) => {
            showAlert({ title: "Image Error", message: err.message || String(err), danger: true });
          });
      } else if (isPdfFile(file)) {
        extractPdfText(file).then((content) => {
          if (!content) throw new Error(`No selectable text was found in “${file.name}”. Scanned PDFs need OCR support.`);
          setAttachments((prev) => [...prev, { id: Math.random().toString(36).substring(7), file, type: "document", name: file.name, content: content.slice(0, MAX_ATTACHED_TEXT_CHARS), truncated: content.length > MAX_ATTACHED_TEXT_CHARS }]);
        }).catch((err) => showAlert({ title: "PDF Reading Failed", message: err.message || String(err), danger: true }));
      } else if (isWordFile(file)) {
        extractWordText(file).then(({ content, legacy }) => {
          if (!content) throw new Error(`No readable text was found in “${file.name}”. Try saving this legacy document as DOCX.`);
          setAttachments((prev) => [...prev, { id: Math.random().toString(36).substring(7), file, type: "document", name: file.name, content: content.slice(0, MAX_ATTACHED_TEXT_CHARS), truncated: content.length > MAX_ATTACHED_TEXT_CHARS, legacyWord: legacy }]);
          if (legacy) showAlert({ title: "Legacy DOC attached", message: "Text was recovered from the older DOC format. For the most accurate layout and text, save it as DOCX.", danger: false });
        }).catch((err) => showAlert({ title: "Word Reading Failed", message: err.message || String(err), danger: true }));
      } else if (isPowerPointFile(file)) {
        extractPowerPointText(file).then((content) => {
          if (!content) throw new Error(`No readable slide text was found in “${file.name}”.`);
          setAttachments((prev) => [...prev, { id: Math.random().toString(36).substring(7), file, type: "document", name: file.name, content: content.slice(0, MAX_ATTACHED_TEXT_CHARS), truncated: content.length > MAX_ATTACHED_TEXT_CHARS }]);
        }).catch((err) => showAlert({ title: "PowerPoint Reading Failed", message: err.message || String(err), danger: true }));
      } else if (isSpreadsheet(file)) {
        readXlsxFile(file).then((sheets) => {
          const content = sheets.map((sheet) => `[Sheet: ${sheet.sheet}]\n${sheet.data.map((row) => row.map((cell) => String(cell ?? "").replace(/\t|\r?\n/g, " ")).join("\t")).join("\n")}`).join("\n\n");
          setAttachments((prev) => [...prev, { id: Math.random().toString(36).substring(7), file, type: "document", name: file.name, content: content.slice(0, MAX_ATTACHED_TEXT_CHARS), truncated: content.length > MAX_ATTACHED_TEXT_CHARS }]);
        }).catch((err) => showAlert({ title: "Spreadsheet Error", message: err.message || String(err), danger: true }));
      } else if (isZipFile(file)) {
        const archiveId = Math.random().toString(36).substring(7);
        setAttachments((prev) => [...prev, { id: archiveId, file, type: "archive", name: file.name, status: "reading" }]);
        (async () => {
          try {
            if (Number(file.size || 0) > ZIP_MAX_BYTES) {
              const error = new Error(
                `“${file.name}” is ${Math.round(Number(file.size || 0) / (1024 * 1024))} MB. ZIP attachments are limited to ${describeZipLimit(ZIP_MAX_BYTES)}.`
              );
              error.code = "ZIP_TOO_LARGE";
              throw error;
            }
            const { default: JSZip } = await import("jszip");
            const archive = await extractZipAttachment(file, { JSZip, maxBytes: ZIP_MAX_BYTES });
            setAttachments((prev) =>
              prev.map((attachment) =>
                attachment.id === archiveId
                  ? {
                      ...attachment,
                      type: "document",
                      status: "ready",
                      content: archive.content.slice(0, MAX_ATTACHED_TEXT_CHARS),
                      truncated: archive.truncated || archive.content.length > MAX_ATTACHED_TEXT_CHARS,
                      archive: { entries: archive.entries, included: archive.included, skipped: archive.skipped },
                    }
                  : attachment
              )
            );
          } catch (err) {
            setAttachments((current) => current.filter((attachment) => attachment.id !== archiveId));
            showAlert({ title: "ZIP Error", message: err.message || String(err), danger: true });
          }
        })();
      } else if (isTextFile(file)) {
        if (file.size > MAX_ATTACHED_TEXT_CHARS * 4) {
          showAlert({ title: "File Too Large", message: `“${file.name}” is too large to attach safely. Add its folder to the Project and ask Work Chat to inspect the file directly.`, danger: false });
          return;
        }
        const reader = new FileReader();
        reader.onload = (event) => {
          const content = String(event.target.result || "");
          setAttachments((prev) => [
            ...prev,
            {
              id: Math.random().toString(36).substring(7),
              file,
              type: "document",
              name: file.name,
              content: content.slice(0, MAX_ATTACHED_TEXT_CHARS),
              truncated: content.length > MAX_ATTACHED_TEXT_CHARS,
            },
          ]);
        };
        reader.readAsText(file);
      } else {
        showAlert({
          title: "Unsupported File",
          message: `File "${file.name}" is not supported yet. Select an image, common audio file, PDF, Word, PowerPoint, XLSX spreadsheet, ZIP archive (up to ${describeZipLimit(ZIP_MAX_BYTES)}), or a text/code/config file.`,
          danger: true,
        });
      }
    });

  };

  const handleFileChange = (event) => {
    addAttachmentFiles(event.target.files);
    event.target.value = "";
  };

  useEffect(() => {
    loadingModelRef.current = loadingModel;
  }, [loadingModel]);


  const buildTextStartOptions = (settings) => ({
    threads: settings?.threads || specs?.cpu_cores_physical || 4,
    contextSize: getHardwareContextTarget(),
    gpuLayers: settings?.gpuLayers ?? -1,
    enableThinking: settings?.enableThinking === true,
    flashAttn: settings?.flashAttn,
    cacheTypeK: settings?.cacheTypeK,
    cacheTypeV: settings?.cacheTypeV,
    mlock: settings?.mlock,
    mmap: settings?.mmap,
    cachePrompt: settings?.cachePrompt,
    defragThold: settings?.defragThold,
    batchSize: settings?.batchSize,
    ubatchSize: settings?.ubatchSize,
    performanceProfile: settings?.performanceProfile,
    preferredBackend: settings?.preferredBackend,
  });

  const handleThinkingToggle = async () => {
    const enabled = !deepThinkEnabled;
    const nextSettings = { ...textSettings, enableThinking: enabled };

    if (!status.ready || !status.settings?.model) {
      setTextSettings(nextSettings);
      return;
    }

    const reload = await showConfirm({
      title: enabled ? "Reload With DeepThink?" : "Reload Without DeepThink?",
      message: "Changing DeepThink requires reloading the text model before it affects new replies. Reload now, or skip and keep the currently loaded model as-is?",
      confirmLabel: "Reload",
      cancelLabel: "Skip",
    });
    if (!reload) return;

    setIsBusy(true);
    try {
      setTextSettings(nextSettings);
      await stopLlm();
      const result = await startLlm(status.settings.model, buildTextStartOptions(nextSettings));
      setStatus({ ...status, ...result, ready: true, running: true, settings: result.settings });
    } catch (err) {
      showAlert({ title: "Text Model Reload Failed", message: err.message || String(err), danger: true });
    } finally {
      setIsBusy(false);
    }
  };

  useEffect(() => {
    if (!supportsVision) {
      setAttachments((current) => current.filter((attachment) => attachment.type !== "image"));
    }
  }, [supportsVision]);

  // Load conversation messages when activeConversationId changes
  useEffect(() => {
    if (isBusy) return;
    if (activeConversationId) {
      const conv = conversations.find(c => c.id === activeConversationId);
      if (conv) {
        setMessages(conv.messages);
        if (conv.model && models.some(m => m.filename === conv.model)) {
          setSelectedModel(conv.model);
        }
        const contextLimit = getAdaptiveContextLimit();
        const reservedSystemTokens = estimateTokens(
          textSettings?.systemPrompt || "You are a helpful local AI assistant.",
        ) + 16;
        const managedContext = compactConversationContext(
          conv.messages,
          contextLimit,
          reservedSystemTokens,
        );
        const total = managedContext.messages.reduce((sum, m) => {
          const text = Array.isArray(m.content)
            ? m.content.map(c => c.text || "").join(" ")
            : (m.content || "");
          return sum + estimateTokens(text) + estimateTokens(m.reasoning || "");
        }, reservedSystemTokens);
        setTokenUsage({
          prompt_tokens: Math.round(total * 0.7),
          completion_tokens: Math.round(total * 0.3),
          total_tokens: total
        });
        setMemoryStatus({
          compressed: managedContext.compressed,
          archivedCount: managedContext.archivedCount,
          activeMessageCount: managedContext.activeMessageCount,
          conversationId: activeConversationId,
        });
      }
    } else {
      setMessages([]);
      setTokenUsage({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
      setMemoryStatus({ compressed: false, archivedCount: 0, activeMessageCount: 0 });
    }
  }, [activeConversationId, conversations, models, isBusy]);

  const refresh = useCallback(async () => {
    const [nextModels, nextStatus] = await Promise.all([listLlmModels(), getLlmStatus()]);
    const selectableModels = nextModels.filter((model) => !model.isProjector);
    setModels(selectableModels);
    setStatus(nextStatus);
    const active = nextStatus.settings?.model;
    setSelectedModel((current) => {
      const saved = localStorage.getItem("selectedLlmModel");
      const savedExists = selectableModels.some((m) => m.filename === saved);
      return active || current || (savedExists ? saved : "") || selectableModels[0]?.filename || "";
    });
  }, []);

  useEffect(() => {
    refresh().catch(() => {});
    const timer = setInterval(() => {
      getLlmStatus().then((nextStatus) => {
        setStatus(nextStatus);
        // If it suddenly loaded or became ready externally, update selection and reset loading states
        if (nextStatus.ready && nextStatus.settings?.model) {
          setSelectedModel(nextStatus.settings.model);
          setLoadingModel(null);
        }
      }).catch(() => {});
      getDownloadProgress().then((state) => {
        if (state.kind === "text" && (state.active || state.error || state.progress === 100)) {
          const completionKey = `${state.filename || ""}:${state.downloadedBytes || 0}`;
          if (!state.active && !state.error && completedDownloadRef.current !== completionKey) {
            completedDownloadRef.current = completionKey;
            refresh().catch(() => {});
          }
        }
      }).catch(() => {});
    }, 1500);
    return () => clearInterval(timer);
  }, [refresh]);

  const handleStopGeneration = () => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    // LUKE_AI_TEXT_MODEL_ARENA_STOP_V1
    if (arenaAbortRef.current) {
      arenaAbortRef.current.abort();
      arenaAbortRef.current = null;
    }
    if (arenaRunning) {
      setArenaRunning(false);
      stopModelArenaGeneration(activeConversationId).catch(() => {});
    }
  };

  useEffect(() => {
    const container = chatMessagesRef.current;
    if (!container) return;

    const len = messages.length;
    const prevLen = prevMessagesLengthRef.current;
    prevMessagesLengthRef.current = len;

    const lastMessage = messages[len - 1];
    const isNewUserMessage = len > prevLen && lastMessage?.role === "user";
    // Scroll only the message pane. Element.scrollIntoView can scroll the
    // document and move the full LUKE workspace above the viewport.
    const scrollMessagesToBottom = (behavior) => {
      container.scrollTo({ top: container.scrollHeight, behavior });
    };

    if (isNewUserMessage) {
      scrollMessagesToBottom("smooth");
    } else if (followGenerationRef.current) {
      // Streaming updates already arrive several times per second. Immediate
      // scrolling avoids stacking smooth-scroll animations on the main thread,
      // keeping the composer responsive while the response grows.
      scrollMessagesToBottom("auto");
    } else {
      const threshold = 150;
      const isNearBottom = container.scrollHeight - container.scrollTop - container.clientHeight <= threshold;
      if (isNearBottom) {
        scrollMessagesToBottom("smooth");
      }
    }
  }, [messages, isBusy, loadingModel]);

  const handleModelChange = async (filename) => {
    if (!filename) {
      if (status.ready) {
        setIsBusy(true);
        try {
          await stopLlm();
          setStatus((prev) => ({ ...prev, ready: false, running: false }));
          setSelectedModel("");
          setMessages([]);
          setTokenUsage({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
        } catch (err) {
          showAlert({ title: "Unload Failed", message: err.message || String(err), danger: true });
        } finally {
          setIsBusy(false);
        }
      }
      return;
    }

    setSelectedModel(filename);
    localStorage.setItem("selectedLlmModel", filename);
    // A manual pick belongs to the slot the user is in: Chat keeps a chat model,
    // Work keeps a coding model, and the next switch reloads the right one.
    const pickedSlot = assistantMode === "work" ? "work" : "chat";
    setActiveSlot(pickedSlot);
    saveTextProfile(pickedSlot, { model: filename })
      .then((data) => {
        if (data?.ok) setTextProfileState(data);
      })
      .catch(() => {});
    setIsBusy(true);
    setLoadingModel(filename);
    try {
      // Unload active image engine if running
      if (setActiveModel) setActiveModel(null);
      if (setServerRunning) setServerRunning(false);

      const result = await startLlm(filename, {
        threads: textSettings?.threads || specs?.cpu_cores_physical || 4,
        contextSize: getHardwareContextTarget(),
        gpuLayers: textSettings?.gpuLayers ?? -1,
        enableThinking: textSettings?.enableThinking === true,
        flashAttn: textSettings?.flashAttn,
        cacheTypeK: textSettings?.cacheTypeK,
        cacheTypeV: textSettings?.cacheTypeV,
        mlock: textSettings?.mlock,
        mmap: textSettings?.mmap,
        cachePrompt: textSettings?.cachePrompt,
        defragThold: textSettings?.defragThold,
        batchSize: textSettings?.batchSize,
        ubatchSize: textSettings?.ubatchSize,
        performanceProfile: textSettings?.performanceProfile,
        preferredBackend: textSettings?.preferredBackend,
      });
      setStatus({ ...status, ...result, ready: true, running: true, settings: result.settings });
      setMessages([]);
      setTokenUsage({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
      // Same sentence the terminal printed, so the screen and the log cannot
      // disagree about how long it took. And, if the wait was long enough to be
      // worth avoiding, the offer to fix it sits next to the number.
      setCacheOffer(null);
      setCacheCopy(null);
      setCacheStarted(false);
      setCacheError("");
      try {
        const after = await getLlmStatus();
        const lastLoad = after?.lastLoad || null;
        setLastLoadNote(lastLoad?.message ? lastLoad : null);
        const slow = Number(lastLoad?.elapsedMs) >= LOAD_WORTH_CACHING_MS && lastLoad?.cached !== true;
        if (slow) {
          const cacheResponse = await fetch("/api/model-cache/status", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ useInternalDisk: true }),
          });
          const cacheData = await cacheResponse.json();
          const plans = cacheData?.result?.plans || [];
          const plan = plans.find((entry) => entry.kind !== "image" && String(entry.source).split("/").pop() === filename);
          if (plan && plan.external !== false && !plan.cached) setCacheOffer({ source: plan.source, plan });
        }
      } catch {
        // No offer is better than a broken one.
      }
    } catch (err) {
      if (loadingModelRef.current === filename) {
        showAlert({ title: "Text Model Load Failed", message: err.message, danger: true });
      }
    } finally {
      setLoadingModel(null);
      setIsBusy(false);
    }
  };

  useEffect(() => {
    if (!loadingModel) {
      setLoadProgress(null);
      return undefined;
    }
    let active = true;
    const tick = async () => {
      try {
        const status = await getLlmStatus();
        // The measured duration rides along with the progress: what the disk
        // said this read would cost, so the spinner has a number instead of
        // "depending on model size and hardware speed".
        if (active) {
          setLoadProgress(status?.loading ? { ...status.loading, outlook: status.loadOutlook || null } : null);
        }
      } catch {
        if (active) setLoadProgress(null);
      }
    };
    void tick();
    const timer = window.setInterval(tick, 1500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [loadingModel]);

  // One click, then the copy runs on the server — the same endpoint the model
  // card uses — so leaving the chat does not abandon it.
  const startCacheCopy = async () => {
    if (!cacheOffer?.source) return;
    setCacheStarted(true);
    setCacheError("");
    try {
      const response = await fetch("/api/model-cache/prime", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: cacheOffer.source, scope: "text", useInternalDisk: true }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "The copy could not be started.");
    } catch (error) {
      setCacheStarted(false);
      setCacheError(error instanceof Error ? error.message : String(error));
    }
  };

  useEffect(() => {
    if (!cacheStarted) return undefined;
    let active = true;
    const tick = async () => {
      try {
        const response = await fetch("/api/model-cache/status", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ useInternalDisk: true }),
        });
        const data = await response.json();
        const copy = data?.result?.copy || null;
        if (!active) return;
        if (copy?.error) {
          setCacheStarted(false);
          setCacheError(String(copy.error));
          return;
        }
        if (copy) setCacheCopy(copy);
        if (copy?.done) setCacheStarted(false);
      } catch {
        // A poll that fails is retried by the next tick.
      }
    };
    void tick();
    const timer = window.setInterval(tick, 3000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [cacheStarted]);

  const cacheProgressText = (() => {
    if (!cacheCopy) return "Starting the copy…";
    const total = Number(cacheCopy.totalBytes) || 0;
    const copied = Number(cacheCopy.copiedBytes) || 0;
    const gb = (bytes) => (Math.max(0, Number(bytes) || 0) / 1024 ** 3).toFixed(1);
    const rate = Number(cacheCopy.bytesPerSecond) || 0;
    const left = rate > 0 && total > copied ? Math.round((total - copied) / rate) : 0;
    const leftText = left >= 60
      ? `about ${Math.floor(left / 60)} min ${left % 60} s left`
      : left > 0 ? `about ${left} s left` : "";
    return total > 0 ? `Copying ${gb(copied)} of ${gb(total)} GB${leftText ? ` · ${leftText}` : ""}` : "Copying…";
  })();

  useEffect(() => {
    let active = true;

    const load = async () => {
      try {
        const response = await fetch("/api/text-runtime/remote-provider/status", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        });

        const data = await response.json();

        if (!active || !data?.ok) return;

        const providers = data.provider?.providers || [];

        setCloudChain(
          (data.provider?.chain || []).map(
            (providerId) => providers.find((item) => item.id === providerId)?.label || providerId,
          ),
        );
      } catch {
        if (active) setCloudChain([]);
      }
    };

    void load();

    return () => {
      active = false;
    };
  }, [assistantMode]);

  useEffect(() => {
    let active = true;
    getTextProfiles()
      .then((data) => {
        if (active && data?.ok) setTextProfileState(data);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  // Switching between Chat and Work makes that slot resident. When both slots
  // name the same GGUF the server answers switched:false and nothing reloads;
  // when a slot has no model saved the activation is refused and the existing
  // picker stays in charge, so nobody's current setup changes under them.
  useEffect(() => {
    const slot = assistantMode === "work" ? "work" : "chat";
    let cancelled = false;
    (async () => {
      try {
        const result = await activateTextProfile(slot);
        if (cancelled || !result?.ok) return;
        setActiveSlot(slot);
        if (result.model) {
          setSelectedModel(result.model);
          localStorage.setItem("selectedLlmModel", result.model);
        }
        if (result.profiles) {
          setTextProfileState((prev) => (prev ? { ...prev, profiles: result.profiles, activeProfile: slot } : prev));
        }
      } catch (_) {
        if (!cancelled) setActiveSlot("");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [assistantMode]);

  useEffect(() => {
    const configuredWorkModel = textProfileState?.profiles?.work?.model || "";
    if (assistantMode !== "work" || configuredWorkModel || !selectedModel || isWorkReadyModel(selectedModel)) {
      setWorkModelNotice("");
      return;
    }
    if (cloudChain.length > 0) {
      setWorkModelNotice(
        `Work will answer through ${cloudChain[0]}${
          cloudChain.length > 1 ? `, falling back to ${cloudChain.slice(1).join(" then ")}` : ""
        }. ${selectedModel} stays loaded for chat and as the last resort.`,
      );
      return;
    }
    const ramGb = Math.max(0, Number(specs?.ram_total_gb) || 0);
    const best = recommendWorkModel(ramGb);
    if (!best) {
      setWorkModelNotice("");
      return;
    }
    const memory = ramGb > 0 ? `this machine's ${ramGb} GB` : "a machine with enough memory";
    setWorkModelNotice(
      ramGb > 0 && best.minMemoryGb > ramGb
        ? `Work needs a model trained for tools, and the smallest one that does the job needs ${best.minMemoryGb} GB — this machine has ${ramGb} GB. ${selectedModel} will write the tools out as text instead of using them; Work mode is not going to work well until there is more memory or a cloud model.`
        : `Work needs a model trained for tools. ${selectedModel} is small enough that it writes the tools out as text instead of using them — install ${best.name} (${best.approxSize}, needs ${best.minMemoryGb} GB) for ${memory} and Work stops needing babysitting. Or connect a cloud provider in Settings and Work will use that model instead.`,
    );
  }, [assistantMode, selectedModel, specs, cloudChain, textProfileState]);

  const handleCancelLlmLoad = async () => {
    try {
      await stopLlm();
    } catch (_) {}
    setLoadingModel(null);
    setIsBusy(false);
    setSelectedModel("");
  };

  // ── Text Model Arena ──────────────────────────────────────────────────────
  // LUKE_AI_TEXT_MODEL_ARENA_LOGIC_V1

  const refreshArenaStatus = useCallback(async () => {
    try {
      const nextStatus = await getModelArenaStatus();
      setArenaStatus({
        instances: nextStatus.instances || [],
        feedback: nextStatus.feedback || {},
        maximumModels: Number(nextStatus.maximumModels || 3),
        minimumModels: Number(nextStatus.minimumModels || 2),
        installed: nextStatus.installed || [],
        capacity: nextStatus.capacity || null,
      });
    } catch (_) {}
  }, []);

  useEffect(() => {
    let cancelled = false;
    getModelArenaPolicy()
      .then((policy) => {
        if (!cancelled) setArenaPolicy(policy || {});
      })
      .catch(() => {});
    refreshArenaStatus();
    const timer = setInterval(refreshArenaStatus, 4000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [refreshArenaStatus]);

  // Remember the arena setup between sessions.
  useEffect(() => {
    try {
      localStorage.setItem("luke-arena-enabled", arenaEnabled ? "true" : "false");
      localStorage.setItem("luke-arena-model-ids", JSON.stringify(arenaSelectedIds));
    } catch (_) {}
  }, [arenaEnabled, arenaSelectedIds]);

  // Pre-select two models the first time the library is loaded so the arena is
  // usable immediately instead of requiring manual setup.
  useEffect(() => {
    if (arenaSelectedIds.length > 0 || models.length < 2) return;
    const maximum = Number(arenaPolicy?.selection?.maximumModels || 3);
    const preferred = models.find((model) => model.filename === selectedModel) || models[0];
    const others = models.filter((model) => model.filename !== preferred.filename);
    setArenaSelectedIds([preferred.filename, ...others.slice(0, Math.max(0, Math.min(maximum, 2) - 1)).map((model) => model.filename)]);
  }, [models, selectedModel, arenaSelectedIds, arenaPolicy]);

  const handleArenaPolicyChange = useCallback(async (patch) => {
    setArenaPolicy((current) => ({
      ...(current || {}),
      selection: { ...(current?.selection || {}), ...(patch.selection || {}) },
      judge: { ...(current?.judge || {}), ...(patch.judge || {}) },
    }));
    try {
      const saved = await updateModelArenaPolicy(patch);
      setArenaPolicy(saved || {});
    } catch (err) {
      console.warn("[arena] policy update failed", err);
    }
  }, []);

  const handleArenaToggleModel = useCallback((filename) => {
    const maximum = Number(arenaPolicy?.selection?.maximumModels || 3);
    setArenaSelectedIds((current) => {
      if (current.includes(filename)) return current.filter((id) => id !== filename);
      if (current.length >= maximum) return current;
      return [...current, filename];
    });
  }, [arenaPolicy]);

  const handleArenaPreload = async () => {
    if (arenaSelectedIds.length === 0) return;
    setArenaLoadingIds([...arenaSelectedIds]);
    try {
      const result = await loadModelArenaModels(arenaSelectedIds);
      setArenaWarnings(result.warnings || []);
      if ((result.failures || []).length > 0) {
        await showAlert({
          title: "Some arena models did not load",
          message: result.failures.map((failure) => `${failure.modelId}: ${failure.error}`).join("\n"),
          danger: false,
        });
      }
    } catch (err) {
      showAlert({ title: "Arena Load Failed", message: err.message || String(err), danger: true });
    } finally {
      setArenaLoadingIds([]);
      await refreshArenaStatus();
    }
  };

  const handleArenaUnloadAll = async () => {
    try {
      await unloadAllModelArenaModels();
      setArenaWarnings([]);
    } catch (err) {
      showAlert({ title: "Unload Failed", message: err.message || String(err), danger: true });
    } finally {
      await refreshArenaStatus();
    }
  };

  const handleArenaStop = async () => {
    if (arenaAbortRef.current) {
      arenaAbortRef.current.abort();
      arenaAbortRef.current = null;
    }
    setArenaRunning(false);
    try {
      await stopModelArenaGeneration(activeConversationId);
    } catch (_) {}
  };

  const handleArenaRate = useCallback(async (modelId, rating) => {
    try {
      await submitModelArenaChoice({ modelId, rating });
      await refreshArenaStatus();
    } catch (_) {}
  }, [refreshArenaStatus]);

  const handleArenaUseAnswer = useCallback(async (modelId) => {
    const candidate = (arenaEvaluation?.responses || []).find((response) => response.modelId === modelId);
    if (!candidate || !candidate.content) return;

    const updated = [...messages];
    for (let index = updated.length - 1; index >= 0; index -= 1) {
      if (updated[index].role !== "assistant") continue;
      updated[index] = {
        ...updated[index],
        content: candidate.content,
        arena: {
          ...(updated[index].arena || {}),
          modelId: candidate.modelId,
          score: candidate.score,
          rank: candidate.rank,
          chosen: true,
        },
      };
      break;
    }
    setMessages(updated);
    if (activeConversationId) saveConversationState(activeConversationId, updated, selectedModel);

    setArenaChosenModelId(modelId);
    try {
      await submitModelArenaChoice({ modelId, chosen: true });
      await refreshArenaStatus();
    } catch (_) {}
  }, [arenaEvaluation, messages, activeConversationId, saveConversationState, selectedModel, refreshArenaStatus]);

  /**
   * Runs one arena round: every selected model answers the same prompt in
   * parallel, the evaluator ranks the answers, and the best answer is written
   * into the conversation as the assistant reply.
   */
  const runArenaRound = async ({ convId, baseMessages, requestMessages, generationOptions }) => {
    const modelIds = arenaSelectedIds.slice(0, Number(arenaPolicy?.selection?.maximumModels || 3));
    if (modelIds.length < 2) {
      showAlert({
        title: "Select more models",
        message: "Multi-Model Arena needs at least two text models selected.",
        danger: false,
      });
      setIsBusy(false);
      return;
    }

    const controller = new AbortController();
    arenaAbortRef.current = controller;
    setArenaRunning(true);
    setArenaResults({});
    setArenaEvaluation(null);
    setArenaChosenModelId(null);
    setArenaLoadingIds([...modelIds]);
    let completedEvaluation = null;

    try {
      await streamModelArena({
        modelIds,
        messages: requestMessages,
        conversationId: convId,
        options: generationOptions,
        signal: controller.signal,
        onEvent: (eventName, payload) => {
          if (eventName === "arena-ready") {
            setArenaLoadingIds([]);
            setArenaWarnings(payload.warnings || []);
            if ((payload.failures || []).length > 0) {
              console.warn("[arena] some models failed to load", payload.failures);
            }
            return;
          }
          if (eventName === "model-start") {
            setArenaResults((current) => ({
              ...current,
              [payload.modelId]: { content: "", status: "generating", error: null },
            }));
            return;
          }
          if (eventName === "model-delta") {
            setArenaResults((current) => ({
              ...current,
              [payload.modelId]: {
                content: `${current[payload.modelId]?.content || ""}${payload.content || ""}`,
                status: "generating",
                error: null,
              },
            }));
            return;
          }
          if (eventName === "model-complete") {
            setArenaResults((current) => ({
              ...current,
              [payload.modelId]: { content: payload.content || "", status: "completed", error: null },
            }));
            return;
          }
          if (eventName === "model-error" || eventName === "model-stopped") {
            setArenaResults((current) => ({
              ...current,
              [payload.modelId]: {
                content: current[payload.modelId]?.content || "",
                status: eventName === "model-stopped" ? "stopped" : "failed",
                error: payload.error || null,
              },
            }));
            return;
          }
          if (eventName === "arena-complete") {
            completedEvaluation = payload.evaluation || null;
            if (payload.evaluation) setArenaEvaluation(payload.evaluation);
            return;
          }
          if (eventName === "error") {
            throw new Error(payload.error || "Arena generation failed.");
          }
        },
      });

      await refreshArenaStatus();

      const evaluation = completedEvaluation;
      const winner = evaluation?.winner
        || (evaluation?.responses || []).find((response) => response.status === "completed" && response.content);

      if (!winner || !winner.content) {
        throw new Error("No model produced an answer for this prompt.");
      }

      const finalMessages = [
        ...baseMessages,
        {
          role: "assistant",
          content: winner.content,
          generationStats: {
            status: "complete",
            tokens: winner.usage?.completion_tokens || 0,
            tokensPerSecond: 0,
            seconds: (winner.durationMs || 0) / 1000,
          },
          arena: {
            source: "model-arena",
            modelId: winner.modelId,
            modelIds,
            score: winner.score,
            rank: winner.rank,
            metrics: winner.metrics || null,
            basis: winner.basis || "heuristic",
            judgeUsed: Boolean(evaluation?.judge?.used),
            judgeModelId: evaluation?.judge?.judgeModelId || null,
            best: true,
          },
        },
      ];

      setMessages(finalMessages);
      saveConversationState(convId, finalMessages, selectedModel);
      setArenaChosenModelId(winner.modelId);
      try {
        await submitModelArenaChoice({ modelId: winner.modelId, chosen: true });
      } catch (_) {}
    } catch (err) {
      if (err.name !== "AbortError") {
        showAlert({ title: "Arena Failed", message: err.message || String(err), danger: true });
      }
    } finally {
      arenaAbortRef.current = null;
      setArenaRunning(false);
      setArenaLoadingIds([]);
      setIsBusy(false);
    }
  };

  const revokeChatFolder = async (folder, { silent = false } = {}) => {
    setChatFoldersByConversation((current) => {
      const next = { ...current };
      const remaining = (next[chatScope] || []).filter((entry) => entry.root !== folder.root);
      if (remaining.length) next[chatScope] = remaining;
      else delete next[chatScope];
      return next;
    });
    try {
      await fetch("/api/chat/folder/revoke", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: chatScope, grantId: folder.grantId }),
      });
    } catch (error) {
      if (!silent) console.warn("Could not revoke the folder grant:", error);
    }
  };

  const chooseChatFolder = async () => {
    if (folderPickerBusy) return;
    setFolderPickerBusy(true);
    try {
      const response = await fetch("/api/storage/choose-folder", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: "Choose the folder LUKE AI may read in this chat",
          purpose: "chat-folder-read",
          conversationId: chatScope,
        }),
      });
      const data = await response.json();
      if (!response.ok) {
        if (data.cancelled) return;
        throw new Error(data.error || "Could not choose folder.");
      }
      const selectedPath = String(data.selectedPath || "").trim();
      if (!selectedPath) return;
      if (chatFolders.some((folder) => folder.root === selectedPath)) return;
      setFolderApproval({
        root: selectedPath,
        name: selectedPath.split(/[\\/]/).filter(Boolean).pop() || selectedPath,
        canWrite: true,
      });
    } catch (error) {
      showAlert({ title: "Folder Picker Failed", message: error instanceof Error ? error.message : String(error), danger: true });
    } finally {
      setFolderPickerBusy(false);
    }
  };

  const approveChatFolder = async () => {
    const pending = folderApproval;
    if (!pending || folderPickerBusy) return;
    setFolderPickerBusy(true);
    try {
      const response = await fetch("/api/chat/folder/grant", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: chatScope, root: pending.root, canWrite: pending.canWrite === true }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not grant folder access.");
      const root = String(data.root || pending.root);
      let files = [];
      try {
        const treeResponse = await fetch("/api/chat/folder/tree", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ conversationId: chatScope, root, grantId: data.grantId, path: "", recursive: true }),
        });
        const treeData = await treeResponse.json();
        if (treeResponse.ok) files = (treeData.files || []).slice(0, 300);
      } catch (error) {
        console.warn("Could not list the approved folder:", error);
      }
      setChatFoldersByConversation((current) => ({
        ...current,
        [chatScope]: [...(current[chatScope] || []), { root, grantId: data.grantId, name: pending.name, files, canWrite: data.canWrite === true }],
      }));
      setFolderApproval(null);
    } catch (error) {
      showAlert({ title: "Folder Access Failed", message: error instanceof Error ? error.message : String(error), danger: true });
    } finally {
      setFolderPickerBusy(false);
    }
  };

  const handleNewChat = () => {
    (chatFoldersByConversation[chatScope] || []).forEach((folder) => void revokeChatFolder(folder, { silent: true }));
    chatScopeRef.current = `chat_${Date.now()}`;
    setActiveConversationId(null);
  };

  // ── Work agent run ──────────────────────────────────────────────────────
  // One run per task: a shadow backup of every file the agent touches, a plan
  // it keeps in view, and one diff to review before anything is kept.
  const workRunIdRef = useRef(null);
  const checkPlanRef = useRef({ root: null, commands: [] });
  const [workTasks, setWorkTasks] = useState([]);

  // A plan the model wrote as markdown rather than as update_tasks: the
  // terminal recognises it and hands the steps here, which is where the model
  // meant them to go.
  const handleTerminalPlan = useCallback((tasks) => {
    const normalised = (Array.isArray(tasks) ? tasks : []).slice(0, 24).filter((task) => String(task?.text || "").trim());
    setWorkTasks(normalised);
    return normalised.length;
  }, []);
  const [workReview, setWorkReview] = useState(null);
  const [showWorkAgent, setShowWorkAgent] = useState(false);
  const [workAgentBusy, setWorkAgentBusy] = useState(false);

  const ensureWorkRun = useCallback(async (label) => {
    const root = (activeProject?.sourceFolders || [])[0];
    if (!root || !activeProject?.id) return null;
    if (workRunIdRef.current) return workRunIdRef.current;
    try {
      const response = await fetch("/api/work/run/begin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: activeProject.id,
          root,
          grantId: activeProject?.folderGrants?.[root],
          label: String(label || "").slice(0, 160),
        }),
      });
      const data = await response.json();
      if (response.ok && data?.result?.runId) {
        workRunIdRef.current = data.result.runId;
        return workRunIdRef.current;
      }
    } catch (_) {}
    return null;
  }, [activeProject]);

  /** Which verification commands this project has — the model needs the ids. */
  const loadCheckPlan = useCallback(async () => {
    const root = (activeProject?.sourceFolders || [])[0];
    if (!root || !activeProject?.id) return [];
    if (checkPlanRef.current.root === root && checkPlanRef.current.commands.length) {
      return checkPlanRef.current.commands;
    }
    try {
      const response = await fetch("/api/work/check/plan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId: activeProject.id, root, grantId: activeProject?.folderGrants?.[root] }),
      });
      const data = await response.json();
      const commands = Array.isArray(data?.commands) ? data.commands : [];
      checkPlanRef.current = { root, commands };
      return commands;
    } catch (_) {
      return [];
    }
  }, [activeProject]);

  const refreshWorkReview = useCallback(async () => {
    const root = (activeProject?.sourceFolders || [])[0];
    const runId = workRunIdRef.current;
    if (!root || !runId || !activeProject?.id) {
      setWorkReview(null);
      return null;
    }
    try {
      const response = await fetch("/api/work/run/review", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId: activeProject.id, root, grantId: activeProject?.folderGrants?.[root], runId }),
      });
      const data = await response.json();
      const review = response.ok ? data?.result || null : null;
      setWorkReview(review);
      return review;
    } catch (_) {
      setWorkReview(null);
      return null;
    }
  }, [activeProject]);

  const revertWorkRun = useCallback(async () => {
    const root = (activeProject?.sourceFolders || [])[0];
    const runId = workRunIdRef.current;
    if (!root || !runId || !activeProject?.id) return;
    if (!window.confirm("Put every file this run touched back the way it was?")) return;
    setWorkAgentBusy(true);
    try {
      const response = await fetch("/api/work/run/revert", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId: activeProject.id, root, grantId: activeProject?.folderGrants?.[root], runId }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data?.error || "Could not revert this run.");
      await refreshWorkReview();
    } catch (error) {
      if (typeof showAlert === "function") showAlert(error instanceof Error ? error.message : String(error));
    } finally {
      setWorkAgentBusy(false);
    }
  }, [activeProject, refreshWorkReview, showAlert]);

  /**
   * What an action needs permission for, or null when it needs none. Used to
   * ask once for a batch instead of once per file.
   */
  const approvalKindFor = (tool) => {
    if (["write_file", "apply_patch", "create_file"].includes(tool)) return "change";
    if (tool === "run_check") return "run";
    return null;
  };

  const executeWorkActions = async (actions) => {
    // A folder approved from the composer stays usable in Work Mode too: it is
    // simply another granted root, still confined by its own chat grant.
    const roots = [...(activeProject?.sourceFolders || []), ...chatFolders.map((folder) => folder.root)];
    const results = [];
    // Asking is expensive: twelve confirmations for twelve edits is how
    // "ask for approval" becomes the app asking too much. So one question
    // covers the batch, and a no skips the edits while the rest carries on.
    const mustAskFirst = approvalMode === "ask" || approvalMode === "custom";
    let denied = new Set();
    if (mustAskFirst) {
      const summary = [];
      for (const [index, rawAction] of actions.entries()) {
        const action = rawAction && typeof rawAction === "object" ? rawAction : {};
        const kind = approvalKindFor(String(action.tool || ""));
        if (!kind) continue;
        summary.push(kind === "run"
          ? `run the project check "${String(action.commandId || "")}"`
          : `${action.tool === "create_file" ? "create" : "change"} ${String(action.path || "a file")}`);
      }
      if (summary.length > 0) {
        const question = summary.length === 1
          ? `Allow Work Chat to ${summary[0]}?`
          : `Allow Work Chat to do ${summary.length} things?\n\n${summary.map((entry, at) => `${at + 1}. ${entry}`).join("\n")}`;
        if (!window.confirm(question)) {
          denied = new Set(actions
            .map((rawAction, index) => (rawAction && approvalKindFor(String(rawAction.tool || "")) ? index : -1))
            .filter((index) => index >= 0));
        }
      }
    }
    for (const [index, rawAction] of actions.entries()) {
      const action = rawAction && typeof rawAction === "object" ? rawAction : {};
      const tool = String(action.tool || "");
      const root = roots.includes(action.root) ? action.root : roots[0];
      const chatFolder = chatFolders.find((folder) => folder.root === root);
      const base = chatFolder
        ? { root, projectId: `chat:${chatScope}`, grantId: chatFolder.grantId }
        : { root, projectId: activeProject?.id, grantId: activeProject?.folderGrants?.[root] };
      if (action.argumentError) {
        results.push({
          index,
          tool,
          ok: false,
          error: `The arguments for this call could not be read (${action.argumentError}). Send one JSON object with the tool's parameters.`,
        });
        continue;
      }
      if (!root) {
        results.push({ index, tool, ok: false, error: "No granted Source Folder is attached to this Work project." });
        continue;
      }
      const projectOnlyTools = ["terminal", "run_check", "apply_patch", "create_file", "read_outline", "find_symbol", "search_code", "repo_map"];
      if (chatFolder && projectOnlyTools.includes(tool)) {
        results.push({ index, tool, ok: false, error: "That tool is only available for project Source Folders. Approved chat folders are limited to reading and editing files." });
        continue;
      }
      // The plan is kept in the UI, not round-tripped through the model's
      // context: the agent posts it once and then only sends what changed.
      if (tool === "update_tasks") {
        const incoming = Array.isArray(action.tasks) ? action.tasks : [];
        const normalised = incoming.slice(0, 24).map((task, taskIndex) => ({
          id: String(task?.id || taskIndex + 1),
          text: String(task?.text || "").slice(0, 200),
          status: ["todo", "doing", "done"].includes(String(task?.status)) ? String(task.status) : "todo",
        })).filter((task) => task.text);
        setWorkTasks(normalised);
        results.push({ index, tool, ok: true, tasks: normalised.length });
        continue;
      }
      const changesFiles = ["write_file", "apply_patch", "create_file"].includes(tool);
      const runsCommand = tool === "run_check";
      if (denied.has(index)) {
        results.push({ index, tool, ok: false, error: "User denied this action." });
        continue;
      }
      if (isBlankWrite(tool, action)) {
        results.push({ index, tool, ok: false, path: action.path || "", error: BLANK_WRITE_REFUSAL });
        continue;
      }
      const endpoint = chatFolder
        ? {
            list_directory: "/api/chat/folder/tree",
            read_file: "/api/chat/folder/file",
            write_file: "/api/chat/folder/write",
            review_diff: "/api/chat/folder/file",
          }[tool]
        : {
            list_directory: "/api/work/directory",
            read_file: "/api/work/file/read",
            write_file: "/api/work/file/write",
            apply_patch: "/api/work/file/patch",
            create_file: "/api/work/file/patch",
            read_outline: "/api/work/index/outline",
            find_symbol: "/api/work/index/symbol",
            search_code: "/api/work/index/search",
            repo_map: "/api/work/index/map",
            run_check: "/api/work/check/run",
            terminal: "/api/work/terminal",
            review_diff: "/api/work/review/diff",
          }[tool];
      if (!endpoint) {
        results.push({ index, tool, ok: false, error: "Unsupported Work tool." });
        continue;
      }
      // Every write joins the run's shadow backup, so one click undoes the lot.
      const runId = changesFiles && !chatFolder ? await ensureWorkRun(action.path) : null;
      const path = String(action.path || "");
      const payload = (() => {
        if (tool === "terminal") return { ...base, command: String(action.command || "") };
        if (tool === "run_check") return { ...base, commandId: String(action.commandId || ""), timeoutMs: Number(action.timeoutMs) || 0 };
        if (tool === "find_symbol") return { ...base, name: String(action.name || action.symbol || ""), limit: Number(action.limit) || 20 };
        if (tool === "search_code") return { ...base, pattern: String(action.pattern || action.query || ""), limit: Number(action.limit) || 25, extension: action.extension || null, flags: typeof action.flags === "string" ? action.flags : "" };
        if (tool === "repo_map") return { ...base, limit: Number(action.limit) || 0 };
        if (tool === "apply_patch") return { ...base, path, edits: Array.isArray(action.edits) ? action.edits : [], runId };
        if (tool === "create_file") return { ...base, path, create: true, edits: [{ op: "set", content: String(action.content ?? "") }], runId };
        if (tool === "write_file") return { ...base, path, content: String(action.content ?? ""), approvalGranted: true, runId };
        return { ...base, path };
      })();
      try {
        const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || `${tool} failed.`);
        results.push({
          index,
          tool,
          ok: true,
          path: action.path,
          command: action.command,
          result: data.directory || data.file || data.result,
        });
        if (changesFiles && !chatFolder) void refreshWorkReview();
      } catch (error) {
        results.push({ index, tool, ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return JSON.stringify({ workToolResults: results }, null, 2).slice(0, MAX_WORK_TOOL_RESULT_CHARS);
  };

  // Same action protocol as Work Mode, but every call is pinned to the folder
  // the user approved — and the tool set is scoped so nothing can leave that
  // folder. Reads run freely; terminal, checks and edits ask before they run.
  //
  // `readState` remembers the modification time of every file the model has
  // actually seen in this conversation. A later write or patch then carries
  // `expectedModifiedAt`, so the server refuses it if the file changed in
  // between — which is what stops a model from writing back text it read
  // several rounds ago, now that the round-budget allows the file to move on
  // underneath it. The server already enforced this; nothing sent the value.
  const readState = readStateRef.current;
  const executeChatFolderActions = async (actions) => {
    const folder = chatFolders.find((entry) => entry.canWrite) || chatFolders[0];
    if (!folder) {
      return capChatToolResults(formatChatToolResults([{ tool: "write_file", ok: false, error: "No approved folder is attached to this chat." }]), MAX_WORK_TOOL_RESULT_CHARS);
    }
    // A call may name the folder it means. The prompt lists every approved
    // folder's files, so with two attached the model can be looking at one and
    // have its call land in the other: both can hold `src/index.js`, and the
    // old code silently picked the first writable one. If the model names a
    // folder, honour it; if it names none and there is more than one, say so
    // rather than guess.
    const folderFor = (action) => {
      const named = String(action?.folder ?? action?.root ?? "").trim();
      if (!named) return null;
      return chatFolders.find((entry) => entry.root === named) || null;
    };
    const results = [];
    const versionKey = (rootValue, value) => `${rootValue}\u0000${value}`;
    for (const [index, rawAction] of actions.entries()) {
      const action = rawAction && typeof rawAction === "object" ? rawAction : {};
      const tool = String(action.tool || "");
      const filePath = String(action.path || "");
      const chosen = chatFolders.length > 1 ? folderFor(action) : folder;
      if (chatFolders.length > 1 && !chosen) {
        // Distinguish "you named a folder that is not attached" from "you named
        // none" — the first is a typo to correct, the second is a missing field.
        const namedValue = String(action.folder ?? action.root ?? "").trim();
        results.push({
          index,
          tool,
          ok: false,
          path: filePath,
          error: namedValue
            ? `"${namedValue}" is not an attached folder. Use one of ${chatFolders.map((entry) => entry.root).join(", ")}.`
            : `${chatFolders.length} folders are attached, so this call has to say which one it means. Add "folder": to the call — one of ${chatFolders.map((entry) => entry.root).join(", ")}.`,
        });
        continue;
      }
      const activeFolder = chosen || folder;
      const base = { conversationId: chatScope, root: activeFolder.root, grantId: activeFolder.grantId };
      // The plan is kept in the UI, not round-tripped through the model's
      // context: the agent posts it once and then only sends what changed.
      if (tool === "update_tasks") {
        const incoming = Array.isArray(action.tasks) ? action.tasks : [];
        const normalised = incoming.slice(0, 24).map((task, taskIndex) => ({
          id: String(task?.id || taskIndex + 1),
          text: String(task?.text || "").slice(0, 200),
          status: ["todo", "doing", "done"].includes(String(task?.status)) ? String(task.status) : "todo",
        })).filter((task) => task.text);
        setWorkTasks(normalised);
        results.push({ index, tool, ok: true, tasks: normalised.length });
        continue;
      }
      // A call whose arguments could not be parsed is not a call that omitted
      // every field. Say which one it is, or the model "fixes" a path it had
      // already supplied and retries into the same wall.
      if (action.argumentError) {
        results.push({
          index,
          tool,
          ok: false,
          error: `The arguments for this call could not be read (${action.argumentError}). Send one JSON object with the tool's parameters, for example {"path":"relative/file.js"}.`,
        });
        continue;
      }
      if (!["list_directory", "read_file", "write_file", "apply_patch", "create_file", "search_code", "repo_map", "find_symbol", "read_outline", "run_check", "terminal", "review_diff"].includes(tool)) {
        results.push({ index, tool, ok: false, error: `The "${tool}" tool is not available in chat.` });
        continue;
      }
      // Terminal, checks and edits ask before they run, and all of them can
      // change the folder — so they need a folder approved for editing. Reads
      // never prompt and never need it.
      const needsApproval = tool === "terminal" || tool === "run_check" || tool === "apply_patch" || tool === "create_file" || tool === "write_file";
      if (needsApproval && !activeFolder.canWrite) {
        results.push({ index, tool, ok: false, error: "This folder was approved as read-only. Attach it again and allow editing to change files." });
        continue;
      }
      // Path-based tools need a path relative to the approved folder.
      if (!["terminal", "run_check", "search_code", "repo_map", "find_symbol", "list_directory"].includes(tool) && !filePath) {
        results.push({ index, tool, ok: false, error: "A path relative to the approved folder is required." });
        continue;
      }
      if (isBlankWrite(tool, action)) {
        results.push({ index, tool, ok: false, path: filePath, error: BLANK_WRITE_REFUSAL });
        continue;
      }
      if (needsApproval && tool !== "terminal") {
        let preview = "";
        if (tool === "run_check") preview = String(action.commandId || "");
        else if (tool === "apply_patch" || tool === "create_file") preview = `${filePath}${Array.isArray(action.edits) && action.edits.length ? ` (${action.edits.length} edit)` : ""}`;
        else if (tool === "write_file") {
          const content = String(action.content ?? "");
          const existing = (activeFolder.files || []).includes(filePath);
          preview = `${existing ? "edit" : "create"} ${filePath} (${content.length.toLocaleString()} characters)`;
        }
        const approved = window.confirm(
          `Allow LUKE AI to ${tool === "run_check" ? "run this check" : "make this change"}?\n\nFolder: ${activeFolder.root}\n${preview ? `\n${preview}\n` : ""}\n${chatEditRiskLine(tool)}\nNothing outside the approved folder can be touched.`
        );
        if (!approved) {
          results.push({ index, tool, ok: false, path: filePath, error: "User denied this action." });
          continue;
        }
      }
      const endpoint = ({
        list_directory: "/api/chat/folder/tree",
        read_file: "/api/chat/folder/file",
        write_file: "/api/chat/folder/write",
        apply_patch: "/api/chat/folder/patch",
        create_file: "/api/chat/folder/patch",
        search_code: "/api/chat/folder/search",
        repo_map: "/api/chat/folder/index/map",
        find_symbol: "/api/chat/folder/index/symbol",
        read_outline: "/api/chat/folder/index/outline",
        run_check: "/api/chat/folder/check",
        terminal: "/api/chat/folder/terminal",
        review_diff: "/api/chat/folder/file",
      })[tool];
      const payload = (() => {
        if (tool === "terminal") return { ...base, command: String(action.command || ""), approvalGranted: true };
        if (tool === "run_check") return { ...base, commandId: String(action.commandId || ""), timeoutMs: Number(action.timeoutMs) || 0 };
        if (tool === "search_code") return { ...base, query: String(action.pattern || action.query || ""), limit: Math.max(1, Math.min(8, Number(action.limit) || 5)), refresh: true };
        if (tool === "repo_map") return { ...base, limit: Number(action.limit) || 0 };
        if (tool === "find_symbol") return { ...base, name: String(action.name || action.symbol || ""), limit: Number(action.limit) || 20 };
        if (tool === "apply_patch") return { ...base, path: filePath, edits: Array.isArray(action.edits) ? action.edits : [], expectedModifiedAt: readState.get(versionKey(activeFolder.root, filePath)) };
        if (tool === "create_file") return { ...base, path: filePath, create: true, edits: [{ op: "set", content: String(action.content ?? "") }] };
        if (tool === "write_file") return { ...base, path: filePath, content: String(action.content ?? ""), approvalGranted: true, expectedModifiedAt: readState.get(versionKey(activeFolder.root, filePath)) };
        return { ...base, path: filePath };
      })();
      try {
        // The terminal asks server-side: send without approval first, and only
        // confirm when the server says the command changes something. Read-only
        // commands (ls, cat, git log) then run without a prompt.
        let response = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(tool === "terminal" ? { ...payload, approvalGranted: false } : payload),
        });
        let data = await response.json();
        if (tool === "terminal" && response.status === 403 && data.requiresApproval) {
          const approved = window.confirm(
            `Allow LUKE AI to run this command?\n\n${String(data.preview?.command || action.command || "")}\n\nFolder: ${activeFolder.root}\n\n${chatEditRiskLine(tool)}\nNothing outside the approved folder can be touched.`
          );
          if (!approved) {
            results.push({ index, tool, ok: false, command: action.command, error: "User denied this command." });
            continue;
          }
          response = await fetch(endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ...payload, approvalGranted: true }),
          });
          data = await response.json();
        }
        if (!response.ok) throw new Error(data.error || `${tool} failed.`);
        const resultTarget = tool === "terminal" ? action.command
          : tool === "run_check" ? action.commandId
          : tool === "search_code" ? (action.pattern || action.query)
          : tool === "find_symbol" ? (action.name || action.symbol)
          : filePath;
        // The chat search endpoint returns ranked context chunks in `results`
        // and the literal `file:line` hits in `matches`. Show the hits: a
        // scored 1400-character chunk is not an answer to "where is this".
        // `results` stays the fallback for any endpoint that only has chunks.
        if ((tool === "read_file" || tool === "review_diff") && data.file?.modifiedAt) {
          readState.set(versionKey(activeFolder.root, filePath), data.file.modifiedAt);
        }
        if ((tool === "write_file" || tool === "apply_patch" || tool === "create_file")) {
          // The write just moved the version on; keep the new one so a second
          // edit in the same round is checked against what we wrote, not what
          // we read before it.
          const nextModified = data.result?.modifiedAt;
          if (nextModified) readState.set(versionKey(activeFolder.root, filePath), nextModified);
          else readState.delete(versionKey(activeFolder.root, filePath));
        }
        const resultValue = tool === "search_code"
          ? {
            hits: Array.isArray(data.matches) ? data.matches : data.results,
            count: data.count,
            limitReached: data.limitReached,
            filesIndexed: data.filesIndexed,
            filesTruncated: data.filesTruncated === true,
            filesSkippedTooLarge: data.filesSkippedTooLarge ?? 0,
          }
          : (data.directory || data.file || data.results || data.result);
        results.push({ index, tool, ok: true, path: filePath, command: action.command, target: String(resultTarget || ""), result: resultValue });
      } catch (error) {
        results.push({ index, tool, ok: false, path: filePath, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return capChatToolResults(formatChatToolResults(results), MAX_WORK_TOOL_RESULT_CHARS);
  };

  const sendMessage = async (queuedItem = null, fromQueue = false) => {
    const agentRound = Number(queuedItem?.agentRound || 0);
    // A fresh request starts a fresh run: new shadow backups, new plan. The
    // agent's own follow-up rounds (preserveComposer) stay in the same run.
    if (assistantMode === "work" && agentRound === 0 && !queuedItem?.preserveComposer) {
      workRunIdRef.current = null;
      setWorkTasks([]);
      setWorkReview(null);
    }
    const sourceAttachments = queuedItem?.attachments || attachments;
    const text = String(queuedItem?.text ?? textareaRef.current?.value ?? "").trim();
    const hasAttachments = sourceAttachments.length > 0;
    // LUKE_AI_TEXT_MODEL_ARENA_SEND_GUARD_V1
    // An arena round loads its own models, so the single-model runtime does
    // not have to be ready for the message to be accepted.
    const arenaRoundRequested = arenaEnabled && arenaSelectedIds.length >= 2;
    if ((!text && !hasAttachments) || (!status.ready && !arenaRoundRequested)) return;
    if (sourceAttachments.some((attachment) => attachment.status === "transcribing")) {
      showAlert({ title: "Transcription in progress", message: "Please wait for the attached audio transcript to finish. You can keep typing while it runs.", danger: false });
      return;
    }

    if (!queuedItem && !hasAttachments && text.startsWith("/")) {
      const command = text.toLowerCase();
      if (["/search", "/memory", "/checkpoint", "/new"].includes(command)) {
        if (command === "/search") setShowMessageSearch(true);
        if (command === "/memory" && assistantMode === "work") setShowProjectMemory(true);
        if (command === "/checkpoint" && assistantMode === "work" && activeProject?.id) createWorkCheckpoint(activeProject.id, messages, "Manual slash-command checkpoint");
        if (command === "/new") handleNewChat();
        if (textareaRef.current) textareaRef.current.value = "";
        updateComposerDraft("");
        setComposerAssist("");
        return;
      }
    }

    if (isBusy && !fromQueue) {
      setMessageQueue((current) => [...current, {
        id: `queued_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        text,
        attachments: sourceAttachments,
      }]);
      if (textareaRef.current) textareaRef.current.value = "";
      setAttachments([]);
      draftLatestRef.current[draftStorageKey] = "";
      persistChatDraft(draftStorageKey, "");
      setDraftAvailable(false);
      scheduleComposerResize();
      return;
    }

    const conversationBase = Array.isArray(queuedItem?.baseMessages) ? queuedItem.baseMessages : messages;
    const recentUserContext = conversationBase.filter((message) => message.role === "user").slice(-2).map((message) => messageText(message).slice(0, 600)).filter(Boolean);
    const retrievalQuery = text.length < 120 ? [...recentUserContext, text].join("\n") : text;
    // The id doubles as the folder-grant scope, so it has to be the same value
    // the grant was approved with (chatScopeRef) even before the chat is saved.
    let convId = activeConversationId;
    let isNew = false;
    if (!convId) {
      convId = chatScopeRef.current;
      setActiveConversationId(convId);
      isNew = true;
    }

    if (assistantMode === "work" && activeProject?.id && conversationBase.length > 0 && !queuedItem?.preserveComposer) {
      createWorkCheckpoint(activeProject.id, conversationBase, "Before next Work message");
    }

    // Retrieve only relevant chunks from large attachments instead of spending the full model context.
    const documentAttachments = sourceAttachments.filter((attachment) => attachment.type === "document");
    const selectedDocumentChunks = selectRelevantDocumentChunks(documentAttachments, retrievalQuery);
    let documentContext = selectedDocumentChunks.map(({ attachment, text: chunkText, chunkIndex }) =>
      `[Attached File: ${attachment.name}; relevant chunk ${chunkIndex + 1}${attachment.transcript ? "; speech transcript" : ""}${attachment.legacyWord ? "; legacy DOC text recovery" : ""}${attachment.truncated ? "; source preview truncated" : ""}. In Work mode, use write_file to save an edited version inside the granted Project when requested.]\n${chunkText}`
    ).join("\n\n");

    // Project RAG is read-only and every source remains bound to its explicit project folder grant.
    let projectSearchContext = "";
    let retrievedProjectSources = [];
    if (assistantMode === "work" && activeProject?.id && activeProject?.sourceFolders?.length && text.length >= 2) {
      try {
        const response = await fetch("/api/work/search", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            projectId: activeProject.id,
            query: retrievalQuery,
            limit: 8,
            sources: activeProject.sourceFolders.map((root) => ({ root, grantId: activeProject.folderGrants?.[root] })),
          }),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Project search failed.");
        const projectResults = data.search?.results || [];
        projectSearchContext = projectResults.map((result, index) =>
          `[Project Search ${index + 1}: ${result.path} (${result.start}-${result.end})]\n${result.text}`
        ).join("\n\n");
        retrievedProjectSources = projectResults.map(({ root, path, start, end, score }) => ({ root, path, start, end, score }));
      } catch (error) {
        console.warn("Project RAG unavailable:", error);
      }
    }

    // Native function-calling (Path B): ask once whether the backend was
    // started with --jinja. Both the folder prompt and the tools we send key off
    // this, so it is decided before either is built — the prompt must describe
    // the mechanism the model will actually use, or it gets conflicting
    // instructions (call the tools AND emit a fenced JSON block).
    const folderChatActive = assistantMode !== "work" && chatFolders.length > 0;
    let folderToolCalling = false;
    if (folderChatActive) {
      try {
        const llmStatus = await getLlmStatus();
        folderToolCalling = llmStatus?.settings?.toolCalling === true;
      } catch {
        folderToolCalling = false;
      }
    }

    // Approved chat folders: read-only retrieval, still bound to the grant the
    // user approved by hand. Nothing outside the folder can be reached.
    let chatFolderContext = "";
    if (chatFolders.length > 0) {
      const folderSections = [];
      for (const folder of chatFolders) {
        const listing = folder.files?.length
          ? `[Approved folder: ${folder.root} — ${folder.files.length} readable file(s)]\n${folder.files.slice(0, 150).map((filePath) => `- ${filePath}`).join("\n")}`
          : `[Approved folder: ${folder.root}]`;
        let searchSection = "";
        if (text.length >= 2) {
          try {
            const response = await fetch("/api/chat/folder/search", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ conversationId: chatScope, root: folder.root, grantId: folder.grantId, query: retrievalQuery, limit: 5 }),
            });
            const data = await response.json();
            if (!response.ok) throw new Error(data.error || "Folder search failed.");
            searchSection = (data.results || []).slice(0, 4).map((result, index) =>
              `[Folder Search ${index + 1}: ${result.path} (${result.start}-${result.end})]\n${result.text}`
            ).join("\n\n");
          } catch (error) {
            console.warn("Approved folder search unavailable:", error);
          }
        }
        folderSections.push([listing, searchSection].filter(Boolean).join("\n\n"));
      }
      const editableFolders = chatFolders.filter((folder) => folder.canWrite);
      // Verification commands the agent may run_check. The ids are project-
      // specific (npm-test, pytest, cargo-test, ...), not "test"/"lint"/"build",
      // so they are read from the folder and handed to the model — otherwise
      // run_check can only guess an id the server will reject.
      const checkFolder = chatFolders.find((entry) => entry.canWrite) || chatFolders[0];
      let checkPlanLine = "";
      if (checkFolder && assistantMode !== "work") {
        try {
          const planRes = await fetch("/api/chat/folder/check/plan", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ conversationId: chatScope, root: checkFolder.root, grantId: checkFolder.grantId }),
          });
          const planData = await planRes.json();
          if (planRes.ok && Array.isArray(planData.commands) && planData.commands.length) {
            checkPlanLine = `Verification commands available in this folder: ${planData.commands.map((entry) => `${entry.id} (${entry.label})`).join(", ")}.`;
          } else {
            checkPlanLine = "No test, lint or build command was detected in this folder, so say so instead of inventing one.";
          }
        } catch {
          checkPlanLine = "";
        }
      }
      const permissionLine = assistantMode === "work"
        ? `[These folders were approved from the composer. Use them like the project Source Folders — reading and, where editing was allowed, writing — with relative paths only. The terminal and checks need a folder approved for editing, so they are not available on these read-only folders.]`
        : editableFolders.length > 0
          ? folderToolCalling
              ? `[You may read, search, edit and run commands inside these folders by calling the tools provided to you: read_file, list_directory, write_file, apply_patch, create_file, search_code, repo_map, find_symbol, read_outline, run_check, terminal, update_tasks, review_diff. Only relative paths inside the approved folders are accepted; anything outside is refused by the server. Commands, checks and edits ask the user for approval first.]`
              : `[You may read, search, edit and run commands inside these folders by emitting one fenced \`\`\`luke-actions block: {"actions":[{"tool":"write_file","path":"relative/file","content":"complete new content"}]}. Only relative paths inside the approved folders are accepted; anything outside is refused by the server. Tools: read_file, list_directory, write_file, apply_patch, create_file, search_code ({"pattern":"…"}), repo_map, find_symbol ({"name":"…"}), read_outline ({"path":"…"}), run_check ({"commandId":"<one of the ids listed as available>"}), terminal ({"command":"…"}), update_tasks ({"tasks":[...]}), review_diff. Commands, checks and edits ask the user for approval first.]`
          : `[These folders were approved for reading only. You may read and quote them; to change files the user must attach the folder again with editing allowed, or use Work Mode.]`;
      chatFolderContext = [folderSections.join("\n\n").slice(0, MAX_DOCUMENT_CONTEXT_CHARS), permissionLine, checkPlanLine].filter(Boolean).join("\n\n");
    }

    const imageAttachments = sourceAttachments.filter(att => att.type === "image");
    const conversationHasImage = conversationBase.some(messageContainsImage);
    const requestHasImage = imageAttachments.length > 0 || conversationHasImage;
    const visionInstruction = requestHasImage
      ? "For images in this conversation: answer in natural language, describe the actual image content, and read visible text carefully when relevant. If the user asks a follow-up like \"what is this\" or \"explain\", treat it as referring to the most recent image unless they say otherwise. Do not output raw JSON, arrays, bounding boxes, OCR layout objects, UI class names, or detection labels unless the user explicitly asks for that format."
      : "";
    const requestText = imageAttachments.length > 0
      ? (text && text !== "?" ? text : "Describe what is visible in the image.")
      : text;
    const displayText = text || (imageAttachments.length > 0 ? "Describe what is visible in the image." : "");
    const folderSummary = chatFolders.length
      ? `[Using ${chatFolders.length} approved folder${chatFolders.length > 1 ? "s" : ""}: ${chatFolders.map((folder) => `${folder.root}${folder.canWrite ? " (editable)" : " (read-only)"}`).join(", ")}.${chatFolders.length > 1 ? ` More than one folder is attached, so every tool call must say which one it means by adding "folder": "<one of those roots>". A call without it is refused — the same relative path can exist in both.` : ""}]`
      : "";
    // ── Keep the system prompt byte-stable ────────────────────────────────
    // llama.cpp runs with --cache-prompt, so a request whose beginning is
    // identical to the previous one reuses the KV cache instead of
    // re-evaluating the whole chat. Anything that changes from turn to turn
    // therefore belongs at the END of the newest user message, so the long
    // prefix (system prompt + older messages) stays cacheable.
    const checkCommands = assistantMode === "work" ? await loadCheckPlan() : [];
    // The archive is the conversation's memory on disk. It is read only when
    // the message points backwards, so an ordinary question costs nothing.
    let archivedContext = "";
    if (activeConversationId && assistantMode !== "work") {
      try {
        const reference = await readChatHistoryReference({
          conversationId: activeConversationId,
          message: requestText,
          maxSlices: 4,
        });
        if (reference?.result?.isReference && reference.result.slices?.length) {
          archivedContext = [
            "Earlier in this conversation, read back from the archive because you asked about it:",
            ...reference.result.slices.map((slice) => `- Turn ${slice.turn}: ${slice.snippet}`),
          ].join("\n");
        }
      } catch (err) {
        console.warn("History lookup skipped:", err);
      }
    }
    const volatileContext = [
      visionInstruction,
      (assistantMode === "work" || chatFolders.length > 0)
        ? [
            assistantMode === "work"
              ? (checkCommands.length
                  ? `Verification commands available in this project: ${checkCommands.map((entry) => `${entry.id} (${entry.label})`).join(", ")}.`
                  : "No test, lint or build command was detected in this project, so say so instead of inventing one.")
              : "",
            `This run is on tool round ${agentRound} of ${MAX_WORK_AGENT_ROUNDS}. Do not request more tools after the final round.`,
            workTasks.length
              ? "Your current plan (keep it up to date with update_tasks):" + "\n" + workTasks.map((task) => `- [${task.status}] ${task.text}`).join("\n")
              : (agentRound === 0 ? "Post your plan with update_tasks before you start editing." : ""),
          ].filter(Boolean).join("\n")
        : "",
      assistantMode === "work" && activeProject?.id && getProjectMemory(activeProject.id).length
        ? `Project memory:` + "\n" + getProjectMemory(activeProject.id).map((item) => `- [${item.type}${item.pinned ? ", pinned" : ""}] ${item.text}`).join("\n")
        : "",
      archivedContext,
    ].filter(Boolean).join("\n\n");
    // This block changes every round, so it stays in the user turn on purpose:
    // the system prompt is stable, which is what lets llama.cpp reuse its KV
    // cache between turns. Fenced and told not to be repeated instead, because
    // a small model that reads it as content answers by writing it back —
    // "# Update tasks", "update_tasks", "# Start editing" — and does nothing.
    const wrappedVolatileContext = volatileContext
      ? [
        "[Round context — instructions about this turn, not part of the user's message.",
        "Never repeat these lines, and never write their headings, in your reply.]",
        volatileContext,
        "[/Round context]",
      ].join("\n")
      : "";
    const requestCombinedText = [
      requestText,
      documentContext,
      projectSearchContext,
      chatFolderContext,
      wrappedVolatileContext,
    ].filter(Boolean).join("\n\n").trim();
    const attachmentSummary = documentAttachments.length
      ? `[Attached documents: ${documentAttachments.map((attachment) => attachment.name).join(", ")}. Relevant sections selected automatically.]`
      : "";
    const displayCombinedText = [displayText, attachmentSummary, folderSummary].filter(Boolean).join("\n\n").trim();

    let userMessageContent;
    let requestUserMessageContent;
    if (imageAttachments.length > 0) {
      userMessageContent = [
        {
          type: "text",
          text: displayCombinedText
        },
        ...imageAttachments.map((img) => ({
          type: "image_url",
          image_url: {
            url: img.dataUrl
          }
        }))
      ];
      requestUserMessageContent = [
        {
          type: "text",
          text: requestCombinedText
        },
        ...imageAttachments.map((img) => ({
          type: "image_url",
          image_url: {
            url: img.sendDataUrl || img.dataUrl
          }
        }))
      ];
    } else {
      userMessageContent = displayCombinedText;
      requestUserMessageContent = requestCombinedText;
    }

    const branchGroupId = queuedItem?.branchGroupId || `branch_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const userMessage = {
      role: "user",
      content: userMessageContent,
      branchGroupId,
      branchAlternatives: Array.isArray(queuedItem?.branchAlternatives) ? queuedItem.branchAlternatives : [],
      ragSources: retrievedProjectSources,
    };
    const historyMessages = conversationBase;
    // Compaction decides what fits; the archive means the model no longer has
    // to start from nothing when a turn has been archived.
    const modelHistory = historyMessages;
    const nextMessages = [...historyMessages, userMessage];
    const requestConversationMessages = [...modelHistory, { role: "user", content: requestUserMessageContent }];
    if (freshContextRef.current && assistantMode !== "work") freshContextRef.current = false;
    followGenerationRef.current = true;
    setMessages(nextMessages);
    if (!queuedItem?.preserveComposer) {
      setAttachments([]);
      if (textareaRef.current) textareaRef.current.value = "";
      draftLatestRef.current[draftStorageKey] = "";
      clearTimeout(draftSaveTimerRef.current);
      persistChatDraft(draftStorageKey, "");
      setDraftAvailable(false);
      scheduleComposerResize();
    }
    setIsBusy(true);

    const displayTitleText = text || (imageAttachments.length > 0 ? "Sent Image" : "Sent File");
    const firstTitle = isNew ? (displayTitleText.slice(0, 26) + (displayTitleText.length > 26 ? "..." : "")) : null;
    saveConversationState(convId, nextMessages, selectedModel, firstTitle);

    const requestStartedAt = performance.now();
    setMessages([...nextMessages, {
      role: "assistant",
      content: "",
      generationStats: { status: "starting", tokens: 0, tokensPerSecond: 0, seconds: 0, vision: requestHasImage, web: useWebSearch },
    }]);

    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      const systemPrompt = textSettings?.systemPrompt || "You are a helpful local AI assistant.";
      const workInstruction = assistantMode === "work"
        ? [
            "You are in Work mode. Help complete multi-step project work with clear plans, checkpoints, and concrete deliverables.",
            activeProject?.name ? `Active project: ${activeProject.name}.` : "No project is currently selected.",
            [
              activeProject?.sourceFolders?.length
                ? `Project source folders: ${activeProject.sourceFolders.join(", ")}.`
                : "No source folders are attached to this project.",
              chatFolders.length
                ? `Folders approved from the composer: ${chatFolders.map((folder) => folder.root).join(", ")}. They are writable only where editing was allowed${chatFolders.some((folder) => folder.canWrite) ? "" : " (none of them, so treat them as read-only)"}, and the terminal cannot be used on them.`
                : "",
              (activeProject?.sourceFolders?.length || chatFolders.length)
                ? "Treat these paths as the project scope; do not claim to have read files unless their contents were provided."
                : "",
            ].filter(Boolean).join(" "),
            [
              "How to work, in this order:",
              "1. UNDERSTAND first — use repo_map to see the shape of the project, find_symbol to locate a definition and its usages, search_code to grep, read_outline to see one file's skeleton. Do not read a whole file to find one thing, and do not list directories one level at a time.",
              "2. PLAN — send update_tasks with the steps you intend to take, then keep it current as you go.",
              "3. EDIT with apply_patch. Send the smallest edit that does the job. Never re-emit an entire file just to change a few lines.",
              "4. VERIFY with run_check after any change to code. If it fails, read the failure, fix the cause, and run it again. A task is only finished when the check passes or you have explained why it cannot.",
              "5. SUMMARISE briefly: what changed, which check you ran, and what it reported.",
            ].join("\n"),
            [
              "Tools — emit ONE fenced ```luke-actions block containing {\"actions\":[ ... ]}. Paths are relative to a granted Source Folder and nothing outside it is ever reachable.",
              '{\"tool\":\"repo_map\"} — folder shape, languages and entry points.',
              '{\"tool\":\"find_symbol\",\"name\":\"functionName\"} — where it is defined and where it is used.',
              '{\"tool\":\"search_code\",\"pattern\":\"regex\"} — grep with file and line numbers.',
              '{\"tool\":\"read_outline\",\"path\":\"src/file.js\"} — that file\'s functions and classes with line numbers.',
              '{\"tool\":\"read_file\",\"path\":\"src/file.js\"} — the full file, only when you truly need all of it.',
              '{\"tool\":\"apply_patch\",\"path\":\"src/file.js\",\"edits\":[{\"op\":\"replace\",\"old\":\"exact text to find\",\"new\":\"replacement\"}]} — ops: replace, delete, insert_after, insert_before, append, prepend. "old" and "anchor" must match the file EXACTLY, including indentation; if the edit is refused, read the file again and copy the text from it.',
              '{\"tool\":\"create_file\",\"path\":\"src/new.js\",\"content\":\"complete new file\"} — only for files that do not exist yet.',
              '{\"tool\":\"run_check\",\"commandId\":\"npm-test\"} — run the project\'s own test, lint or build command. Use one of the ids listed under "Verification commands available" above.',
              '{\"tool\":\"update_tasks\",\"tasks\":[{\"id\":\"1\",\"text\":\"...\",\"status\":\"doing\"}]} — status is todo, doing or done.',
              '{\"tool\":\"list_directory\",\"path\":\"src\"} and {\"tool\":\"review_diff\",\"path\":\"src/file.js\"} also remain available.',
            ].join("\n"),
            [
              "Rules you must keep: never claim a file says something you did not read; never invent a commandId that is not listed; never say the work is done because it looks right — say it is done because the check passed.",
              "Never copy the round context into your reply: it arrives fenced as \"[Round context]\" and its lines — \"No test, lint or build command...\", \"# Update tasks\", \"update_tasks\", \"# Start editing\" — are instructions about the turn, not an answer to give. Writing them back is doing nothing.",
              "Do not ask the user to copy commands. Do not ask them to paste or run anything either: use the tools, read their results, and carry on by yourself.",
            ].join(" "),
            [
              "How much to ask: almost never. Pick the sensible default, say in one line what you chose, and keep working. Ordinary project work does not need permission.",
              "Ask only when you are truly blocked: a secret or credential only the user has, two designs where guessing wrong would cost real rework, or something destructive or irreversible. Even then ask ONE question, offer concrete options, and get on with the parts that do not depend on the answer.",
              "Work in long stretches: investigate, plan, edit every file that needs editing, run the check, fix what it reports, then report. Do not pause between steps to ask whether you may continue.",
            ].join("\n"),
            [
              "How to answer — two kinds of fenced block, never mixed:",
              '```text — every explanation, summary, question and next step. No commands in here.',
              '```code — only what the user should run in the Terminal. One command per line, no prose, no bullet numbers, no commentary inside the block.',
              "When code belongs in a file rather than the Terminal, use apply_patch or create_file instead of handing the user a block to paste.",
              'If you would rather answer in JSON, wrap it in a ```json fence as {\"blocks\":[{\"type\":\"text\",\"text\":\"...\"},{\"type\":\"code\",\"code\":\"...\"}]} — both are understood, so use whichever you can produce reliably.',
            ].join("\n"),
            "Relevant Project Search excerpts may be included with the user request. When relying on them, cite the relative file path shown in the excerpt and do not imply that unrelated files were read.",
            activeProject?.sourceFolders?.length
              ? "The tools below work on the project's Source Folders. Anything outside them is refused by the server."
              : "",
          ].join("\n")
        : "You are in Chat mode. Respond naturally and directly in the user’s language unless they ask otherwise. Follow the conversation and adapt the level of detail to the request. For simple questions, keep answers concise; ask a clarifying question only when needed. Do not claim to know or have done things you cannot verify.";
      const approvalInstruction = assistantMode === "work"
        ? {
            ask: "Approval policy: ask before every action that changes files, runs commands, opens apps, or uses the network.",
            auto: "Approval policy: proceed with safe project-scoped actions, but ask before potentially unsafe, destructive, external, or network actions.",
            full: "Approval policy: broad access was selected, but still explain destructive or irreversible actions clearly before proceeding.",
            custom: "Approval policy: use the custom project permission rules; if a rule is unavailable or ambiguous, ask first.",
          }[approvalMode]
        : "";
      const editableChatFolders = assistantMode !== "work" ? chatFolders.filter((folder) => folder.canWrite) : [];
      const chatFolderInstruction = assistantMode !== "work" && chatFolders.length > 0
        ? [
            `The user approved ${chatFolders.length === 1 ? "one folder" : `${chatFolders.length} folders`} for this conversation: ${chatFolders.map((folder) => folder.root).join(", ")}.`,
            folderToolCalling
              ? "You can work on those files directly instead of asking the user to copy and paste. Call the tools provided to you directly — there is no need to write JSON blocks."
              : "You can work on those files directly instead of asking the user to copy and paste. When a tool is needed, emit one fenced ```luke-actions JSON block with {\"actions\":[...]}.",
            folderToolCalling
              ? "Supported tools: list_directory(path), read_file(path)"
                + (editableChatFolders.length > 0 ? ", write_file(path, content)" : "")
                + "."
              : "Supported here: {\"tool\":\"list_directory\",\"path\":\"relative/path\"}, {\"tool\":\"read_file\",\"path\":\"relative/file\"}"
                + (editableChatFolders.length > 0 ? " and {\"tool\":\"write_file\",\"path\":\"relative/file\",\"content\":\"complete new content\"}" : "")
                + ".",
            "Paths must be relative to an approved folder. The server refuses anything outside it, so never invent a path that leaves the folder.",
            editableChatFolders.length > 0
              ? `Editing is allowed in: ${editableChatFolders.map((folder) => folder.root).join(", ")}. Send the COMPLETE new file content, not a fragment, and confirm what you changed afterwards.`
              : "The approved folders are read-only, so do not offer to change files: suggest attaching the folder again with editing allowed, or switching to Work Mode.",
            "Commands, checks and edits ask the user for approval before they run. Use the tools, read their results, and finish with a short summary of what you did.",
          ].join("\n")
        : "";
      // Stable for the whole conversation on purpose — see the note above.
      const combinedSystemPrompt = [
        systemPrompt.trim(),
        workInstruction,
        chatFolderInstruction,
        approvalInstruction,
      ].filter(Boolean).join("\n\n");
      const contextLimit = getAdaptiveContextLimit();
      const reservedSystemTokens = estimateTokens(combinedSystemPrompt) + estimateTokens(volatileContext) + 16;
      const managedContext = compactConversationContext(
        requestConversationMessages,
        contextLimit,
        reservedSystemTokens,
      );
      let contextMessages = managedContext.messages;
      if (assistantMode !== "work" && freshContextRef.current) {
        // The archive holds the whole conversation, so the model only needs
        // the last few exchanges to keep the thread.
        contextMessages = managedContext.messages.slice(-ARCHIVE_LIVE_MESSAGES);
        freshContextRef.current = false;
      }
      const requestMessages = sanitizeMessagesForTemplate([
        ...(combinedSystemPrompt ? [{ role: "system", content: combinedSystemPrompt }] : []),
        ...contextMessages,
      ]);
      setMemoryStatus({
        compressed: managedContext.compressed,
        archivedCount: managedContext.archivedCount,
        activeMessageCount: managedContext.activeMessageCount,
        conversationId: convId,
      });
      const promptTokenEstimate = requestMessages.reduce((sum, message) => {
        const messageText = Array.isArray(message.content)
          ? message.content.map((item) => item.text || "").join(" ")
          : (message.content || "");
        return sum + estimateTokens(messageText);
      }, 0);
      setTokenUsage({
        prompt_tokens: promptTokenEstimate,
        completion_tokens: 0,
        total_tokens: promptTokenEstimate,
      });

      const thinkingEnabled = deepThinkEnabled;
      const manualMaxTokens = textSettings?.maxTokens || 1024;
      const effectiveMaxTokens = textSettings?.responseTokenMode === "manual"
        ? (thinkingEnabled ? Math.max(manualMaxTokens, 1024) : manualMaxTokens)
        : getAutoMaxResponseTokens(promptTokenEstimate, thinkingEnabled);

      // LUKE_AI_TEXT_MODEL_ARENA_SEND_V1
      // Multi-Model Arena: every selected model answers in parallel and the
      // best answer becomes the assistant reply.
      if (arenaRoundRequested && !imageAttachments.length) {
        await runArenaRound({
          convId,
          baseMessages: nextMessages,
          requestMessages,
          generationOptions: {
            temperature: requestTemperature,
            maxTokens: effectiveMaxTokens,
            topP: textSettings?.topP,
            topK: textSettings?.topK,
            minP: textSettings?.minP,
            repeatPenalty: textSettings?.repeatPenalty,
          },
        });
        return;
      }

      let assistantText = "";
      let rawAssistantText = "";
      let assistantReasoning = "";
      let streamedTokens = 0;
      let firstTokenAt = null;
      let thinkingStartedAt = null;
      let thinkingEndedAt = null;
      let thinkingDuration = 0;

      // Native function-calling (Path B). Only in folder chats: Work Mode keeps
      // its own ```luke-actions protocol. folderToolCalling was decided earlier
      // — before the system prompt was built, so the prompt describes the right
      // mechanism — and is reused here to decide which tool schemas to send.
      // When it is false the request stays empty and the response falls back to
      // Path A's JSON-in-text protocol.
      const nativeToolCalling = folderToolCalling;
      let folderTools = [];
      if (nativeToolCalling) {
        const canWrite = chatFolders.some((entry) => entry.canWrite === true);
        folderTools = buildChatFolderTools({ canWrite });
      }

      const streamOptions = {
        assistantMode,
        temperature: requestTemperature,
        maxTokens: effectiveMaxTokens,
        topP: textSettings?.topP,
        topK: textSettings?.topK,
        minP: textSettings?.minP,
        repeatPenalty: textSettings?.repeatPenalty,
        seed: textSettings?.seed,
        enableThinking: thinkingEnabled,
        useWeb: useWebSearch,
        timeFilter: webTimeFilter,
        // Native function-calling: pass the folder tool schemas only when the
        // backend supports them. When empty, the server keeps response_format
        // and the model answers in prose (Path A).
        tools: folderTools.length > 0 ? folderTools : undefined,
        tool_choice: folderTools.length > 0 ? "auto" : undefined,
        signal: controller.signal,
      };
      const handleStreamToken = (_token, fullText, _reasoningToken, fullReasoning) => {
        const now = performance.now();
        if (streamedTokens === 0) {
          firstTokenAt = now;
        }
        streamedTokens += 1;
        const generationSeconds = firstTokenAt
          ? Math.max(0.05, (now - firstTokenAt) / 1000)
          : Math.max(0.05, (now - requestStartedAt) / 1000);
        
        rawAssistantText = fullText;
        // Parsing the growing response for every token repeats work and can
        // compete with typing. Only parse the newest snapshot at paint time.
        tokenBufferRef.current = {
          render: () => {
            const processed = processMessageContent(fullText, fullReasoning, deepThinkEnabled);
            assistantText = processed.content;
            assistantReasoning = processed.reasoning;
            if (processed.reasoning && !thinkingStartedAt) thinkingStartedAt = now;
            if (processed.content && thinkingStartedAt && !thinkingEndedAt) {
              thinkingEndedAt = now;
              thinkingDuration = (thinkingEndedAt - thinkingStartedAt) / 1000;
            }
            return {
              content: processed.content,
              reasoning: processed.reasoning,
              thinkingDuration: thinkingEndedAt ? thinkingDuration : (thinkingStartedAt ? (now - thinkingStartedAt) / 1000 : 0),
              stats: {
                status: "streaming",
                tokens: streamedTokens,
                tokensPerSecond: streamedTokens / generationSeconds,
                seconds: (now - requestStartedAt) / 1000,
              },
            };
          },
        };

        scheduleStreamPaint();
      };
      let response;
      try {
        response = await streamChatWithLlm(requestMessages, streamOptions, handleStreamToken);
      } catch (generationError) {
        const contextOverflow = /context|too many tokens|token limit|exceed(?:ed|s)? .*token|prompt .*large/i.test(String(generationError?.message || ""));
        if (!contextOverflow || streamedTokens > 0 || controller.signal.aborted) throw generationError;
        const systemMessage = requestMessages.find((message) => message.role === "system");
        const emergencyRecent = requestConversationMessages.slice(-2).map((message) => {
          const text = messageText(message);
          return { ...message, content: text.length > 3600 ? `${text.slice(0, 1500)}\n\n[Context refreshed automatically.]\n\n${text.slice(-1900)}` : message.content };
        });
        const emergencyMessages = [...(systemMessage ? [systemMessage] : []), {
          role: "system",
          content: "The model context was refreshed automatically. Full earlier messages remain visible in Chat history. Continue the same task using the recent messages and project memory below.",
        }, ...emergencyRecent];
        setMemoryStatus({ compressed: true, archivedCount: Math.max(0, requestConversationMessages.length - emergencyRecent.length), activeMessageCount: emergencyRecent.length, conversationId: convId });
        response = await streamChatWithLlm(emergencyMessages, { ...streamOptions, maxTokens: Math.min(effectiveMaxTokens, 1024) }, handleStreamToken);
      }

      // An answer cut off at the token limit used to be handed back with a note
      // saying "ask continue". Work that stops halfway is not finished work, so
      // the model is simply asked to carry on — with its own words so far as
      // the prefill, which is why nothing it already wrote comes back twice.
      let continuations = 0;
      let finalFinishReason = response.finishReason || null;
      let answerText = String(response.content || rawAssistantText || "");
      while (finalFinishReason === "length" && continuations < MAX_AUTO_CONTINUES && !controller.signal.aborted) {
        continuations += 1;
        const prefix = answerText;
        try {
          const carried = await streamChatWithLlm(
            [...requestMessages, { role: "assistant", content: prefix }],
            streamOptions,
            (token, fullText, reasoningToken, fullReasoning) => {
              const fullAnswer = String(fullText || "");
              handleStreamToken(token, fullAnswer.startsWith(prefix) ? fullAnswer : prefix + fullAnswer, reasoningToken, fullReasoning);
            },
          );
          const extra = String(carried.content || "");
          answerText = extra.startsWith(prefix) ? extra : prefix + extra;
          finalFinishReason = carried.finishReason || null;
          response = { ...response, content: answerText, finishReason: finalFinishReason };
        } catch (continuationError) {
          // Losing the answer so far would be worse than stopping here.
          if (controller.signal.aborted) break;
          finalFinishReason = "length";
          break;
        }
      }

      // Include the final unpainted snapshot in thinking timing and fallbacks.
      if (tokenBufferRef.current) tokenBufferRef.current.render();
      const completedAt = performance.now();
      let finalThinkingDuration = thinkingDuration;
      if (thinkingStartedAt && !thinkingEndedAt) {
        thinkingEndedAt = completedAt;
        finalThinkingDuration = (thinkingEndedAt - thinkingStartedAt) / 1000;
      }

      // After a continuation the backend's own count covers only the first
      // leg, so the tokens the user watched arrive are the honest number.
      const exactTokens = continuations > 0
        ? streamedTokens
        : (Number(response.timings?.predicted_n) || streamedTokens);
      const backendTotalMs = Number(response.timings?.prompt_ms || 0) + Number(response.timings?.predicted_ms || 0);
      const exactSeconds = backendTotalMs > 0
        ? backendTotalMs / 1000
        : (completedAt - requestStartedAt) / 1000;
      const exactTokensPerSecond = Number(response.timings?.predicted_per_second)
        || (exactTokens / Math.max(0.001, exactSeconds));
      const generationStats = {
        status: "complete",
        tokens: exactTokens,
        tokensPerSecond: exactTokensPerSecond,
        seconds: exactSeconds,
        finishReason: finalFinishReason,
        truncated: ["length", "stream_idle_partial", "stream_interrupted"].includes(finalFinishReason),
        continuations,
      };
      
      const processed = processMessageContent(response.content || rawAssistantText || assistantText, response.reasoningContent || assistantReasoning, deepThinkEnabled);
      const finalMessages = [...nextMessages, {
        role: "assistant",
        content: processed.content,
        reasoning: processed.reasoning,
        thinkingDuration: finalThinkingDuration,
        generationStats,
        webSources: response.webSources || [],
      }];
      cancelPendingStreamPaint();
      setMessages(finalMessages);
      saveConversationState(convId, finalMessages, selectedModel);
      if (assistantMode !== "work") {
        freshContextRef.current = true;
      }
      archiveTurnToHistory(convId, finalMessages, selectedModel);
      const chatFolderTools = assistantMode !== "work" && chatFolders.length > 0;
      // Path B: when the backend returned structured tool_calls, those are the
      // actions — no text parsing needed. Path A (parseWorkActions) stays the
      // fallback whenever the model answered in prose or tool-calling is off.
      const allNativeActions = (nativeToolCalling && chatFolderTools && Array.isArray(response?.toolCalls) && response.toolCalls.length > 0)
        ? response.toolCalls.map(toolCallToAction).filter((action) => action.tool)
        : [];
      const nativeActions = allNativeActions.slice(0, MAX_TOOL_CALLS_PER_ROUND);
      const droppedNativeCalls = Math.max(0, allNativeActions.length - nativeActions.length);
      const workActions = assistantMode === "work" || chatFolderTools
        ? [...nativeActions, ...(nativeActions.length > 0 ? [] : parseWorkActions(processed.content))]
        : [];
      // The model sometimes answers with the round instructions themselves —
      // "# Update tasks", "update_tasks", "# Start editing" — which is not
      // work and is not an answer either. Asked once, plainly, to do the job;
      // if it repeats them, the run stops and says why instead of looping.
      if (assistantMode === "work" && workActions.length === 0 && looksLikeInstructionEcho(processed.content)) {
        if (queuedItem?.echoRetried) {
          setWorkEchoNotice("Work stopped: the model kept writing the round instructions back instead of doing the task. Try a larger model, or ask for one smaller step at a time.");
        } else {
          setMessageQueue((current) => [...current, {
            id: `work_echo_${Date.now()}`,
            text: [
              "[Your last reply repeated the round instructions instead of doing the work. Never write those headings again.]",
              "Now do the work. Either emit ONE fenced ```luke-actions block containing {\"actions\":[ ... ]} that moves the task forward, or, if the task needs no file changes, answer in plain text.",
            ].join("\n"),
            attachments: [],
            baseMessages: finalMessages,
            preserveComposer: true,
            agentRound: agentRound + 1,
            echoRetried: true,
          }]);
        }
      }
      if (workActions.length > 0 && agentRound < MAX_WORK_AGENT_ROUNDS) {
        const toolResults = assistantMode === "work"
          ? await executeWorkActions(workActions)
          : await executeChatFolderActions(workActions);
        const callSummary = summariseCalls(workActions)
          + (droppedNativeCalls > 0 ? ` (+${droppedNativeCalls} more dropped to stay within the ${MAX_TOOL_CALLS_PER_ROUND}-call round limit)` : "");
        setMessageQueue((current) => [...current, {
          id: `work_agent_${Date.now()}_${agentRound + 1}`,
          text: assistantMode === "work"
            ? `[Work tools called: ${callSummary}]\n[Automatic Work tool results — continue the task without asking me to copy or paste anything.]\n${toolResults}`
            : `[Folder tools called: ${callSummary}]\n[Approved folder tool results — read each result and continue toward the task. A result marked "failed" means that call did not run or was refused: do not repeat the exact same call; adjust your approach, or tell the user what blocked it. If a write says the file was modified by another writer, the file changed since you read it: read it again before writing, then send the current content. Only files inside the approved folder can be touched.]\n${toolResults}`,
          attachments: [],
          baseMessages: finalMessages,
          preserveComposer: true,
          agentRound: agentRound + 1,
        }]);
      } else if (workActions.length > 0 && agentRound >= MAX_WORK_AGENT_ROUNDS) {
        // The model still asked for tools on the final round, but the run is
        // capped to stop it looping forever. Never drop the request silently:
        // say why the tools were not run, so the model and the user both know
        // the run stopped at the limit rather than finishing on its own.
        setMessageQueue((current) => [...current, {
          id: `work_agent_cap_${Date.now()}`,
          text: assistantMode === "work"
            ? `[The autonomous Work run hit its tool-round limit (${MAX_WORK_AGENT_ROUNDS}). The ${workActions.length} tool call(s) in that reply were not run, so the task may be incomplete. Ask me to continue, or start a fresh run.]`
            : `[The chat tool run hit its round limit (${MAX_WORK_AGENT_ROUNDS}). The ${workActions.length} tool call(s) in that reply were not run, so the task may be incomplete. Ask me to continue, or attach the folder again to start fresh.]`,
          attachments: [],
          baseMessages: finalMessages,
          preserveComposer: true,
          agentRound: agentRound + 1,
        }]);
      }
      const finalCompletionEstimate = Math.max(
        exactTokens,
        estimateTokens(processed.content) + estimateTokens(processed.reasoning)
      );
      const finalUsageEstimate = {
        prompt_tokens: promptTokenEstimate,
        completion_tokens: finalCompletionEstimate,
        total_tokens: promptTokenEstimate + finalCompletionEstimate,
      };
      setTokenUsage(response.usage
        ? {
            prompt_tokens: Math.max(Number(response.usage.prompt_tokens) || 0, finalUsageEstimate.prompt_tokens),
            completion_tokens: Math.max(Number(response.usage.completion_tokens) || 0, finalUsageEstimate.completion_tokens),
            total_tokens: Math.max(Number(response.usage.total_tokens) || 0, finalUsageEstimate.total_tokens),
          }
        : finalUsageEstimate
      );
      
    } catch (err) {
      const interruptedBuffer = tokenBufferRef.current?.render();
      cancelPendingStreamPaint();
      if (err.name === "AbortError") {
        setMessages((prev) => {
          const updated = [...prev];
          if (updated.length > 0 && updated[updated.length - 1].role === "assistant") {
            const lastMsg = updated[updated.length - 1];
            updated[updated.length - 1] = {
              ...lastMsg,
              content: interruptedBuffer?.content ?? lastMsg.content,
              reasoning: interruptedBuffer?.reasoning ?? lastMsg.reasoning,
              thinkingDuration: interruptedBuffer?.thinkingDuration ?? lastMsg.thinkingDuration,
              generationStats: (interruptedBuffer?.stats || lastMsg.generationStats) ? {
                ...(interruptedBuffer?.stats || lastMsg.generationStats),
                status: "complete",
              } : null
            };
            saveConversationState(convId, updated, selectedModel);
          }
          return updated;
        });
      } else {
        const finalMessages = [...nextMessages, { role: "assistant", content: `Error: ${err.message}`, error: true }];
        setMessages(finalMessages);
        saveConversationState(convId, finalMessages, selectedModel);
      }
    } finally {
      setIsBusy(false);
      abortControllerRef.current = null;
      setTimeout(() => {
        followGenerationRef.current = false;
      }, 250);
    }
  };

  /**
   * Carry on from where an answer stopped. The automatic continuation inside a
   * request covers the ordinary case; this is for the answer that was still cut
   * off after that, so the user never has to type "continue" by hand.
   */
  const continueFrom = useCallback((messageIndex) => {
    const tail = String(messages[messageIndex]?.content || "").slice(-240).trim();
    void sendMessage({
      text: tail
        ? `Continue exactly from where you stopped. Do not repeat anything you already wrote, and do not start again — pick up mid-flow. The answer ended with:\n\n...${tail}`
        : "Continue exactly from where you stopped. Do not repeat anything you already wrote.",
      attachments: [],
      preserveComposer: true,
    });
  }, [messages, sendMessage]);

  useEffect(() => {
    if (isBusy || !status.ready || messageQueuePaused || messageQueue.length === 0) return;
    const [nextItem, ...remaining] = messageQueue;
    setMessageQueue(remaining);
    const timer = setTimeout(() => { void sendMessage(nextItem, true); }, 0);
    return () => clearTimeout(timer);
  }, [isBusy, status.ready, messageQueue, messageQueuePaused]);

  const stripBranchAlternatives = (tail) => tail.map((message, index) => index === 0
    ? { ...message, branchAlternatives: [] }
    : message);

  const retryFromUserMessage = (userIndex, replacementText = null) => {
    if (isBusy || userIndex < 0 || messages[userIndex]?.role !== "user") return;
    const originalUser = messages[userIndex];
    if (messageContainsImage(originalUser)) {
      showAlert({ title: "Retry with image", message: "Image branches are not available yet. Start a new message with the image attached.", danger: false });
      return;
    }
    const originalText = messageText(originalUser);
    const nextText = String(replacementText ?? originalText).trim();
    if (!nextText) return;
    const originalTail = stripBranchAlternatives(messages.slice(userIndex));
    const alternatives = [
      ...(originalUser.branchAlternatives || []),
      { id: `alternative_${Date.now()}`, label: "Previous response", messages: originalTail },
    ];
    void sendMessage({
      text: nextText,
      attachments: [],
      baseMessages: messages.slice(0, userIndex),
      branchGroupId: originalUser.branchGroupId || `branch_${Date.now()}`,
      branchAlternatives: alternatives,
      preserveComposer: true,
    }, true);
  };

  const editAndRetryUserMessage = (userIndex) => {
    const currentText = messageText(messages[userIndex]);
    const replacement = window.prompt("Edit this message and create a new response branch:", currentText);
    if (replacement !== null && replacement.trim() && replacement.trim() !== currentText) retryFromUserMessage(userIndex, replacement);
  };

  const switchMessageBranch = (userIndex, alternativeIndex) => {
    if (isBusy) return;
    const activeUser = messages[userIndex];
    const alternatives = activeUser?.branchAlternatives || [];
    const selected = alternatives[alternativeIndex];
    if (!selected?.messages?.length) return;
    const currentTail = stripBranchAlternatives(messages.slice(userIndex));
    const nextAlternatives = [
      ...alternatives.filter((_, index) => index !== alternativeIndex),
      { id: `alternative_${Date.now()}`, label: "Alternate response", messages: currentTail },
    ];
    const selectedTail = selected.messages.map((message, index) => index === 0
      ? { ...message, branchGroupId: activeUser.branchGroupId, branchAlternatives: nextAlternatives }
      : message);
    const nextMessages = [...messages.slice(0, userIndex), ...selectedTail];
    setMessages(nextMessages);
    if (activeConversationId) saveConversationState(activeConversationId, nextMessages, selectedModel);
  };

  const handleClearChat = () => {
    setMessages([]);
    setTokenUsage({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
    if (activeConversationId) {
      saveConversationState(activeConversationId, [], selectedModel);
    }
  };

  return (
    <div className="text-chat-layout" style={{ display: "flex", flex: "1 1 0", minHeight: 0, width: "100%", boxSizing: "border-box", overflow: "hidden" }}>
      <section className="text-chat-main" style={{ flex: "1 1 0", minWidth: 0, minHeight: 0, display: "flex", flexDirection: "column" }}>
        {/* ─── Header ─────────────────────────────────────────── */}
        <div className="text-chat-header" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "10px", minWidth: 0, flex: 1 }}>
            <button
              onClick={() => setShowHistory(!showHistory)}
              className="m3-btn m3-btn-tonal"
              style={{
                height: "34px", width: "34px", padding: 0,
                display: "flex", alignItems: "center", justifyContent: "center",
                borderRadius: "var(--md-shape-corner-medium)", cursor: "pointer",
                background: showHistory ? "var(--md-sys-color-primary-container)" : "var(--md-sys-color-surface-variant)",
                color: showHistory ? "var(--md-sys-color-on-primary-container)" : "var(--md-sys-color-on-surface)",
                border: "1px solid var(--border-color)", flexShrink: 0
              }}
              title="Toggle Chat History"
            >
              <History size={17} />
            </button>

            <button
              onClick={handleNewChat}
              className="m3-btn m3-btn-tonal"
              style={{
                height: "34px", width: "34px", padding: 0,
                display: "flex", alignItems: "center", justifyContent: "center",
                borderRadius: "var(--md-shape-corner-medium)", cursor: "pointer",
                background: "var(--md-sys-color-surface-variant)",
                color: "var(--md-sys-color-on-surface)",
                border: "1px solid var(--border-color)", flexShrink: 0
              }}
              title="Start New Chat"
              disabled={isBusy}
            >
              <Plus size={17} />
            </button>

            <div ref={modelMenuRef} style={{ position: "relative", display: "inline-block", flex: "0 1 280px", maxWidth: "280px", width: "100%" }}>
              <button
                onClick={() => !isBusy && setShowModelMenu(!showModelMenu)}
                className={`chat-model-select-trigger ${showModelMenu ? "active" : ""}`}
                disabled={isBusy}
                title="Select GGUF Model"
              >
                <span className="chat-model-select-label">
                  {selectedModel ? selectedModel : "No model loaded (Select GGUF)"}
                </span>
                <ChevronDown size={14} className={`chat-model-select-arrow ${showModelMenu ? "open" : ""}`} />
              </button>

              {showModelMenu && (
                <div className="chat-model-dropdown-menu">
                  <button
                    className={`chat-model-dropdown-item ${!selectedModel ? "selected" : ""}`}
                    onClick={() => {
                      handleModelChange("");
                      setShowModelMenu(false);
                    }}
                  >
                    No model loaded (Select GGUF)
                  </button>
                  {models.map((m) => {
                    const isActive = m.filename === status.settings?.model && status.ready;
                    const isSelected = m.filename === selectedModel;
                    return (
                      <button
                        key={m.filename}
                        className={`chat-model-dropdown-item ${isSelected ? "selected" : ""} ${isActive ? "active" : ""}`}
                        onClick={() => {
                          handleModelChange(m.filename);
                          setShowModelMenu(false);
                        }}
                        title={m.filename}
                      >
                        <span className="chat-model-name-text">{m.filename}</span>
                        {isActive && <span className="chat-model-active-badge">Active</span>}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
            {selectedModel && (!status.ready || status.settings?.model !== selectedModel) && !loadingModel && (
              <button
                className="m3-btn m3-btn-filled"
                onClick={() => handleModelChange(selectedModel)}
                disabled={isBusy}
                style={{
                  height: "38px", padding: "0 16px", fontSize: "0.85rem",
                  borderRadius: "var(--md-shape-corner-medium)",
                  background: "var(--md-sys-color-primary)",
                  color: "var(--md-sys-color-on-primary)",
                  cursor: "pointer", border: "none", fontWeight: "600",
                  display: "flex", alignItems: "center", gap: "6px"
                }}
              >
                Load Model
              </button>
            )}
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "12px", flexShrink: 0 }}>
            <button type="button" className="m3-btn m3-btn-outlined" onClick={() => setShowMessageSearch((open) => !open)} aria-pressed={showMessageSearch} title="Search chats" style={{ height: "32px", padding: "0 9px" }}><Search size={16} /></button>
            {assistantMode === "work" && (
              <>
                <button type="button" className="m3-btn m3-btn-outlined" onClick={() => setShowProjectMemory((open) => !open)} aria-pressed={showProjectMemory} title="Project Memory and checkpoints" style={{ height: "32px", padding: "0 9px" }}><Brain size={16} /></button>
                <button type="button" className="m3-btn m3-btn-outlined" onClick={() => setShowBottomTerminal((open) => !open)} aria-pressed={showBottomTerminal} title="Toggle bottom Terminal" style={{ height: "32px", padding: "0 9px" }}><PanelBottom size={16} /></button>
                <button type="button" className="m3-btn m3-btn-outlined" onClick={() => setShowWorkTools((open) => !open)} aria-pressed={showWorkTools} title="Toggle Work tools" style={{ height: "32px", padding: "0 9px" }}><PanelRight size={16} /></button>
                <button type="button" className="m3-btn m3-btn-outlined" onClick={() => setShowWorkGithub((open) => !open)} aria-pressed={showWorkGithub} title="GitHub: repository, branch, commit, pull request" style={{ height: "32px", padding: "0 9px" }}><GitBranch size={16} /></button>
                <button type="button" className="m3-btn m3-btn-outlined" onClick={() => { setShowWorkAgent((open) => { if (!open) void refreshWorkReview(); return !open; }); }} aria-pressed={showWorkAgent} title="Agent run: plan, changes and undo" style={{ height: "32px", padding: "0 9px" }}><ListChecks size={16} /></button>
              </>
            )}
            <button
              className="m3-btn m3-btn-outlined"
              style={{ height: "32px", padding: "0 10px", display: "flex", alignItems: "center", gap: "6px", fontSize: "0.78rem", borderRadius: "var(--md-shape-corner-medium)" }}
              onClick={handleClearChat}
              disabled={messages.length === 0}
            >
              <Trash2 size={14} />
              <span>Delete history</span>
            </button>
          </div>
        </div>

        {showMessageSearch && (
          <div className="chat-message-search" role="search">
            <Search size={15} />
            <input autoFocus value={messageSearchQuery} onChange={(event) => { setMessageSearchQuery(event.target.value); setMessageSearchIndex(0); }} onKeyDown={(event) => {
              if (event.key === "Enter") { event.preventDefault(); moveMessageSearch(event.shiftKey ? -1 : 1); }
              if (event.key === "Escape") setShowMessageSearch(false);
            }} placeholder={activeProject?.id ? `Search ${activeProject.name} chats…` : "Search all chats…"} aria-label="Search chat messages" />
            <span>{messageSearchResults.length ? `${messageSearchIndex + 1} / ${messageSearchResults.length}` : "No results"}</span>
            <button type="button" onClick={() => moveMessageSearch(-1)} disabled={!messageSearchResults.length} aria-label="Previous search result"><ChevronLeft size={15} /></button>
            <button type="button" onClick={() => moveMessageSearch(1)} disabled={!messageSearchResults.length} aria-label="Next search result"><ChevronRight size={15} /></button>
            <button type="button" onClick={() => { setShowMessageSearch(false); setMessageSearchQuery(""); }} aria-label="Close chat search"><X size={15} /></button>
            {activeSearchResult && <small title={activeSearchResult.text}>{activeSearchResult.conversationTitle} · {activeSearchResult.role === "user" ? "You" : "LUKE AI"}</small>}
          </div>
        )}

        {lastLoadNote && !loadingModel && (
          <div
            role="status"
            style={{
              display: "flex", alignItems: "flex-start", gap: 10,
              margin: "8px 16px 0", padding: "8px 12px", borderRadius: 8,
              background: "var(--md-sys-color-surface-variant)",
              color: "var(--md-sys-color-on-surface-variant)",
              fontSize: "0.82rem", lineHeight: 1.45,
            }}
          >
            <div style={{ flex: 1 }}>
              <span>{lastLoadNote.message}</span>
              {cacheOffer && (
                <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, marginTop: 6 }}>
                  {cacheCopy?.done ? (
                    <span>Cached — the next load reads from the internal disk in seconds.</span>
                  ) : cacheStarted ? (
                    <span>{cacheProgressText}</span>
                  ) : cacheOffer.plan?.fits === false ? (
                    <span>
                      There is not enough room on the internal disk for that copy right now; the text model card shows how much it needs.
                    </span>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="m3-btn m3-btn-outlined"
                        onClick={() => void startCacheCopy()}
                        style={{ padding: "3px 10px", fontSize: "0.78rem" }}
                      >
                        {cacheOffer.plan?.sizeGb ? `Cache it once (${cacheOffer.plan.sizeGb} GB)` : "Cache it once"}
                      </button>
                      <span>One read now, then every load reads from the internal disk instead of the slow volume.</span>
                    </>
                  )}
                  {cacheError && <span style={{ color: "var(--md-sys-color-error)" }}>{cacheError}</span>}
                </div>
              )}
            </div>
            <button
              type="button"
              className="m3-btn m3-btn-text"
              onClick={() => {
                setLastLoadNote(null);
                setCacheOffer(null);
              }}
              style={{ padding: "2px 8px", fontSize: "0.78rem" }}
            >
              Dismiss
            </button>
          </div>
        )}

        {/* ─── Messages area ──────────────────────────────────── */}
        <div className="chat-scroll-area">
        <div
          ref={chatMessagesRef}
          className="chat-messages"
          onScroll={(event) => {
            const container = event.currentTarget;
            const distanceFromBottom = container.scrollHeight - container.scrollTop - container.clientHeight;
            if (isBusy) followGenerationRef.current = distanceFromBottom <= 80;
            // This runs on every scroll frame while tokens are streaming, so
            // the state is only touched when the answer actually changes.
            const far = distanceFromBottom > 220;
            setShowJumpToLatest((current) => (current === far ? current : far));
          }}
        >
          {loadingModel ? (
            <div className="chat-empty" style={{ maxWidth: "480px", margin: "auto", textAlign: "center", padding: "60px 20px" }}>
              <LoaderCircle className="progress-spinner" size={48} style={{ color: "var(--md-sys-color-primary)", marginBottom: "16px" }} />
              <h3 style={{ fontWeight: 600, fontSize: "1.25rem", marginBottom: "8px", color: "var(--md-sys-color-on-surface)" }}>Loading Text Model</h3>
              <code style={{
                display: "block", background: "var(--md-sys-color-surface-variant)",
                color: "var(--md-sys-color-on-surface-variant)", padding: "8px 12px",
                borderRadius: "6px", fontSize: "0.85rem", marginBottom: "20px",
                wordBreak: "break-all", fontFamily: "monospace"
              }}>
                {loadingModel}
              </code>
              <p style={{ fontSize: "0.9rem", color: "var(--md-sys-color-outline)", lineHeight: 1.5, marginBottom: "12px" }}>
                {loadProgress
                  ? `Trying ${loadProgress.backend || "backend"} (${loadProgress.profile}) — attempt ${loadProgress.attempt} of ${loadProgress.attempts} · ${formatLoadDuration(loadProgress.elapsedMs)}`
                  : "Initializing llama.cpp server and loading the model weights into memory. A large model is a disk read first, so the wait depends on the disk it is on."}
              </p>
              {loadProgress?.outlook?.message && (
                <p style={{
                  fontSize: "0.85rem", lineHeight: 1.5, marginBottom: "12px",
                  padding: "10px 12px", borderRadius: "6px",
                  background: "var(--md-sys-color-surface-variant)",
                  color: loadProgress.outlook.level === "warn" ? "var(--md-sys-color-error)" : "var(--md-sys-color-on-surface-variant)",
                }}>
                  {loadProgress.outlook.message}
                </p>
              )}
              {loadProgress?.lastLine && (
                <code style={{
                  display: "block", marginBottom: "12px", padding: "6px 10px",
                  borderRadius: "6px", background: "var(--md-sys-color-surface-variant)",
                  color: "var(--md-sys-color-on-surface-variant)",
                  fontSize: "0.74rem", fontFamily: "monospace", lineHeight: 1.45,
                  maxHeight: "72px", overflow: "hidden", wordBreak: "break-all",
                }}>
                  {loadProgress.lastLine}
                </code>
              )}
              {loadProgress && loadProgress.silentForMs > 60000 && (
                <p style={{ fontSize: "0.82rem", color: "var(--md-sys-color-outline)", lineHeight: 1.5, marginBottom: "12px" }}>
                  llama.cpp has printed nothing for {formatLoadDuration(loadProgress.silentForMs)}. Reading a model from an
                  external disk is slow the first time
                  {loadProgress.outlook?.bytesPerSecond
                    ? ` — this volume measured ${Math.round(loadProgress.outlook.bytesPerSecond / (1024 * 1024))} MB/s, so the copy is a one-time read of the same size as the load`
                    : ""}
                  — cache it in{" "}
                  <a href="#performance" style={{ color: "var(--md-sys-color-primary)" }}>
                    Settings → Text Generation → Performance
                  </a>
                  , or with the Cache it once button on the text model card, and later loads start in seconds.
                </p>
              )}
              <button className="m3-btn m3-btn-error" onClick={handleCancelLlmLoad}
                style={{ display: "inline-flex", alignItems: "center", gap: "8px", height: "38px", padding: "0 16px", fontSize: "0.85rem", borderRadius: "var(--md-shape-corner-medium)" }}
              >
                <Square size={14} fill="currentColor" />
                <span>Cancel Load</span>
              </button>
            </div>
          ) : (
            <>
              {messages.length === 0 && (
                <div className="chat-empty">
                  <div className="chat-empty-icon">
                    <Bot size={30} />
                  </div>
                  <h3>LUKE AI Chat</h3>
                  <p>Your private, offline AI assistant. Choose a GGUF model above and start a conversation — everything stays on your machine.</p>
                  {status.ready && (
                    <div className="chat-suggestions">
                      {[
                        { icon: "✍️", text: "Write a professional email to reschedule a meeting" },
                        { icon: "💡", text: "Explain how transformers work in simple terms" },
                        { icon: "🐛", text: "Help me debug this Python code" },
                        { icon: "📋", text: "Summarize the key points of a topic" },
                      ].map((s, i) => (
                        <button
                          key={i}
                          className="chat-suggestion-chip"
                          onClick={() => fillComposer(s.text)}
                        >
                          <span style={{ fontSize: "1rem", flexShrink: 0 }}>{s.icon}</span>
                          <span>{s.text}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {messages.map((message, index) => {
                const processed = processMessageContent(
                  Array.isArray(message.content) ? "" : (message.content || ""),
                  message.reasoning || "",
                  deepThinkEnabled
                );
                const displayContent = Array.isArray(message.content) ? message.content : processed.content;
                const displayReasoning = processed.reasoning;
                const hasDisplayContent = Array.isArray(displayContent)
                  ? displayContent.length > 0
                  : Boolean(String(displayContent || "").trim());

                return (
                  <div
                    key={`${message.role}-${index}`}
                    id={`chat-message-${index}`}
                    className={`chat-message-row ${message.role === "user" ? "user" : "ai"}${isBusy && index === messages.length - 1 && message.role === "assistant" ? " streaming" : ""}`}
                  >
                    {/* Avatar */}
                    <div className={`chat-avatar ${message.role === "user" ? "user" : "ai"}`}>
                      {message.role === "user" ? "You" : "AI"}
                    </div>

                    {/* Bubble + stats */}
                    <div className="chat-bubble-wrap">
                      <span className="chat-sender-label">
                        {message.role === "user" ? "You" : "LUKE AI"}
                      </span>
                      {message.role === "assistant" && displayReasoning && deepThinkEnabled && (
                        <ThinkingBlock
                          reasoning={displayReasoning}
                          thinkingDuration={message.thinkingDuration}
                          isComplete={!message.generationStats || message.generationStats.status === "complete"}
                        />
                      )}
                      {(hasDisplayContent || message.error) && (
                        <div className={`chat-bubble ${message.error ? "error" : ""}`}>
                          {Array.isArray(displayContent) ? (
                            <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                              {displayContent.map((item, idx) => {
                                if (item.type === "text") return <MarkdownRenderer key={idx} content={item.text} workMode={assistantMode === "work"} onSendToTerminal={sendCodeToTerminal} />;
                                if (item.type === "image_url") return (
                                  <img key={idx} src={item.image_url.url} alt="Attached image"
                                    style={{ maxWidth: "240px", maxHeight: "180px", objectFit: "contain", borderRadius: "8px", marginTop: "4px" }}
                                  />
                                );
                                return null;
                              })}
                            </div>
                          ) : (
                            <MarkdownRenderer content={displayContent} workMode={assistantMode === "work"} onSendToTerminal={sendCodeToTerminal} />
                          )}
                        </div>
                      )}
                      {message.role === "user" && Array.isArray(message.ragSources) && message.ragSources.length > 0 && (
                        <details className="chat-rag-sources">
                          <summary><Search size={13} /> Project sources used <span>{message.ragSources.length}</span></summary>
                          <div>{message.ragSources.map((source, sourceIndex) => <button type="button" key={`${source.root}-${source.path}-${source.start}`} onClick={() => { setRequestedWorkFile({ ...source, requestId: Date.now() }); setShowWorkTools(true); }} title={`Open ${source.path} in Work Files`}><code>{sourceIndex + 1}</code><span>{source.path}</span><small>{source.start}–{source.end} · score {source.score}</small></button>)}</div>
                        </details>
                      )}
                      {message.role === "assistant" && hasDisplayContent && (
                        <div className="chat-message-actions">
                          <CopyContentButton value={Array.isArray(displayContent) ? displayContent.map((item) => item?.text || "").join("\n") : displayContent} label="Copy response" />
                          <button type="button" className="chat-copy-button" disabled={isBusy} onClick={() => retryFromUserMessage(index - 1)} aria-label="Retry response"><RefreshCw size={14} /><span>Retry</span></button>
                          {messages[index - 1]?.role === "user" && (messages[index - 1].branchAlternatives || []).length > 0 && (
                            <div className="chat-branch-switcher" aria-label="Response branches">
                              <button type="button" disabled={isBusy} onClick={() => switchMessageBranch(index - 1, 0)} aria-label="Previous response branch"><ChevronLeft size={14} /></button>
                              <span>{(messages[index - 1].branchAlternatives || []).length + 1} branches</span>
                              <button type="button" disabled={isBusy} onClick={() => switchMessageBranch(index - 1, 0)} aria-label="Next response branch"><ChevronRight size={14} /></button>
                            </div>
                          )}
                        </div>
                      )}
                      {message.role === "user" && hasDisplayContent && (
                        <div className="chat-message-actions"><button type="button" className="chat-copy-button" disabled={isBusy} onClick={() => editAndRetryUserMessage(index)} aria-label="Edit message and retry"><Pencil size={14} /><span>Edit</span></button></div>
                      )}
                      {message.role === "assistant" && Array.isArray(message.webSources) && message.webSources.length > 0 && (
                        <div style={{
                          marginTop: "8px",
                          padding: "10px 12px",
                          border: "1px solid var(--border-color)",
                          borderRadius: "8px",
                          background: "var(--md-sys-color-surface-container)",
                          fontSize: "0.8rem",
                        }}>
                          <div style={{ display: "flex", alignItems: "center", gap: "6px", fontWeight: 700, marginBottom: "6px" }}>
                            <Globe2 size={13} />
                            <span>Sources</span>
                          </div>
                          <div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
                            {message.webSources.map((source, sourceIndex) => (
                              <a
                                key={`${source.url}-${sourceIndex}`}
                                href={safeExternalUrl(source.url) || undefined}
                                target="_blank"
                                rel="noreferrer"
                                style={{ color: "var(--md-sys-color-primary)", textDecoration: "none", overflowWrap: "anywhere" }}
                              >
                                [{source.index || sourceIndex + 1}] {source.title || source.url}
                              </a>
                            ))}
                          </div>
                        </div>
                      )}

                      {/* Generation stats pill */}
                      {message.role === "assistant" && message.generationStats && !message.error && (
                        <>
                          {message.generationStats.truncated && (
                            <div className="chat-generation-warning" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                              <span>
                                {message.generationStats.finishReason !== "length"
                                  ? "The response was interrupted and may be incomplete."
                                  : message.generationStats.continuations > 0
                                  ? `The answer was carried on ${message.generationStats.continuations === 1 ? "once" : `${message.generationStats.continuations} times`} and still reached the token limit.`
                                  : "The answer reached the token limit."}
                              </span>
                              <button
                                type="button"
                                className="chat-generation-continue"
                                disabled={isBusy || Boolean(loadingModel)}
                                onClick={() => continueFrom(index)}
                                title="Carry on from where the answer stopped"
                              >
                                Continue
                              </button>
                            </div>
                          )}
                          <div className={`chat-generation-stats ${message.generationStats.status}`}>
                          {message.generationStats.status === "starting" ? (
                            <><LoaderCircle size={11} className="progress-spinner" /> {message.generationStats.web ? "Searching web..." : message.generationStats.vision ? "Processing image..." : "Waiting for first token..."}</>
                          ) : message.generationStats.status === "streaming" ? (
                            <><span style={{ opacity: 0.7 }}>⚡</span> {message.generationStats.tokensPerSecond.toFixed(1)} tok/s</>
                          ) : (
                            <>{message.generationStats.tokens} tokens <span style={{ opacity: 0.5 }}>•</span> {formatGenerationTime(message.generationStats.seconds)}</>
                          )}
                          </div>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </>
          )}
          <div ref={bottomRef} />
        </div>
        {showJumpToLatest && (
          <button
            type="button"
            className="chat-jump-latest"
            onClick={jumpToLatest}
            title="เลื่อนไปข้อความล่าสุด"
            aria-label="เลื่อนไปข้อความล่าสุด"
          >
            <ArrowDown size={15} />
            <span>ล่าสุด</span>
          </button>
        )}
        </div>

        {slotModelName && (
          <div className="text-slot-notice" role="status">
            <Bot size={15} />
            <span>
              {assistantMode === "work" ? "Work" : "Chat"} model: <strong>{slotModelName}</strong>
              {" · "}
              <code>ctx {Number(activeSlotProfile?.contextSize) || "auto"} · temp {Number(activeSlotProfile?.temperature)}</code>
              {slotNeedsSwap
                ? " · the other tab keeps its own model, so it reloads when you switch"
                : " · shared with the other tab, so switching never reloads"}
            </span>
          </div>
        )}

        {workModelNotice && (
          <div className="work-model-notice" role="status">
            <ShieldAlert size={15} />
            <span>{workModelNotice}</span>
            <button type="button" onClick={() => setWorkModelNotice("")} aria-label="Dismiss">×</button>
          </div>
        )}

        {workEchoNotice && (
          <div className="work-echo-notice" role="status">
            <ShieldAlert size={15} />
            <span>{workEchoNotice}</span>
            <button type="button" onClick={() => setWorkEchoNotice("")} aria-label="Dismiss">×</button>
          </div>
        )}

        {/* ─── Multi-Model Arena ──────────────────────────────── */}
        {/* LUKE_AI_TEXT_MODEL_ARENA_RENDER_V1 */}
        <ModelArenaPanel
          models={models}
          enabled={arenaEnabled}
          onToggle={setArenaEnabled}
          selectedIds={arenaSelectedIds}
          onToggleModel={handleArenaToggleModel}
          maximumModels={Number(arenaPolicy?.selection?.maximumModels || 3)}
          loadedIds={(arenaStatus.instances || []).map((instance) => instance.modelId)}
          loadingIds={arenaLoadingIds}
          running={arenaRunning}
          busy={isBusy && !arenaRunning}
          results={arenaResults}
          evaluation={arenaEvaluation}
          warnings={arenaWarnings}
          onPreload={handleArenaPreload}
          onUnloadAll={handleArenaUnloadAll}
          onStop={handleArenaStop}
          onUseAnswer={handleArenaUseAnswer}
          onRate={handleArenaRate}
          chosenModelId={arenaChosenModelId}
          policy={arenaPolicy}
          onPolicyChange={handleArenaPolicyChange}
        />

        {/* ─── Composer ───────────────────────────────────────── */}
        <div className="chat-composer" onDragOver={(event) => { if (event.dataTransfer?.types?.includes("Files")) event.preventDefault(); }} onDrop={(event) => { if (!event.dataTransfer?.files?.length) return; event.preventDefault(); addAttachmentFiles(event.dataTransfer.files); }}>
          {messageQueue.length > 0 && (
            <div className="chat-message-queue" aria-label="Queued messages" aria-live="polite">
              <div className="chat-message-queue-heading"><strong>Next messages</strong><span>{messageQueue.length} queued{messageQueuePaused ? " · Paused after recovery" : ""}{messageQueuePaused && <button type="button" onClick={() => setMessageQueuePaused(false)} aria-label="Resume recovered queued messages" style={{ marginLeft: 8, padding: "4px 8px", border: "1px solid var(--border-color)", borderRadius: 7, background: "transparent", color: "inherit", cursor: "pointer" }}>Resume</button>}</span></div>
              {messageQueue.map((item, index) => (
                <div className="chat-message-queue-item" key={item.id}>
                  <span className="chat-message-queue-number">{index + 1}</span>
                  <input value={item.text} aria-label={`Edit queued message ${index + 1}`} onChange={(event) => setMessageQueue((current) => current.map((candidate) => candidate.id === item.id ? { ...candidate, text: event.target.value } : candidate))} />
                  <button type="button" onClick={() => setMessageQueue((current) => {
                    if (index === 0) return current;
                    const next = [...current];
                    [next[index - 1], next[index]] = [next[index], next[index - 1]];
                    return next;
                  })} disabled={index === 0} aria-label={`Move queued message ${index + 1} up`}><ArrowUp size={14} /></button>
                  <button type="button" onClick={() => setMessageQueue((current) => {
                    if (index >= current.length - 1) return current;
                    const next = [...current];
                    [next[index], next[index + 1]] = [next[index + 1], next[index]];
                    return next;
                  })} disabled={index === messageQueue.length - 1} aria-label={`Move queued message ${index + 1} down`}><ArrowDown size={14} /></button>
                  <button type="button" onClick={() => setMessageQueue((current) => current.filter((candidate) => candidate.id !== item.id))} aria-label={`Remove queued message ${index + 1}`}><X size={14} /></button>
                </div>
              ))}
            </div>
          )}
          {/* Attachment previews */}
          {attachments.length > 0 && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", paddingBottom: "10px" }}>
              {attachments.map((att) => (
                <div key={att.id} style={{
                  position: "relative", display: "flex", alignItems: "center", gap: "6px",
                  padding: "6px 28px 6px 8px",
                  background: "var(--md-sys-color-surface-variant)",
                  border: "1px solid var(--border-color)",
                  borderRadius: "8px", fontSize: "0.8rem", maxWidth: "200px"
                }}>
                  {att.type === "image" ? (
                    <img src={att.dataUrl} alt={att.name} style={{ width: "24px", height: "24px", objectFit: "cover", borderRadius: "3px" }} />
                  ) : att.type === "audio" ? (
                    <LoaderCircle size={17} className="spin" aria-label="Transcribing audio" />
                  ) : att.archive ? (
                    <span style={{ fontWeight: 600 }}>🗜️</span>
                  ) : (
                    <span style={{ fontWeight: 600 }}>{att.transcript ? "🎙️" : "📄"}</span>
                  )}
                  <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", color: "var(--md-sys-color-on-surface-variant)" }} title={att.name}>
                    {att.name}
                    {att.status === "transcribing" ? " · Transcribing…" : att.transcript ? " · Transcript ready" : ""}
                    {att.archive ? ` · ${att.archive.included}/${att.archive.entries} ไฟล์ข้อความ` : ""}
                    {att.status === "reading" ? " · Reading archive…" : ""}
                  </span>
                  <button
                    onClick={() => setAttachments(prev => prev.filter(item => item.id !== att.id))}
                    style={{
                      position: "absolute", right: "4px", top: "50%", transform: "translateY(-50%)",
                      background: "none", border: "none", color: "var(--md-sys-color-error)",
                      cursor: "pointer", padding: "2px", display: "flex", alignItems: "center", justifyContent: "center"
                    }}
                  >
                    <X size={14} />
                  </button>
                </div>
              ))}
            </div>
          )}

          {chatFolders.length > 0 && (
            <div className="chat-folder-strip" role="group" aria-label="Approved folders">
              {chatFolders.map((folder) => (
                <div className={`chat-folder-chip ${folder.canWrite ? "editable" : ""}`} key={folder.root} title={`${folder.root}\nApproved for this session · ${folder.canWrite ? "read and edit" : "read-only"}`}>
                  <ShieldCheck size={14} className="chat-folder-chip-badge" />
                  <span className="chat-folder-chip-name">{folder.name}</span>
                  <span className="chat-folder-chip-meta">
                    {folder.files?.length ? `${folder.files.length} files` : "approved"} · {folder.canWrite ? "editable" : "read-only"}
                  </span>
                  <button
                    type="button"
                    onClick={() => void revokeChatFolder(folder)}
                    aria-label={`Revoke access to ${folder.root}`}
                    title="Revoke access to this folder"
                  >
                    <X size={13} />
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Input container with vertical layout */}
          <div className="chat-composer-inner">
            <div className="chat-composer-textarea-container">
              {composerAssist && (
                <div className="chat-model-dropdown-menu" style={{ top: "auto", bottom: "calc(100% + 6px)", minWidth: 0 }} role="listbox" aria-label="Composer commands and mentions">
                  {composerAssist === "/" && [["/search", "Search chats"], ["/new", "Start a new chat"], ...(assistantMode === "work" ? [["/memory", "Open Project Memory"], ["/checkpoint", "Save conversation checkpoint"]] : [])].map(([value, label]) => <button type="button" className="chat-model-dropdown-item" key={value} onClick={() => { fillComposer(value); setComposerAssist(""); }}><code>{value}</code><span>{label}</span></button>)}
                  {composerAssist === "@" && [["@project", activeProject?.name ? `Project: ${activeProject.name}` : "Current project"], ["@folder", activeProject?.sourceFolders?.[0] || "Project source folder"], ["@file", "Attach a local file"]].map(([value, label]) => <button type="button" className="chat-model-dropdown-item" key={value} onClick={() => {
                    if (value === "@file") { fileInputRef.current?.click(); setComposerAssist(""); return; }
                    if (value === "@folder" && activeProject?.sourceFolders?.[0]) insertComposerValue(`@folder(${activeProject.sourceFolders[0]})`);
                    else if (value === "@project" && activeProject?.name) insertComposerValue(`@project(${activeProject.name})`);
                    else insertComposerValue(value);
                  }}><code>{value}</code><span>{label}</span></button>)}
                </div>
              )}
              <textarea
                key={draftStorageKey}
                ref={textareaRef}
                className="chat-composer-textarea"
                defaultValue={readChatDraft(draftStorageKey)}
                onInput={(event) => { const value = event.currentTarget.value; updateComposerDraft(value); setComposerAssist(value.match(/(?:^|\s)([@/])[^\s]*$/)?.[1] || ""); }}
                onPaste={(event) => { const files = Array.from(event.clipboardData?.files || []); if (files.length) { event.preventDefault(); addAttachmentFiles(files); } }}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
                    event.preventDefault();
                    sendMessage();
                  }
                }}
                placeholder={status.ready ? (assistantMode === "work" ? "What should we work on? (Shift+Enter for new line)" : "Message your local model... (Shift+Enter for new line)") : "Select and load a GGUF model above to begin"}
                disabled={!status.ready}
                rows={1}
              />
            </div>

            <div className="chat-composer-toolbar">
              <div className="chat-composer-toolbar-left">
                <input type="file" ref={fileInputRef} style={{ display: "none" }} multiple accept="image/jpeg,image/png,image/webp,audio/wav,audio/mpeg,audio/mp4,audio/aac,audio/ogg,audio/webm,audio/flac,.wav,.mp3,.m4a,.aac,.ogg,.webm,.flac,.pdf,.doc,.docx,.pptx,.xlsx,.zip,application/zip,application/x-zip-compressed,.txt,.md,.markdown,.csv,.tsv,.log,.rtf,.tex,.diff,.patch,.properties,.conf,.cfg,.js,.jsx,.ts,.tsx,.py,.json,.jsonl,.css,.scss,.html,.java,.cpp,.c,.h,.rs,.go,.sh,.bat,.ps1,.xml,.yaml,.yml,.toml,.ini,.env,.sql,.vue,.svelte,.php,.rb,.swift,.kt,.gradle,.cmake" onChange={handleFileChange} />
                <button
                  className="chat-composer-attach-btn"
                  onClick={() => fileInputRef.current?.click()}
                  title={
                    !status.ready
                      ? "Attach files now — load a text model to send them"
                      : supportsVision
                        ? "Attach, paste, or drop files, images, and audio"
                        : "Attach audio, text, code, or XLSX files. Images require a vision model."
                  }
                >
                  <Paperclip size={17} />
                </button>
                <button
                  className={`chat-composer-folder-btn ${chatFolders.length > 0 ? "active" : ""}`}
                  onClick={chooseChatFolder}
                  disabled={folderPickerBusy}
                  title={
                    folderPickerBusy
                      ? "Choosing folder…"
                      : "Attach a folder — LUKE AI reads only the folder you approve, and only after you approve it"
                  }
                  aria-label="Attach an approved folder"
                >
                  <FolderPlus size={17} />
                </button>
                <button
                  className={`chat-composer-deepthink-btn web-search-btn ${useWebSearch ? "active" : ""}`}
                  onClick={() => setUseWebSearch((value) => !value)}
                  disabled={!status.ready}
                  title={useWebSearch ? "Disable web search" : "Enable web search"}
                >
                  <Globe2 size={14} />
                  <span>Web</span>
                </button>

                {status.ready && supportsThinking && (
                  <button
                    className={`chat-composer-deepthink-btn deepthink-btn ${deepThinkEnabled ? "active" : ""}`}
                    onClick={handleThinkingToggle}
                    title={deepThinkEnabled ? "Disable DeepThink reasoning" : "Enable DeepThink reasoning"}
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" className={deepThinkEnabled ? "rotate-anim" : ""}>
                      <circle cx="12" cy="12" r="3" />
                      <ellipse cx="12" cy="12" rx="3" ry="9" />
                      <ellipse cx="12" cy="12" rx="9" ry="3" />
                    </svg>
                    <span>DeepThink</span>
                  </button>
                )}
                {assistantMode === "work" && (
                  <div className="work-approval-selector" ref={approvalMenuRef}>
                    <button type="button" className="work-approval-trigger" onClick={() => setShowApprovalMenu((open) => !open)} aria-expanded={showApprovalMenu} aria-haspopup="menu">
                      {approvalMode === "ask" ? <Hand size={14} /> : approvalMode === "full" ? <ShieldAlert size={14} /> : approvalMode === "custom" ? <Settings2 size={14} /> : <ShieldCheck size={14} />}
                      <span>{{ ask: "Ask for approval", auto: "Approve for me", full: "Full Access", custom: "Custom" }[approvalMode]}</span>
                      <ChevronDown size={13} />
                    </button>
                    {showApprovalMenu && (
                      <div className="work-approval-menu" role="menu" aria-label="Work approval policy">
                        <div className="work-approval-heading"><span>How should Work actions be approved?</span></div>
                        {[
                          { id: "ask", icon: Hand, title: "Ask for approval", detail: "Ask before commands, external files, apps, and internet access" },
                          { id: "auto", icon: ShieldCheck, title: "Approve for me", detail: "Only ask for actions detected as potentially unsafe" },
                          { id: "full", icon: ShieldAlert, title: "Full Access", detail: "Broad access to project files, commands, and internet" },
                          { id: "custom", icon: Settings2, title: "Custom", detail: "Use permissions configured for this project" },
                        ].map((option) => {
                          const Icon = option.icon;
                          return (
                            <button type="button" role="menuitemradio" aria-checked={approvalMode === option.id} className={option.id === "full" ? "danger" : ""} key={option.id} onClick={() => {
                              if (option.id === "full" && !window.confirm("Full Access allows broad project-file, command, app, and network access. Enable it for this Work session?")) return;
                              setApprovalMode(option.id);
                              setShowApprovalMenu(false);
                            }}>
                              <Icon size={18} />
                              <span><b>{option.title}</b><small>{option.detail}</small></span>
                              {approvalMode === option.id && <Check size={17} />}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="chat-composer-toolbar-right">
                {isBusy && status.ready && (
                  <button className="chat-composer-stop-btn" onClick={handleStopGeneration} title="Stop generation">
                    <Square size={15} fill="currentColor" />
                  </button>
                )}
                <button
                  className="chat-composer-send-btn"
                  onClick={() => void sendMessage()}
                  disabled={(!draftAvailable && attachments.length === 0) || !status.ready || attachments.some((attachment) => attachment.status === "transcribing")}
                  title={attachments.some((attachment) => attachment.status === "transcribing") ? "Wait for audio transcription" : isBusy ? "Add message to queue" : "Send message"}
                >
                  <Send size={17} />
                </button>
              </div>
            </div>
          </div>
          <div className="chat-composer-hint">Enter to send &nbsp;·&nbsp; Shift+Enter for new line</div>
        </div>
        {assistantMode === "work" && showBottomTerminal && <WorkTerminalDock project={activeProject} setProjects={setProjects} onUpdatePlan={handleTerminalPlan} onClose={() => setShowBottomTerminal(false)} />}
      </section>
      {assistantMode === "work" && showWorkTools && <WorkToolsPanel project={activeProject} setProjects={setProjects} approvalMode={approvalMode} requestedFile={requestedWorkFile} onClose={() => setShowWorkTools(false)} />}
      {assistantMode === "work" && showWorkGithub && <WorkGithubPanel project={activeProject} onClose={() => setShowWorkGithub(false)} />}
      {assistantMode === "work" && showWorkAgent && <WorkAgentPanel tasks={workTasks} review={workReview} onRevert={revertWorkRun} onClose={() => setShowWorkAgent(false)} busy={workAgentBusy} />}
      {assistantMode === "work" && showProjectMemory && <ProjectMemoryPanel project={activeProject} messages={messages} onRestore={(checkpoint) => { setMessages(checkpoint.messages); if (activeConversationId) saveConversationState(activeConversationId, checkpoint.messages, selectedModel); }} onClose={() => setShowProjectMemory(false)} />}
      {folderApproval && (
        <div className="chat-folder-approval-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !folderPickerBusy) setFolderApproval(null); }}>
          <div className="chat-folder-approval" role="dialog" aria-modal="true" aria-labelledby="chat-folder-approval-title">
            <h2 id="chat-folder-approval-title"><ShieldCheck size={18} /> Approve folder access</h2>
            <p className="chat-folder-approval-question">Allow LUKE AI to work inside this folder?</p>
            <p className="chat-folder-approval-path" title={folderApproval.root}>{folderApproval.root}</p>
            <ul className="chat-folder-approval-guarantees">
              <li><Check size={14} /> It can read <strong>only this folder</strong> and the files inside it.</li>
              <li><Check size={14} /> It <strong>cannot</strong> open, list, read, or change any other folder on this computer.</li>
              <li><Check size={14} /> Files are written with a temporary file and renamed, so a failed edit cannot leave a half-written file behind.</li>
            </ul>
            <label className="chat-folder-approval-toggle">
              <input
                type="checkbox"
                checked={folderApproval.canWrite === true}
                onChange={(event) => setFolderApproval((current) => (current ? { ...current, canWrite: event.currentTarget.checked } : current))}
              />
              <span>
                <strong>Allow LUKE AI to edit files in this folder</strong>
                <small>{folderApproval.canWrite === true ? "Read and write — changes are saved inside this folder only." : "Read only — it will never change a file."}</small>
              </span>
            </label>
            <p className="chat-folder-approval-note">
              Commands and the terminal stay Work Mode only, even with editing on. You still confirm every edit before it is written.
              The approval stays in memory for this session only: close LUKE AI STUDIO and it is gone, so you approve again next time.
              Remove the folder chip to revoke it instantly.
            </p>
            <div className="chat-folder-approval-actions">
              <button type="button" onClick={() => setFolderApproval(null)} disabled={folderPickerBusy}>Cancel</button>
              <button type="button" className="primary" onClick={approveChatFolder} disabled={folderPickerBusy}>{folderPickerBusy ? "Approving…" : folderApproval.canWrite === true ? "Approve for me (read + edit)" : "Approve for me (read only)"}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
function parseInlineMarkdown(text) {
  const regex = /(\*\*.*?\*\*|`.*?`|\*.*?\*|\[.*?\]\(.*?\))/g;
  const parts = text.split(regex);

  return parts.map((part, idx) => {
    if (part.startsWith("**") && part.endsWith("**")) {
      return <strong key={idx} style={{ fontWeight: 700 }}>{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith("`") && part.endsWith("`")) {
      return <code key={idx} style={{ 
        fontFamily: "monospace", 
        background: "var(--md-sys-color-surface-variant)", 
        padding: "2px 4px", 
        borderRadius: "4px",
        fontSize: "0.85rem"
      }}>{part.slice(1, -1)}</code>;
    }
    if (part.startsWith("*") && part.endsWith("*")) {
      return <em key={idx} style={{ fontStyle: "italic" }}>{part.slice(1, -1)}</em>;
    }
    if (part.startsWith("[") && part.includes("](") && part.endsWith(")")) {
      const match = part.match(/\[(.*?)\]\((.*?)\)/);
      if (match) {
        // Model output, not app code: a link in it is a value to check, not a
        // command to obey. javascript: and friends become plain text.
        const href = safeExternalUrl(match[2]);
        if (!href) return <span key={idx}>{match[1]}</span>;
        return (
          <a key={idx} href={href} target="_blank" rel="noopener noreferrer" style={{ color: "var(--md-sys-color-primary)", textDecoration: "underline" }}>
            {match[1]}
          </a>
        );
      }
    }
    return part;
  });
}

export const MarkdownRenderer = memo(function MarkdownRenderer({ content, workMode = false, onSendToTerminal }) {
  if (typeof content !== 'string') return null;

  // When the model labels its own blocks, they are honoured as written. When it
  // forgets entirely, the split is made here instead, so a command never ends
  // up stranded in the middle of a paragraph, where it can neither be copied
  // nor run.
  const fromJson = workMode ? expandJsonAnswer(content) : content;
  const structured = workMode && !fromJson.includes("```")
    ? splitAnswerBlocks(fromJson).map((block) => ["```" + block.type, block.content, "```"].join("\n")).join("\n")
    : fromJson;
  // A ```text fence is an explanation the model labelled as prose, so the
  // fence is taken away and the words are rendered as words — not as a slab of
  // monospace. Everything else keeps its fence.
  const unfenced = structured.replace(/```text\n([\s\S]*?)```/g, "$1");
  const parts = unfenced.split(/(```[\s\S]*?```)/g);

  return (
    <div className="markdown-body" style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
      {parts.map((part, index) => {
        if (part.startsWith("```") && part.endsWith("```")) {
          const match = part.match(/```(\w*)\n([\s\S]*?)```/);
          const lang = String(match ? match[1] : "").toLowerCase();
          const code = match ? match[2] : part.slice(3, -3);
          // Only a block that could actually be run is offered to the Terminal;
          // a JSON payload or a diff has no business there.
          const runnable = workMode && Boolean(onSendToTerminal) && !["json", "diff", "markdown", "md", "text", ""].includes(lang);
          return (
            <div className="chat-code-block" key={index}>
              <div className="chat-code-header">
                <span>{lang === "code" ? "Run in Terminal" : (lang || "Code")}</span>
                <span style={{ display: "inline-flex", gap: 6 }}><CopyContentButton value={code.trim()} label="Copy code" />{runnable && <button type="button" className="chat-copy-button" onClick={() => onSendToTerminal(code.trim())} aria-label="Send code to Work Terminal"><PanelBottom size={14} /><span>Terminal</span></button>}</span>
              </div>
              <pre style={{
              background: "var(--md-sys-color-surface-variant)", 
              color: "var(--md-sys-color-on-surface-variant)",
              padding: "12px", 
              borderRadius: "6px", 
              fontFamily: "monospace", 
              fontSize: "0.85rem",
              overflowX: "auto",
              margin: 0,
              border: "1px solid var(--border-color)",
              whiteSpace: "pre-wrap",
              wordBreak: "break-all"
            }}>
              <code>{code.trim()}</code>
            </pre>
            </div>
          );
        } else {
          const rawLines = part.split(/\r?\n/);
          const blocks = [];
          let currentBlock = null;

          for (let i = 0; i < rawLines.length; i++) {
            const line = rawLines[i];
            const trimmed = line.trim();

            if (trimmed.startsWith("### ")) {
              if (currentBlock) { blocks.push(currentBlock); currentBlock = null; }
              blocks.push({ type: "h4", content: trimmed.slice(4) });
            } else if (trimmed.startsWith("## ")) {
              if (currentBlock) { blocks.push(currentBlock); currentBlock = null; }
              blocks.push({ type: "h3", content: trimmed.slice(3) });
            } else if (trimmed.startsWith("# ")) {
              if (currentBlock) { blocks.push(currentBlock); currentBlock = null; }
              blocks.push({ type: "h2", content: trimmed.slice(2) });
            } else if (trimmed.startsWith("* ") || trimmed.startsWith("- ")) {
              const itemContent = trimmed.slice(2);
              if (currentBlock && currentBlock.type === "ul") {
                currentBlock.items.push(itemContent);
              } else {
                if (currentBlock) { blocks.push(currentBlock); }
                currentBlock = { type: "ul", items: [itemContent] };
              }
            } else {
              const numMatch = trimmed.match(/^(\d+)\.\s+(.*)/);
              if (numMatch) {
                const itemContent = numMatch[2];
                if (currentBlock && currentBlock.type === "ol") {
                  currentBlock.items.push(itemContent);
                } else {
                  if (currentBlock) { blocks.push(currentBlock); }
                  currentBlock = { type: "ol", items: [itemContent] };
                }
              } else if (trimmed === "") {
                if (currentBlock) { blocks.push(currentBlock); currentBlock = null; }
                blocks.push({ type: "spacer" });
              } else {
                if (currentBlock && currentBlock.type === "p") {
                  currentBlock.lines.push(line);
                } else {
                  if (currentBlock) { blocks.push(currentBlock); }
                  currentBlock = { type: "p", lines: [line] };
                }
              }
            }
          }
          if (currentBlock) {
            blocks.push(currentBlock);
          }

          return blocks.map((block, blockIdx) => {
            switch (block.type) {
              case "h4":
                return <h4 key={blockIdx} style={{ fontSize: "1.05rem", fontWeight: 700, margin: "10px 0 4px 0", color: "var(--md-sys-color-primary)" }}>{parseInlineMarkdown(block.content)}</h4>;
              case "h3":
                return <h3 key={blockIdx} style={{ fontSize: "1.2rem", fontWeight: 700, margin: "14px 0 6px 0", color: "var(--md-sys-color-primary)" }}>{parseInlineMarkdown(block.content)}</h3>;
              case "h2":
                return <h2 key={blockIdx} style={{ fontSize: "1.35rem", fontWeight: 700, margin: "18px 0 8px 0", color: "var(--md-sys-color-primary)" }}>{parseInlineMarkdown(block.content)}</h2>;
              case "ul":
                return (
                  <ul key={blockIdx} style={{ margin: "6px 0 6px 24px", padding: 0, listStyleType: "disc", display: "block" }}>
                    {block.items.map((item, itemIdx) => (
                      <li key={itemIdx} style={{ fontSize: "0.9rem", lineHeight: 1.5, marginBottom: "4px", display: "list-item" }}>{parseInlineMarkdown(item)}</li>
                    ))}
                  </ul>
                );
              case "ol":
                return (
                  <ol key={blockIdx} style={{ margin: "6px 0 6px 24px", padding: 0, listStyleType: "decimal", display: "block" }}>
                    {block.items.map((item, itemIdx) => (
                      <li key={itemIdx} style={{ fontSize: "0.9rem", lineHeight: 1.5, marginBottom: "4px", display: "list-item" }}>{parseInlineMarkdown(item)}</li>
                    ))}
                  </ol>
                );
              case "spacer":
                return <div key={blockIdx} style={{ height: "6px" }} />;
              case "p":
                return <p key={blockIdx} style={{ margin: "2px 0", fontSize: "0.9rem", lineHeight: 1.5 }}>{parseInlineMarkdown(block.lines.join(" "))}</p>;
              default:
                return null;
            }
          });
        }
      })}
    </div>
  );
});

export default TextChat;
