import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";

import { ARCHIVE_FILE_DESCRIPTION, ARCHIVE_FILE_PATH_DESCRIPTION, archivedText, forwardArchiveFile } from "../archiveFileTool";
import {
  DISPATCH_HELD,
  forwardListSiblings,
  forwardSendDispatch,
  LIST_SIBLINGS_DESCRIPTION,
  SEND_DISPATCH_DESCRIPTION,
  SEND_DISPATCH_TEXT_DESCRIPTION,
  SEND_DISPATCH_TO_DESCRIPTION,
  siblingsText,
} from "../dispatchTools";
import {
  forwardRemember,
  REMEMBER_CONTENT_DESCRIPTION,
  REMEMBER_DESCRIPTION,
  REMEMBER_DESCRIPTION_DESCRIPTION,
  REMEMBER_NAME_DESCRIPTION,
  REMEMBER_SCOPE_DESCRIPTION,
  REMEMBER_SCOPES,
  rememberedText,
  forgottenText,
  forwardForget,
  FORGET_DESCRIPTION,
  FORGET_NAME_DESCRIPTION,
} from "../memoryTools";
import {
  forwardShowImage,
  IMAGE_SHOWN,
  SHOW_IMAGE_CAPTION_DESCRIPTION,
  SHOW_IMAGE_DESCRIPTION,
  SHOW_IMAGE_PATH_DESCRIPTION,
} from "../showImageTool";
import type { HarnessAnswer, HarnessQuestion, OpenOptions } from "../types";
import type { SubagentProfile, SubagentProfiles } from "../../provider";
import type { TaskRegistry } from "./backgroundTasks";

export const QUESTION_TOOL = "ask_user_question";

const QUESTION_DESCRIPTION =
  "Ask the human one or more multiple-choice questions and wait for their answers. They answer on their phone. " +
  "Use it when you need a decision or a preference from them before you can go on. Each question offers a few " +
  "options; the human may also answer in their own words.";

const QuestionParameters = Type.Object({
  questions: Type.Array(
    Type.Object({
      question: Type.String({ description: "The full question to ask." }),
      header: Type.Optional(Type.String({ description: "A very short label for the question." })),
      options: Type.Array(
        Type.Object({
          label: Type.String({ description: "The option as the human will pick it." }),
          description: Type.Optional(Type.String({ description: "What picking this option means." })),
        }),
        { minItems: 1 },
      ),
      multiSelect: Type.Boolean({ description: "Whether the human may pick more than one option." }),
    }),
    { minItems: 1 },
  ),
});

function text(value: string, isError = false) {
  return { content: [{ type: "text" as const, text: value }], details: undefined, ...(isError ? { isError } : {}) };
}

function answerText(questions: HarnessQuestion["questions"], answer: HarnessAnswer): string {
  const lines = questions.map(({ question }) => `"${question}" = "${answer.answers[question] ?? ""}"`);
  const response = answer.response?.trim();
  if (response) lines.push(`They also said: ${response}`);
  return `The human answered:\n${lines.join("\n")}`;
}

function questionTool(onQuestion: OpenOptions["onQuestion"]): ToolDefinition {
  return defineTool({
    name: QUESTION_TOOL,
    label: "Ask the human",
    description: QUESTION_DESCRIPTION,
    parameters: QuestionParameters,
    // Pi otherwise runs a batch at once, and the human is asked one Question at a time.
    executionMode: "sequential",
    execute: async (toolCallId, { questions }, signal) => {
      const answer = await onQuestion({ toolUseId: toolCallId, questions }, signal ?? new AbortController().signal);
      return text(answerText(questions, answer));
    },
  });
}

function showImageTool(onShowImage: NonNullable<OpenOptions["onShowImage"]>): ToolDefinition {
  return defineTool({
    name: "show_image",
    label: "Show image",
    description: SHOW_IMAGE_DESCRIPTION,
    parameters: Type.Object({
      path: Type.String({ description: SHOW_IMAGE_PATH_DESCRIPTION }),
      caption: Type.Optional(Type.String({ description: SHOW_IMAGE_CAPTION_DESCRIPTION })),
    }),
    execute: async (toolCallId, { path, caption }, signal) => {
      const outcome = await forwardShowImage(
        onShowImage,
        { toolUseId: toolCallId, path, ...(caption ? { caption } : {}) },
        signal ?? new AbortController().signal,
      );
      return outcome.shown ? text(IMAGE_SHOWN) : text(outcome.reason, true);
    },
  });
}

