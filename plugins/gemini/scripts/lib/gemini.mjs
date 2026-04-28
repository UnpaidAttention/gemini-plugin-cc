/**
 * Gemini runtime layer. Mirrors the codex.mjs API surface but speaks ACP under the hood.
 *
 * Same exports the companion entry point depends on:
 *   - getGeminiAvailability(cwd)
 *   - getGeminiAuthStatus(cwd)
 *   - getSessionRuntimeStatus(env, cwd)
 *   - runAcpReview(cwd, options)        — review using session/prompt with a structured prompt
 *   - runAcpTurn(cwd, options)          — task using session/prompt
 *   - interruptAcpTurn(cwd, {sessionId, turnId})
 *   - findLatestTaskThread(cwd)         — uses gemini --list-sessions
 *   - parseStructuredOutput(rawOutput, fallback)
 *   - readOutputSchema(path)
 *   - DEFAULT_CONTINUE_PROMPT, TASK_THREAD_PREFIX
 *   - buildPersistentTaskThreadName(prompt)
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { readJsonFile } from "./fs.mjs";
import { BROKER_BUSY_RPC_CODE, BROKER_ENDPOINT_ENV, GeminiAcpClient } from "./acp-client.mjs";
import { loadBrokerSession } from "./broker-lifecycle.mjs";
import { binaryAvailable, runCommand } from "./process.mjs";

const SERVICE_NAME = "claude_code_gemini_plugin";
const TASK_THREAD_PREFIX = "Gemini Companion Task";
const DEFAULT_CONTINUE_PROMPT =
  "Continue from the current thread state. Pick the next highest-value step and follow through until the task is resolved.";

// Mode mapping: codex sandbox -> gemini ACP mode id
const MODE_MAP = new Map([
  ["read-only", "plan"],
  ["workspace-write", "auto_edit"],
  ["danger-full-access", "yolo"]
]);

function modeFromSandbox(sandbox) {
  if (!sandbox) return "default";
  return MODE_MAP.get(sandbox) ?? sandbox;
}

function cleanGeminiStderr(stderr) {
  return String(stderr ?? "")
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(
      (line) =>
        line &&
        !line.startsWith("[WARN] Skipping unreadable directory:") &&
        !line.startsWith("[DEBUG]") &&
        !line.startsWith("Ignore file not found:") &&
        !line.startsWith("Hook registry initialized") &&
        !line.startsWith("Hook system initialized")
    )
    .join("\n");
}

function buildShortenedPrompt(prompt, limit = 56) {
  const normalized = String(prompt ?? "").trim().replace(/\s+/g, " ");
  if (!normalized) return "";
  if (normalized.length <= limit) return normalized;
  return `${normalized.slice(0, limit - 3)}...`;
}

function buildTaskThreadName(prompt) {
  const excerpt = buildShortenedPrompt(prompt, 56);
  return excerpt ? `${TASK_THREAD_PREFIX}: ${excerpt}` : TASK_THREAD_PREFIX;
}

function looksLikeVerificationCommand(command) {
  return /\b(test|tests|lint|build|typecheck|type-check|check|verify|validate|pytest|jest|vitest|cargo test|npm test|pnpm test|yarn test|go test|mvn test|gradle test|tsc|eslint|ruff)\b/i.test(
    command
  );
}

function emitProgress(onProgress, message, phase = null, extra = {}) {
  if (!onProgress || !message) return;
  if (!phase && Object.keys(extra).length === 0) {
    onProgress(message);
    return;
  }
  onProgress({ message, phase, ...extra });
}

function emitLogEvent(onProgress, options = {}) {
  if (!onProgress) return;
  onProgress({
    message: options.message ?? "",
    phase: options.phase ?? null,
    stderrMessage: options.stderrMessage ?? null,
    logTitle: options.logTitle ?? null,
    logBody: options.logBody ?? null
  });
}

function shorten(text, limit = 96) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  if (!normalized) return "";
  if (normalized.length <= limit) return normalized;
  return `${normalized.slice(0, limit - 3)}...`;
}

/**
 * Captures a single session/prompt turn by tracking session/update notifications.
 * Returns {status, finalMessage, reasoningSummary, touchedFiles, commandExecutions, error, stderr, sessionId, turnId}
 */
