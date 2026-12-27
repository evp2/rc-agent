import type { ConnectorToolResult } from "../src/engine/fakeEngine.ts";
import type { Engine } from "../src/engine/types.ts";
import {
  ARCHIVE_FILE_CALL,
  FORGET_CALL,
  LIST_SIBLINGS_CALL,
  REMEMBER_CALL,
  SEND_DISPATCH_CALL,
  SHOW_IMAGE_CALL,
  type EngineGuaranteeHarness,
} from "./engineGuaranteeSuite.ts";

type ToolCallingEngine = (
  name: string,
  toolUseId: string,
  args: Record<string, string>,
) => { engine: Engine; toolResult(): ConnectorToolResult | undefined };

export function connectorToolHooks(toolCallingEngine: ToolCallingEngine) {
  return {
    makeShowImageEngine: () => {
      const { toolUseId, ...args } = SHOW_IMAGE_CALL;
      return toolCallingEngine("show_image", toolUseId, args);
    },
    makeArchiveFileEngine: () => {
      const { toolUseId, ...args } = ARCHIVE_FILE_CALL;
      return toolCallingEngine("archive_file", toolUseId, args);
    },
    makeListSiblingsEngine: () => toolCallingEngine("list_siblings", LIST_SIBLINGS_CALL.toolUseId, {}),
    makeSendDispatchEngine: () => {
      const { toolUseId, ...args } = SEND_DISPATCH_CALL;
      return toolCallingEngine("send_dispatch", toolUseId, args);
    },
  } satisfies Partial<EngineGuaranteeHarness>;
}

export function memoryToolHooks(toolCallingEngine: ToolCallingEngine) {
  return {
    makeRememberEngine: () => {
      const { toolUseId, ...args } = REMEMBER_CALL;
      return toolCallingEngine("remember", toolUseId, args);
    },
    makeForgetEngine: () => {
      const { toolUseId, ...args } = FORGET_CALL;
      return toolCallingEngine("forget", toolUseId, args);
    },
  } satisfies Partial<EngineGuaranteeHarness>;
}