function archiveFileTool(onArchiveFile: NonNullable<OpenOptions["onArchiveFile"]>): ToolDefinition {
  return defineTool({
    name: "archive_file",
    label: "Archive file",
    description: ARCHIVE_FILE_DESCRIPTION,
    parameters: Type.Object({ path: Type.String({ description: ARCHIVE_FILE_PATH_DESCRIPTION }) }),
    execute: async (toolCallId, { path }, signal) => {
      const outcome = await forwardArchiveFile(
        onArchiveFile,
        { toolUseId: toolCallId, path },
        signal ?? new AbortController().signal,
      );
      return outcome.archived
        ? text(archivedText(outcome.filename, outcome.byteLength))
        : text(outcome.reason, true);
    },
  });
}

function listSiblingsTool(onListSiblings: NonNullable<OpenOptions["onListSiblings"]>): ToolDefinition {
  return defineTool({
    name: "list_siblings",
    label: "List siblings",
    description: LIST_SIBLINGS_DESCRIPTION,
    parameters: Type.Object({}),
    execute: async (_toolCallId, _params, signal) => {
      const outcome = await forwardListSiblings(onListSiblings, signal ?? new AbortController().signal);
      return "siblings" in outcome ? text(siblingsText(outcome.siblings)) : text(outcome.reason, true);
    },
  });
}

function sendDispatchTool(onSendDispatch: NonNullable<OpenOptions["onSendDispatch"]>): ToolDefinition {
  return defineTool({
    name: "send_dispatch",
    label: "Send Dispatch",
    description: SEND_DISPATCH_DESCRIPTION,
    parameters: Type.Object({
      to: Type.String({ description: SEND_DISPATCH_TO_DESCRIPTION }),
      text: Type.String({ description: SEND_DISPATCH_TEXT_DESCRIPTION }),
    }),
    execute: async (_toolCallId, { to, text: dispatchText }, signal) => {
      const outcome = await forwardSendDispatch(
        onSendDispatch,
        { to, text: dispatchText },
        signal ?? new AbortController().signal,
      );
      return outcome.sent ? text(DISPATCH_HELD) : text(outcome.reason, true);
    },
  });
}

function rememberTool(onRemember: NonNullable<OpenOptions["onRemember"]>): ToolDefinition {
  return defineTool({
    name: "remember",
    label: "Remember",
    description: REMEMBER_DESCRIPTION,
    parameters: Type.Object({
      scope: Type.Union(
        REMEMBER_SCOPES.map((s) => Type.Literal(s)),
        { description: REMEMBER_SCOPE_DESCRIPTION },
      ),
      name: Type.String({ description: REMEMBER_NAME_DESCRIPTION }),
      description: Type.String({ description: REMEMBER_DESCRIPTION_DESCRIPTION }),
      content: Type.String({ description: REMEMBER_CONTENT_DESCRIPTION }),
    }),
    execute: async (toolCallId, { scope, name, description, content }, signal) => {
      const outcome = await forwardRemember(
        onRemember,
        { toolUseId: toolCallId, scope, name, description, content },
        signal ?? new AbortController().signal,
      );
      return outcome.saved ? text(rememberedText(scope, outcome.index, outcome.replaced)) : text(outcome.reason, true);
    },
  });
}

function forgetTool(onForget: NonNullable<OpenOptions["onForget"]>): ToolDefinition {
  return defineTool({
    name: "forget",
    label: "Forget",
    description: FORGET_DESCRIPTION,
    parameters: Type.Object({
      scope: Type.Union(
        REMEMBER_SCOPES.map((s) => Type.Literal(s)),
        { description: REMEMBER_SCOPE_DESCRIPTION },
      ),
      name: Type.String({ description: FORGET_NAME_DESCRIPTION }),
    }),
    execute: async (toolCallId, { scope, name }, signal) => {
      const outcome = await forwardForget(onForget, { toolUseId: toolCallId, scope, name }, signal ?? new AbortController().signal);
      return outcome.forgotten ? text(forgottenText(scope, outcome.index)) : text(outcome.reason, true);
    },
  });
}

