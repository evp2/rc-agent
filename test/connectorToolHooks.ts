import type { ConnectorToolResult } from "../src/harness/fakeHarness.ts";
import type { Harness } from "../src/harness/types.ts";
import {
  ARCHIVE_FILE_CALL,
  FORGET_CALL,
  LIST_SIBLINGS_CALL,
  REMEMBER_CALL,
  SEND_DISPATCH_CALL,
  SHOW_IMAGE_CALL,
  type HarnessGuaranteeRig,
} from "./harnessGuaranteeSuite.ts";

type ToolCallingHarness = (
  name: string,
  toolUseId: string,
  args: Record<string, string>,
) => { harness: Harness; toolResult(): ConnectorToolResult | undefined };

export function connectorToolHooks(toolCallingHarness: ToolCallingHarness) {
  return {
    makeShowImageHarness: () => {
      const { toolUseId, ...args } = SHOW_IMAGE_CALL;
      return toolCallingHarness("show_image", toolUseId, args);
    },
    makeArchiveFileHarness: () => {
      const { toolUseId, ...args } = ARCHIVE_FILE_CALL;
      return toolCallingHarness("archive_file", toolUseId, args);
    },
    makeListSiblingsHarness: () => toolCallingHarness("list_siblings", LIST_SIBLINGS_CALL.toolUseId, {}),
    makeSendDispatchHarness: () => {
      const { toolUseId, ...args } = SEND_DISPATCH_CALL;
      return toolCallingHarness("send_dispatch", toolUseId, args);
    },
  } satisfies Partial<HarnessGuaranteeRig>;
}

export function memoryToolHooks(toolCallingHarness: ToolCallingHarness) {
  return {
    makeRememberHarness: () => {
      const { toolUseId, ...args } = REMEMBER_CALL;
      return toolCallingHarness("remember", toolUseId, args);
    },
    makeForgetHarness: () => {
      const { toolUseId, ...args } = FORGET_CALL;
      return toolCallingHarness("forget", toolUseId, args);
    },
  } satisfies Partial<HarnessGuaranteeRig>;
}
