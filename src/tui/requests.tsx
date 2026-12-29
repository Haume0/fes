import type { ElicitationPropertySchema, ElicitationContentValue, EnumOption } from "@agentclientprotocol/sdk/unstable";
import type { ScrollBoxRenderable } from "@opentui/core";
import { useKeyboard, useTerminalDimensions } from "@opentui/react";
import { useRef, useState } from "react";
import type { AgentRequest } from "../chat.ts";
import type { Limits, Profile } from "../db.ts";
import { describeLimits, formatReset } from "./limits.ts";
import { List } from "./list.tsx";
import { nameOf } from "../settings.ts";
import { fileLinks } from "./file-links.ts";
import { useTheme } from "./theme.tsx";
import { Diff } from "./transcript.tsx";

export function Permission({ request, task, content, answer }: Extract<AgentRequest, { kind: "permission" }>) {
  const { toolCall, options } = request;
  const { height } = useTerminalDimensions();
  const { color, syntaxStyle } = useTheme();
  const body = useRef<ScrollBoxRenderable>(null);
  const [bodyHeight, setBodyHeight] = useState(1);
  const [openedAt] = useState(Date.now);
  useKeyboard((key) => {
    if (key.name === "pageup" || key.name === "pagedown") body.current?.scrollBy(key.name === "pageup" ? -0.5 : 0.5, "viewport");
  });

  return (
    <box flexDirection="column" border borderColor={color.accent} paddingX={1} gap={1} flexShrink={0}>
      <text fg={color.text}>
        <strong>{task ? `Allow this for ${nameOf(task.author)}?` : "Allow this?"}</strong>
      </text>
      {/* A long command or plan scrolls, so that nothing is approved unseen and the options stay on screen. */}
      <scrollbox ref={body} flexGrow={0} flexShrink={0} height={Math.min(bodyHeight, Math.max(3, height - options.length - 16))}>
        <box
          flexDirection="column"
          gap={1}
          flexShrink={0}
          onSizeChange={function () {
            setBodyHeight(this.height);
          }}
        >
        <text fg={color.muted}>{toolCall.title ?? "The agent asks for permission"}</text>
        {content().map((item, index) => {
          if (item.type === "diff") return <Diff key={index} change={{ ...item, oldText: item.oldText ?? "" }} />;
          if (item.type === "content" && item.content.type === "text") {
            return <markdown inlineHook={fileLinks} key={index} content={item.content.text} syntaxStyle={syntaxStyle} fg={color.muted} />;
          }
        })}
        </box>
      </scrollbox>
      <List
        isNumbered
        items={options.map((option) => ({ name: option.name }))}
        onPick={(index) => {
          // The request can appear while a follow-up is being typed, and the enter meant for that must not approve it.
          if (Date.now() - openedAt > 500) answer({ outcome: { outcome: "selected", optionId: options[index]!.optionId } });
        }}
      />
      <text fg={color.faint}>enter to choose · pgup/pgdn to scroll · esc to stop{task && ` ${nameOf(task.author)}`}</text>
    </box>
  );
}

// Fes never changes the account on its own. It only puts the choice in front of the user, who would
// otherwise have to switch and send the message again.
export function LimitReached({
  profile,
  resetsAt,
  answer,
  profiles,
  limits,
}: Extract<AgentRequest, { kind: "limit" }> & { profiles: Profile[]; limits: Record<string, Limits> }) {
  const { color } = useTheme();
  const [openedAt] = useState(Date.now);
  const others = profiles.filter(({ name }) => name !== profile.name);
  useKeyboard((key) => {
    if (key.name === "escape") answer(undefined);
  });

  return (
    <box flexDirection="column" border borderColor={color.accent} paddingX={1} gap={1} flexShrink={0}>
      <text fg={color.text}>
        <strong>{nameOf(profile.name)} reached its limit</strong>
        {resetsAt && <span fg={color.faint}> resets {formatReset(resetsAt)}</span>}
      </text>
      <List
        isNumbered
        items={[
          ...others.map(({ name }) => ({ name: `Continue with ${nameOf(name)}`, description: describeLimits(limits[name], false), markColor: color.agent(name, false) })),
          { name: `Stay on ${nameOf(profile.name)}`, markColor: color.agent(profile.name) },
        ]}
        // As with a permission, an enter meant for the input must not decide this.
        onPick={(index) => Date.now() - openedAt > 500 && answer(others[index])}
      />
      <text fg={color.faint}>enter to choose · esc to stay</text>
    </box>
  );
}