async function captureTurn(client, sessionId, startRequest, options = {}) {
  const state = {
    sessionId,
    turnId: options.turnId ?? null,
    onProgress: options.onProgress ?? null,
    completed: false,
    finalMessage: "",
    reasoningSummary: [],
    fileChanges: [],
    touchedFiles: new Set(),
    commandExecutions: [],
    error: null,
    stopReason: null,
    bufferedNotifications: [],
    completion: null,
    resolveCompletion: null,
    rejectCompletion: null
  };

  state.completion = new Promise((resolve, reject) => {
    state.resolveCompletion = resolve;
    state.rejectCompletion = reject;
  });

  const previousHandler = client.notificationHandler;

  function processNotification(message) {
    if (message.method !== "session/update") {
      if (previousHandler) previousHandler(message);
      return;
    }
    const params = message.params ?? {};
    if (params.sessionId && params.sessionId !== sessionId) {
      // Notification for a different session — pass through.
      if (previousHandler) previousHandler(message);
      return;
    }
    const update = params.update ?? {};
    const kind = update.sessionUpdate;

    switch (kind) {
      case "agent_message_chunk": {
        const chunk = update.content?.text ?? "";
        if (chunk) {
          state.finalMessage += chunk;
          emitProgress(state.onProgress, `Agent message chunk (${chunk.length} chars).`, "running");
        }
        break;
      }
      case "agent_thought_chunk": {
        const text = update.content?.text ?? "";
        if (text) {
          state.reasoningSummary.push(text);
          emitLogEvent(state.onProgress, {
            message: `Reasoning: ${shorten(text, 96)}`,
            phase: "investigating",
            logTitle: "Reasoning summary",
            logBody: text
          });
        }
        break;
      }
      case "tool_call": {
        const toolName = update.title ?? update.kind ?? "tool";
        const phase =
          update.kind === "execute" || update.kind === "command"
            ? looksLikeVerificationCommand(update.title ?? "")
              ? "verifying"
              : "running"
            : update.kind === "edit" || update.kind === "fileChange"
              ? "editing"
              : "investigating";
        emitProgress(state.onProgress, `Tool: ${shorten(String(toolName), 96)}`, phase);
        for (const loc of update.locations ?? []) {
          if (loc?.path) {
            state.touchedFiles.add(loc.path);
          }
        }
        if (update.kind === "edit" && Array.isArray(update.diff)) {
          state.fileChanges.push({ id: update.toolCallId ?? null, changes: update.diff });
        }
        if (update.kind === "execute" && update.title) {
          state.commandExecutions.push({ command: update.title, status: update.status ?? "started" });
        }
        break;
      }
      case "tool_call_update": {
        const toolName = update.title ?? "tool";
        const status = update.status ?? "in_progress";
        emitProgress(state.onProgress, `Tool ${shorten(String(toolName), 96)} ${status}.`, "running");
        if (status === "completed" && Array.isArray(update.locations)) {
          for (const loc of update.locations) {
            if (loc?.path) state.touchedFiles.add(loc.path);
          }
        }
        break;
      }
      case "plan": {
        if (Array.isArray(update.entries)) {
          for (const entry of update.entries) {
            if (entry?.content) {
              emitLogEvent(state.onProgress, {
                message: `Plan: ${shorten(entry.content, 96)}`,
                phase: "starting",
                logTitle: "Plan entry",
                logBody: entry.content
              });
            }
          }
        }
        break;
      }
      case "available_commands_update":
      case "current_mode_update":
      case "user_message_chunk":
        // Informational; ignore.
        break;
      default:
        // Unknown update kind — pass through to previous handler if any.
        if (previousHandler) previousHandler(message);
        break;
    }
  }

  client.setNotificationHandler((message) => {
    if (state.completed) {
      if (previousHandler) previousHandler(message);
      return;
    }
    processNotification(message);
  });

  try {
    const response = await startRequest();
    state.turnId = response.turnId ?? state.turnId ?? null;
    state.stopReason = response.stopReason ?? null;
    state.completed = true;
    return state;
  } catch (error) {
    state.error = error;
    state.completed = true;
    throw error;
  } finally {
    client.setNotificationHandler(previousHandler ?? null);
  }
}

async function withAcpClient(cwd, fn) {
  let client = null;
  try {
    client = await GeminiAcpClient.connect(cwd);
    const result = await fn(client);
    await client.close();
    return result;
  } catch (error) {
    const brokerRequested = client?.transport === "broker" || Boolean(process.env[BROKER_ENDPOINT_ENV]);
    const shouldRetryDirect =
      (client?.transport === "broker" && error?.rpcCode === BROKER_BUSY_RPC_CODE) ||
      (brokerRequested && (error?.code === "ENOENT" || error?.code === "ECONNREFUSED"));

    if (client) {
      await client.close().catch(() => {});
      client = null;
    }

    if (!shouldRetryDirect) throw error;

    const directClient = await GeminiAcpClient.connect(cwd, { disableBroker: true });
    try {
      return await fn(directClient);
    } finally {
      await directClient.close();
    }
  }
}