const BASH_BACKGROUND_DESCRIPTION =
  "Run a shell command in the background and return at once with a task id. Use it for a dev server, a long " +
  "build or any command you do not need to wait for. The command keeps running after this turn ends; when it " +
  "exits you are woken with its exit status and the last of its output. At most four background tasks run at a time.";

function bashBackgroundTool(tasks: TaskRegistry): ToolDefinition {
  return defineTool({
    name: "bash_background",
    label: "Background shell",
    description: BASH_BACKGROUND_DESCRIPTION,
    parameters: Type.Object({
      command: Type.String({ description: "The shell command to run." }),
      description: Type.Optional(Type.String({ description: "A few words saying what the command is for." })),
    }),
    execute: async (toolCallId, { command, description }) => {
      const started = tasks.startShell(toolCallId, command, description);
      if (!started.ok) return text(started.reason, true);
      return text(`Started background task ${started.taskId}. You will be woken with the result when it finishes.`);
    },
  });
}

const SUBAGENT_DESCRIPTION =
  "Hand a self-contained job to a subagent: a separate agent with its own context that works in the same project " +
  "and has the file and shell tools, but cannot ask the human questions. Give it everything it needs in the prompt, " +
  "since it sees nothing of this conversation. By default the call waits and returns the subagent's final answer. " +
  "With background true it returns a task id at once, runs while you carry on, and wakes you with its answer when " +
  "it finishes. At most four background tasks run at a time.";

function profileDescription(profiles: Record<string, SubagentProfile>): string {
  const lines = Object.entries(profiles).map(([name, profile]) => `- ${name}${profile.description ? `: ${profile.description}` : ""}`);
  return `Subagent profiles you can name with \`profile\`; leave it out for the default:\n${lines.join("\n")}`;
}

function subagentTool(tasks: TaskRegistry, profiles: Record<string, SubagentProfile> | undefined): ToolDefinition {
  const named = profiles && Object.keys(profiles).length > 0 ? profiles : undefined;
  return defineTool({
    name: "subagent",
    label: "Subagent",
    description: named ? `${SUBAGENT_DESCRIPTION}\n\n${profileDescription(named)}` : SUBAGENT_DESCRIPTION,
    parameters: Type.Object({
      prompt: Type.String({ description: "The full instructions for the subagent." }),
      description: Type.String({ description: "A few words saying what the subagent is for." }),
      background: Type.Optional(
        Type.Boolean({ description: "Return a task id at once instead of waiting for the answer. Defaults to false." }),
      ),
      ...(named ? { profile: Type.Optional(Type.String({ description: "The name of the subagent profile to run it with." })) } : {}),
    }),
    execute: async (toolCallId, { prompt, description, background, profile }) => {
      const started = tasks.startSubagent(toolCallId, prompt, description, !background, profile as string | undefined);
      if (!started.ok) return text(started.reason, true);
      if (background) return text(`Started background task ${started.taskId}. You will be woken with the result when it finishes.`);
      const done = await started.finished;
      return done.status === "completed"
        ? text(done.summary)
        : text(`Subagent ${done.taskId} ${done.status}: ${done.summary}`, true);
    },
  });
}

export function connectorTools(options: OpenOptions, tasks: TaskRegistry, profiles?: SubagentProfiles): ToolDefinition[] {
  return [
    questionTool(options.onQuestion),
    bashBackgroundTool(tasks),
    subagentTool(tasks, profiles?.profiles),
    ...(options.onShowImage ? [showImageTool(options.onShowImage)] : []),
    ...(options.onArchiveFile ? [archiveFileTool(options.onArchiveFile)] : []),
    ...(options.onListSiblings ? [listSiblingsTool(options.onListSiblings)] : []),
    ...(options.onSendDispatch ? [sendDispatchTool(options.onSendDispatch)] : []),
    ...(options.onRemember ? [rememberTool(options.onRemember)] : []),
    ...(options.onForget ? [forgetTool(options.onForget)] : []),
  ];
}