function choicesOf(field: ElicitationPropertySchema): EnumOption[] {
  if (field.type === "boolean") return [{ const: "true", title: "Yes" }, { const: "false", title: "No" }];
  const source = (field.type === "array" ? field.items : field) as { oneOf?: EnumOption[]; anyOf?: EnumOption[]; enum?: string[] };
  return source.oneOf ?? source.anyOf ?? source.enum?.map((value) => ({ const: value, title: value })) ?? [];
}

// An agent's question arrives as a form. Its fields are asked one after the other.
export function Question({ request, task, answer }: Extract<AgentRequest, { kind: "question" }>) {
  const { color } = useTheme();
  const fields = "requestedSchema" in request ? Object.entries((request.requestedSchema as { properties?: Record<string, ElicitationPropertySchema> }).properties ?? {}) : [];
  // A choice comes with a separate text field for an answer of one's own: question_0 and question_0_custom.
  const questions = fields.filter(([key]) => !fields.some(([other, field]) => key.startsWith(`${other}_`) && choicesOf(field).length > 0));

  const [content, setContent] = useState<Record<string, ElicitationContentValue>>({});
  const [step, setStep] = useState(0);
  const [checked, setChecked] = useState<string[]>([]);
  const [isTyping, setIsTyping] = useState(false);
  useKeyboard((key) => {
    if (key.name !== "escape") return;
    if (isTyping) setIsTyping(false);
    else answer({ action: "decline" });
  });

  const question = questions[step];
  // A form without fields only asks for a yes, as MCP servers do before they run something.
  if (!question) {
    return (
      <box flexDirection="column" border borderColor={color.accent} paddingX={1} gap={1} flexShrink={0}>
        <text fg={color.text}>
          {task && `${nameOf(task.author)}: `}
          <strong>{request.message}</strong>
        </text>
        <List isNumbered items={[{ name: "Yes" }, { name: "No" }]} onPick={(index) => answer({ action: index === 0 ? "accept" : "decline" })} />
      </box>
    );
  }
  const [key, field] = question;
  const choices = choicesOf(field);
  const ownAnswerKey = choices.length > 0 ? fields.find(([other]) => other.startsWith(`${key}_`))?.[0] : key;
  const { title, description } = field as { title?: string; description?: string };

  const next = (answers: Record<string, ElicitationContentValue>) => {
    const all = { ...content, ...answers };
    if (step + 1 === questions.length) return answer({ action: "accept", content: all });
    setContent(all);
    setChecked([]);
    setIsTyping(false);
    setStep(step + 1);
  };

  const answerInput = (
    <input
      key={key}
      focused
      flexGrow={1}
      textColor={color.text}
      cursorColor={color.text}
      placeholder="Your answer"
      placeholderColor={color.faint}
      onSubmit={(value) => {
        const text = String(value).trim();
        const isNumber = field.type === "number" || field.type === "integer";
        next({ ...(checked.length > 0 && { [key]: checked }), ...(text && { [ownAnswerKey!]: isNumber ? Number(text) : text }) });
      }}
    />
  );

  return (
    <box flexDirection="column" border borderColor={color.accent} paddingX={1} gap={1} flexShrink={0}>
      <text fg={color.text}>
        {task && `${nameOf(task.author)}: `}
        <strong>{description ?? request.message}</strong>
        {questions.length > 1 && (
          <span fg={color.faint}>
            {" "}
            {title} · {step + 1} of {questions.length}
          </span>
        )}
      </text>
      {choices.length === 0 ? (
        <box flexDirection="row" height={1}>
          <text width={2} fg={color.accent}>
            →
          </text>
          {answerInput}
        </box>
      ) : (
        <List
          key={key}
          isNumbered
          items={[
            ...choices.map((choice) => ({
              name: choice.title,
              description: choice.description ?? undefined,
              isChecked: field.type === "array" ? checked.includes(choice.const) : undefined,
            })),
            ...(ownAnswerKey ? [{ name: "Type your own answer", input: isTyping ? answerInput : undefined }] : []),
          ]}
          onToggle={
            field.type === "array"
              ? (index) => {
                  const value = choices[index]?.const;
                  if (!value) return setIsTyping(true);
                  setChecked(checked.includes(value) ? checked.filter((other) => other !== value) : [...checked, value]);
                }
              : undefined
          }
          onPick={(index) => {
            const choice = choices[index];
            if (!choice) return setIsTyping(true);
            if (field.type === "array") return next({ [key]: checked.length > 0 ? checked : [choice.const] });
            next({ [key]: field.type === "boolean" ? choice.const === "true" : choice.const });
          }}
        />
      )}
      <text fg={color.faint}>
        {!isTyping && field.type === "array" ? "space to select · " : ""}enter to answer · esc to {isTyping ? "go back" : "skip"}
      </text>
    </box>
  );
}
