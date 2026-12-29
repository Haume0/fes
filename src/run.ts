import { methods, RequestError } from "@agentclientprotocol/sdk/unstable";
import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { AGENTS, askBeforeEdits, connectAgent, errorText, FES_HOME, findProgram, installAdapter, loginCommand, matchModel, modelsIn, READ_ONLY_MODES, sharedMcpServers } from "./agents.ts";
import type { Profile } from "./db.ts";
import { nameOf, profileNamed, readSettings } from "./settings.ts";
import { mentionedSkills, readSkill, skillsOfOthers, withSkills } from "./skills.ts";
import { serveTools, usesTool } from "./tools.ts";

const USAGE = 'Usage: fes run <profile> "<prompt>" [--model <name>] [--cwd <dir>] [--json] [--read-only] [--allow-skills] [--timeout <seconds>] [--help]';

export async function run(args: string[]) {
  const started = Date.now();
  let json = false;
  let named: string | undefined;
  let profile: Profile | undefined;
  let model: string | undefined;
  let result = "";
  let code = 0;
  let error: string | undefined;
  let stoppedWith: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let connection: Awaited<ReturnType<typeof connectAgent>> | undefined;
  let tools: ReturnType<typeof serveTools> | undefined;
  let sessionId: string | undefined;
  const controller = new AbortController();
  const { signal } = controller;
  const stop = (exitCode: number, message: string) => {
    if (signal.aborted) return;
    stoppedWith = exitCode;
    controller.abort(new Error(message));
  };
  const interrupt = () => stop(130, "Interrupted.");
  process.on("SIGINT", interrupt);

  try {
    code = 2;
    let prompt: string | undefined;
    let requestedModel: string | undefined;
    let cwd = process.cwd();
    let timeout: number | undefined;
    let readOnly = false;
    let allowSkills = false;
    let help = false;
    // Find JSON mode even when validation fails before reaching the flag.
    json = args.slice(0, args.includes("--") ? args.indexOf("--") : args.length).includes("--json");
    let positional = false;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (!positional && arg === "--") positional = true;
      else if (!positional && arg === "--json") continue;
      else if (!positional && arg === "--read-only") readOnly = true;
      else if (!positional && arg === "--allow-skills") allowSkills = true;
      else if (!positional && arg === "--help") help = true;
      else if (!positional && ["--model", "--cwd", "--timeout"].includes(arg)) {
        const value = args[++i];
        if (!value || value.startsWith("--")) throw new Error(`${arg} needs a value.`);
        if (arg === "--model") requestedModel = value;
        if (arg === "--cwd") cwd = resolve(value);
        if (arg === "--timeout") {
          timeout = Number(value) * 1000;
          if (!Number.isFinite(timeout) || timeout < 1 || timeout > 2_147_483_647) throw new Error("--timeout must be a positive number of seconds within the timer range.");
        }
      } else if (!positional && arg.startsWith("-")) throw new Error(`Unknown option: ${arg}`);
      else if (named === undefined) named = arg;
      else if (prompt === undefined) prompt = arg;
      else throw new Error("Pass the prompt as a single argument.");
    }
    if (help) {
      code = 0;
      result = USAGE;
    } else {
      if (!named) throw new Error(USAGE);
      if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Not a directory: ${cwd}`);
      const name = profileNamed(named);
      const { removed } = readSettings();
      if (!removed.includes(name)) {
        if (Object.hasOwn(AGENTS, name)) profile = { agent: name as Profile["agent"], name };
        else {
          // Opening db.ts would migrate or create the database even for a one-off call.
          const path = join(FES_HOME, "fes.db");
          if (existsSync(path)) {
            using db = new Database(path, { readonly: true });
            profile = db.query<Profile, [string]>("SELECT * FROM profiles WHERE name = ?").get(name) ?? undefined;
          }
        }
      }
      if (!profile || !findProgram(profile.agent)) throw new Error(`Unknown or unavailable profile: ${named}`);
      const mode = readOnly ? READ_ONLY_MODES[profile.agent] : undefined;
      if (readOnly && !mode) throw new Error(`${nameOf(name)} has no read-only mode.`);

      if (timeout !== undefined) timer = setTimeout(() => stop(124, "The request timed out."), timeout);
      if (!process.stdin.isTTY) {
        const piped = await new Promise<string>((resolve, reject) => {
          const chunks: Buffer[] = [];
          // Some callers leave the pipe open without ever writing to it.
          const idle = prompt !== undefined ? setTimeout(() => end(), 3000) : undefined;
          const cleanup = () => {
            clearTimeout(idle);
            process.stdin.off("data", data).off("end", end).off("error", fail).pause();
            signal.removeEventListener("abort", abort);
          };
          const data = (chunk: Buffer) => {
            clearTimeout(idle);
            chunks.push(chunk);
          };
          const end = () => {
            cleanup();
            resolve(Buffer.concat(chunks).toString("utf8"));
          };
          const fail = (error: unknown) => {
            cleanup();
            reject(error);
          };
          const abort = () => fail(signal.reason);
          signal.addEventListener("abort", abort, { once: true });
          process.stdin.on("end", end).on("error", fail).on("data", data);
        });
        if (piped) prompt = prompt ? `${prompt}\n${piped}` : piped;
      }
      if (!prompt?.trim()) throw new Error("Pass a prompt argument or pipe a prompt into stdin.");
      code = 1;
      const { agent: kind } = profile;
      const requestOptions = { cancellationSignal: signal };
      const mentioned = mentionedSkills(cwd, prompt);
      const skills = skillsOfOthers(cwd, kind);
      const denied = new Set<string>();
      tools = serveTools({
        skills: () => skills,
        async useSkill(name) {
          const skill = skills.find((skill) => skill.mention === name || skill.name === name.split(":").at(-1));
          if (skill && (allowSkills || mentioned.some(({ mention }) => mention === skill.mention) || readSettings().allowedSkills[cwd]?.includes(skill.name))) return readSkill(skill);
          const label = skill?.mention ?? name;
          if (!denied.has(label)) {
            denied.add(label);
            console.error(`Skill ${JSON.stringify(label)} is not allowed here. Name it in the prompt or use --allow-skills.`);
          }
          return "This skill is not allowed here. Continue without it and do not try to get it another way.";
        },
      });
      if (kind === "claude" || kind === "codex") await installAdapter(kind, console.error, signal);
      connection = await connectAgent(profile, {
        onUpdate(update) {
          if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") result += update.content.text;
          // Text before a tool call is progress. The final answer follows the last tool call.
          if (update.sessionUpdate === "tool_call") result = "";
          if (update.sessionUpdate === "config_option_update") {
            const option = update.configOptions.find(({ category }) => category === "model");
            if (option?.type === "select") model = option.currentValue;
          }
        },
        onLimits() {},
        async onPermission(request) {
          const allow = request.options.find(({ kind }) => kind === "allow_once");
          if (allow && usesTool(request, "skill")) return { outcome: { outcome: "selected", optionId: allow.optionId } };
          const { toolCall } = request;
          const paths = toolCall.locations?.map(({ path }) => path).join(", ");
          stop(4, `Permission needed: ${toolCall.title}${paths ? ` (${paths})` : ""}`);
          return { outcome: { outcome: "cancelled" } };
        },
        async onQuestion(request) {
          const schema = "requestedSchema" in request ? request.requestedSchema as { properties?: Record<string, { title?: string; description?: string }> } : undefined;
          const fields = Object.values(schema?.properties ?? {}).map(({ title, description }) => description ?? title);
          const details = request.mode === "url" ? [request.url] : fields;
          stop(4, `An answer is needed: ${[request.message, ...details].filter(Boolean).join("\n")}`);
          return { action: "cancel" };
        },
      }, readOnly, signal);

      const { agent } = connection;
      const session = await agent.request(methods.agent.session.new, {
        cwd,
        mcpServers: [...(await sharedMcpServers(profile, cwd)), tools.mcpServer],
        // Claude's plan approval would otherwise turn a read-only answer into a permission request.
        _meta: { claudeCode: { options: { promptSuggestions: false, ...(readOnly && { disallowedTools: ["ExitPlanMode"] }) } } },
      }, requestOptions);
      sessionId = session.sessionId;
      const config = session.configOptions ?? [];
      const modelOption = config.find(({ category }) => category === "model");
      if (modelOption?.type === "select") model = modelOption.currentValue;
      if (requestedModel) {
        const models = modelsIn(config);
        const match = matchModel(models, requestedModel);
        if (!match) {
          code = 2;
          throw new Error(`${nameOf(name)} has no model "${requestedModel}". Its models: ${models.map(({ name }) => name).join(", ") || "it does not offer a choice"}`);
        }
        const { configOptions } = await agent.request(methods.agent.session.setConfigOption, { sessionId, configId: modelOption!.id, value: match.value }, requestOptions);
        const option = configOptions.find(({ category }) => category === "model");
        if (option?.type === "select") model = option.currentValue;
      }
      if (mode) {
        const modeOption = config.find(({ category }) => category === "mode");
        const changed = modeOption ? (await agent.request(methods.agent.session.setConfigOption, { sessionId, configId: modeOption.id, value: mode }, requestOptions)).configOptions : [];
        if (changed.find(({ category }) => category === "mode")?.currentValue !== mode) {
          code = 2;
          throw new Error(`${nameOf(name)} has no read-only mode.`);
        }
      } else {
        await askBeforeEdits(agent, sessionId, profile, config, signal);
      }

      const { stopReason } = await agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text: withSkills(prompt, mentioned) }] }, requestOptions);
      signal.throwIfAborted();
      if (stopReason === "cancelled" || stopReason === "refusal" || stopReason === "max_tokens" || stopReason === "max_turn_requests") {
        throw new Error(`The agent stopped: ${stopReason}.`);
      }
      code = 0;
    }
  } catch (cause) {
    error = errorText(signal.aborted ? signal.reason : cause);
    if (!signal.aborted && ((cause as { code?: number } | undefined)?.code === RequestError.authRequired().code || /authentication required|not logged in|please run \/login|invalid api key|\b401\b/i.test(error))) {
      code = 3;
      const login = profile && loginCommand(profile.agent);
      error = `Sign in to ${profile?.name ?? named} first${login ? ` with ${login}` : ""}. ${error}`;
    }
  } finally {
    clearTimeout(timer);
    if (signal.aborted && sessionId) void connection?.agent.notify(methods.agent.session.cancel, { sessionId }).catch(() => {});
    try {
      await tools?.stop();
    } finally {
      try {
        await connection?.close();
      } finally {
        process.off("SIGINT", interrupt);
      }
    }
  }

  if (stoppedWith !== undefined) {
    code = stoppedWith;
    error = errorText(signal.reason);
  }
  if (code) {
    result = "";
    console.error(error);
  }
  if (json) {
    console.log(JSON.stringify({ agent: profile?.agent ?? null, profile: profile?.name ?? named ?? null, model, status: code ? "error" : "success", result, error, duration_ms: Date.now() - started }));
  } else if (result) {
    await Bun.write(Bun.stdout, result.endsWith("\n") ? result : `${result}\n`);
  }
  return code;
}