function buildPromptContent(prompt) {
  return [{ type: "text", text: prompt }];
}

async function newSession(client, cwd, options = {}) {
  const params = {
    cwd,
    mcpServers: options.mcpServers ?? []
  };
  const response = await client.request("session/new", params);
  const sessionId = response.sessionId;

  const desiredMode = modeFromSandbox(options.sandbox);
  if (desiredMode && desiredMode !== "default") {
    try {
      await client.request("session/set_mode", { sessionId, modeId: desiredMode });
    } catch {
      // older Gemini may not expose set_mode; ignore.
    }
  }

  if (options.model) {
    try {
      await client.request("session/set_model", { sessionId, modelId: options.model });
    } catch {
      // Some models may be unavailable on this account; let prompt fail clearly later.
    }
  }

  return { sessionId, modes: response.modes ?? null, models: response.models ?? null };
}

async function loadSession(client, cwd, sessionId, options = {}) {
  const response = await client.request("session/load", {
    cwd,
    sessionId,
    mcpServers: options.mcpServers ?? []
  });

  const desiredMode = modeFromSandbox(options.sandbox);
  if (desiredMode && desiredMode !== "default") {
    try {
      await client.request("session/set_mode", { sessionId, modeId: desiredMode });
    } catch {
      // ignore
    }
  }

  if (options.model) {
    try {
      await client.request("session/set_model", { sessionId, modelId: options.model });
    } catch {
      // ignore
    }
  }

  return { sessionId, modes: response?.modes ?? null, models: response?.models ?? null };
}

async function promptSession(client, sessionId, prompt) {
  return client.request("session/prompt", {
    sessionId,
    prompt: buildPromptContent(prompt)
  });
}

function buildAuthStatus(fields = {}) {
  return {
    available: true,
    loggedIn: false,
    detail: "not authenticated",
    source: "unknown",
    authMethod: null,
    verified: null,
    requiresGoogleAuth: null,
    provider: null,
    ...fields
  };
}

function detectAuthFromEnv(env = process.env) {
  if (env.GEMINI_API_KEY && env.GEMINI_API_KEY.trim()) {
    return {
      loggedIn: true,
      detail: "GEMINI_API_KEY environment variable is set",
      source: "env",
      authMethod: "gemini-api-key",
      verified: false,
      requiresGoogleAuth: false
    };
  }

  if (env.GOOGLE_API_KEY && env.GOOGLE_API_KEY.trim()) {
    return {
      loggedIn: true,
      detail: "GOOGLE_API_KEY environment variable is set",
      source: "env",
      authMethod: "google-api-key",
      verified: false,
      requiresGoogleAuth: false
    };
  }

  if (env.GOOGLE_APPLICATION_CREDENTIALS && env.GOOGLE_APPLICATION_CREDENTIALS.trim()) {
    return {
      loggedIn: true,
      detail: "GOOGLE_APPLICATION_CREDENTIALS is set (Vertex AI)",
      source: "env",
      authMethod: "vertex-ai",
      verified: false,
      requiresGoogleAuth: false
    };
  }

  return null;
}

function detectOAuthCachedCredentials() {
  const home = process.env.HOME || process.env.USERPROFILE;
  if (!home) return null;
  const candidates = [
    path.join(home, ".gemini", "oauth_creds.json"),
    path.join(home, ".config", "gemini", "oauth_creds.json"),
    path.join(home, ".config", "google-gemini", "credentials.json")
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function getGeminiAvailability(cwd) {
  const versionStatus = binaryAvailable("gemini", ["--version"], { cwd });
  if (!versionStatus.available) return versionStatus;

  // Verify --acp is supported by checking help. (We can't run gemini --acp synchronously
  // without it expecting stdin; instead inspect --help.)
  const helpStatus = runCommand("gemini", ["--help"], { cwd });
  const supportsAcp =
    !helpStatus.error && helpStatus.status === 0 && /(^|\s)--acp(\s|$)/m.test(`${helpStatus.stdout}\n${helpStatus.stderr}`);
  if (!supportsAcp) {
    return {
      available: false,
      detail: `${versionStatus.detail}; ACP runtime unavailable: --acp flag not present in this Gemini CLI version`
    };
  }

  return {
    available: true,
    detail: `${versionStatus.detail}; ACP runtime available`
  };
}

export function getSessionRuntimeStatus(env = process.env, cwd = process.cwd()) {
  const endpoint = env?.[BROKER_ENDPOINT_ENV] ?? loadBrokerSession(cwd)?.endpoint ?? null;
  if (endpoint) {
    return {
      mode: "shared",
      label: "shared session",
      detail: "This Claude session is configured to reuse one shared Gemini ACP runtime.",
      endpoint
    };
  }

  return {
    mode: "direct",
    label: "direct startup",
    detail: "No shared Gemini ACP runtime is active yet. The first review or task command will start one on demand.",
    endpoint: null
  };
}

export async function getGeminiAuthStatus(cwd, options = {}) {
  const env = options.env ?? process.env;
  const availability = getGeminiAvailability(cwd);
  if (!availability.available) {
    return {
      available: false,
      loggedIn: false,
      detail: availability.detail,
      source: "availability",
      authMethod: null,
      verified: null,
      requiresGoogleAuth: null,
      provider: null
    };
  }

  const envAuth = detectAuthFromEnv(env);
  if (envAuth) {
    return buildAuthStatus(envAuth);
  }

  const oauthFile = detectOAuthCachedCredentials();
  if (oauthFile) {
    return buildAuthStatus({
      loggedIn: true,
      detail: `OAuth credentials cached at ${oauthFile}`,
      source: "oauth-cache",
      authMethod: "oauth-personal",
      verified: false,
      requiresGoogleAuth: false
    });
  }

  // Fall back to probing ACP — initialize and try session/new. If session/new succeeds,
  // we have working auth; if it fails with auth error, we don't.
  let client = null;
  try {
    client = await GeminiAcpClient.connect(cwd, { env, reuseExistingBroker: true });
    try {
      const probe = await client.request("session/new", { cwd, mcpServers: [] });
      return buildAuthStatus({
        loggedIn: true,
        detail: "ACP session creation succeeded",
        source: "acp-probe",
        authMethod: "unknown",
        verified: true,
        requiresGoogleAuth: false,
        sessionId: probe.sessionId ?? null
      });
    } catch (error) {
      return buildAuthStatus({
        loggedIn: false,
        detail: error?.message ?? "ACP session creation failed",
        source: "acp-probe"
      });
    }
  } catch (error) {
    return buildAuthStatus({
      loggedIn: false,
      detail: error instanceof Error ? error.message : String(error),
      source: "acp"
    });
  } finally {
    if (client) {
      await client.close().catch(() => {});
    }
  }
}

export async function interruptAcpTurn(cwd, { sessionId }) {
  if (!sessionId) {
    return {
      attempted: false,
      interrupted: false,
      transport: null,
      detail: "missing sessionId"
    };
  }

  const availability = getGeminiAvailability(cwd);
  if (!availability.available) {
    return {
      attempted: false,
      interrupted: false,
      transport: null,
      detail: availability.detail
    };
  }

  let client = null;
  try {
    client = await GeminiAcpClient.connect(cwd, { reuseExistingBroker: true });
    await client.request("session/cancel", { sessionId });
    return {
      attempted: true,
      interrupted: true,
      transport: client.transport,
      detail: `Cancelled session ${sessionId}.`
    };
  } catch (error) {
    return {
      attempted: true,
      interrupted: false,
      transport: client?.transport ?? null,
      detail: error instanceof Error ? error.message : String(error)
    };
  } finally {
    await client?.close().catch(() => {});
  }
}

export async function runAcpReview(cwd, options = {}) {
  const availability = getGeminiAvailability(cwd);
  if (!availability.available) {
    throw new Error("Gemini CLI is not installed or is missing ACP support. Install with `npm install -g @google/gemini-cli`, then rerun `/gemini:setup`.");
  }

  return withAcpClient(cwd, async (client) => {
    emitProgress(options.onProgress, "Starting Gemini review session.", "starting");
    const session = await newSession(client, cwd, {
      sandbox: "read-only",
      model: options.model ?? null
    });
    const sessionId = session.sessionId;
    emitProgress(options.onProgress, `Session ready (${sessionId}).`, "starting", { threadId: sessionId });

    const reviewPrompt = options.reviewPrompt;
    if (!reviewPrompt || !reviewPrompt.trim()) {
      throw new Error("A review prompt is required for runAcpReview.");
    }

    const turnState = await captureTurn(
      client,
      sessionId,
      () => promptSession(client, sessionId, reviewPrompt),
      { onProgress: options.onProgress }
    );

    return {
      status: turnState.error || turnState.stopReason === "refusal" ? 1 : 0,
      threadId: sessionId,
      sourceThreadId: sessionId,
      turnId: turnState.turnId,
      reviewText: turnState.finalMessage,
      finalMessage: turnState.finalMessage,
      reasoningSummary: turnState.reasoningSummary,
      stopReason: turnState.stopReason,
      error: turnState.error,
      stderr: cleanGeminiStderr(client.stderr),
      fileChanges: turnState.fileChanges,
      touchedFiles: [...turnState.touchedFiles],
      commandExecutions: turnState.commandExecutions
    };
  });
}

export async function runAcpTurn(cwd, options = {}) {
  const availability = getGeminiAvailability(cwd);
  if (!availability.available) {
    throw new Error("Gemini CLI is not installed or is missing ACP support. Install with `npm install -g @google/gemini-cli`, then rerun `/gemini:setup`.");
  }

  return withAcpClient(cwd, async (client) => {
    let sessionId;

    if (options.resumeThreadId) {
      emitProgress(options.onProgress, `Resuming session ${options.resumeThreadId}.`, "starting");
      try {
        const loaded = await loadSession(client, cwd, options.resumeThreadId, {
          model: options.model,
          sandbox: options.sandbox
        });
        sessionId = loaded.sessionId;
      } catch (error) {
        // session/load may not be available on older Gemini; fall back to a fresh session.
        emitProgress(options.onProgress, `session/load unsupported, starting fresh: ${error?.message ?? "unknown"}.`, "starting");
        const fresh = await newSession(client, cwd, {
          model: options.model,
          sandbox: options.sandbox
        });
        sessionId = fresh.sessionId;
      }
    } else {
      emitProgress(options.onProgress, "Starting Gemini task session.", "starting");
      const fresh = await newSession(client, cwd, {
        model: options.model,
        sandbox: options.sandbox
      });
      sessionId = fresh.sessionId;
    }

    emitProgress(options.onProgress, `Session ready (${sessionId}).`, "starting", { threadId: sessionId });

    const prompt = options.prompt?.trim() || options.defaultPrompt || "";
    if (!prompt) {
      throw new Error("A prompt is required for this Gemini run.");
    }

    const turnState = await captureTurn(
      client,
      sessionId,
      () => promptSession(client, sessionId, prompt),
      { onProgress: options.onProgress }
    );

    const status = turnState.error || turnState.stopReason === "refusal" ? 1 : 0;

    return {
      status,
      threadId: sessionId,
      turnId: turnState.turnId,
      finalMessage: turnState.finalMessage,
      reasoningSummary: turnState.reasoningSummary,
      stopReason: turnState.stopReason,
      error: turnState.error,
      stderr: cleanGeminiStderr(client.stderr),
      fileChanges: turnState.fileChanges,
      touchedFiles: [...turnState.touchedFiles],
      commandExecutions: turnState.commandExecutions
    };
  });
}

export async function findLatestTaskThread(cwd) {
  // Use `gemini --list-sessions` (synchronous CLI call) — this exits 0 with one line per session.
  const result = runCommand("gemini", ["--list-sessions"], { cwd });
  if (result.error || result.status !== 0) {
    return null;
  }
  const lines = result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  // Output format varies by version. Try to extract the most recent session id (first line).
  // Each line typically looks like: "[<index>] <id> - <name> - <updated>"
  for (const line of lines) {
    const match = line.match(/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/);
    if (match) {
      return { id: match[0], name: line, updatedAt: null };
    }
  }
  return null;
}

export function buildPersistentTaskThreadName(prompt) {
  return buildTaskThreadName(prompt);
}

export function parseStructuredOutput(rawOutput, fallback = {}) {
  if (!rawOutput) {
    return {
      parsed: null,
      parseError: fallback.failureMessage ?? "Gemini did not return a final structured message.",
      rawOutput: rawOutput ?? "",
      ...fallback
    };
  }

  // Strip code fences if Gemini wrapped output in ```json ... ```
  const cleaned = String(rawOutput).trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();

  try {
    return {
      parsed: JSON.parse(cleaned),
      parseError: null,
      rawOutput,
      ...fallback
    };
  } catch (error) {
    return {
      parsed: null,
      parseError: error.message,
      rawOutput,
      ...fallback
    };
  }
}

export function readOutputSchema(schemaPath) {
  return readJsonFile(schemaPath);
}

export { DEFAULT_CONTINUE_PROMPT, TASK_THREAD_PREFIX };
