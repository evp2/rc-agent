import type { HarnessEvent } from "../harness/types";
import { maskSecrets } from "../harnessSetup";
import { persist, publishSkills, trackBackgroundTasks } from "./commands";
import { attributionKey } from "./contribution";
import type { CurrentTurn, SessionContext } from "./context";
import { mapContentEvent } from "./harnessEvents";
import { HarnessStartedTurn, WakeCauses } from "./harnessTurn";
import { reportTurnEnded, stampContextReading } from "./turn";

/** Said on the phone when the Harness could not resume the Conversation the state file named, and started a fresh one. */
export const LOST_CONVERSATION_TEXT =
  "couldn't resume the previous conversation -- this is a fresh one, with no memory of it";

/**
 * Who the Turn running right now belongs to: a Command's chain, the Harness
 * itself, or nobody -- a Command's or a Steer's Turn whose chain already gave
 * up on it, such as one a Stop paired off after the fact.
 */
interface PumpState {
  owner: CurrentTurn | HarnessStartedTurn | "unowned" | undefined;
  wakeCauses: WakeCauses;
}

/**
 * Handles one Harness event: turns it into relay Events, persists what a
 * restart needs, and hands Turn boundaries to the Command chain they belong
 * to. Exported so a test can drive the pump one event at a time.
 */
export async function handleHarnessEvent(
  ctx: SessionContext,
  event: HarnessEvent,
  state: PumpState,
): Promise<void> {
  switch (event.type) {
    case "conversation":
      ctx.conversationId = event.id;
      persist(ctx, { conversationId: event.id });
      // A blank-memory agent must never be a surprise: said out loud, since
      // nothing else on the phone would show it.
      if (event.lostPrevious) ctx.eventBuffer.push({ type: "status", text: LOST_CONVERSATION_TEXT });
      return;

    case "announce": {
      const banner = ctx.bannerFor(event);
      if (banner) ctx.eventBuffer.push(banner);
      return;
    }

    case "mcp_servers_unavailable": {
      const secrets = ctx.setup?.secrets ?? [];
      const list = event.servers.map(({ name, reason }) => `${name} (${maskSecrets(secrets, reason)})`).join(", ");
      const text = `started without these MCP servers: ${list}`;
      console.error(text);
      ctx.eventBuffer.push({ type: "status", text });
      return;
    }

    case "menu":
      // Not awaited: a slow relay must not hold up the Turn events behind it.
      void publishSkills(ctx, event.skills, event.localCommands);
      return;

    case "turn_started": {
      const wakeCause = state.wakeCauses.take();
      const chain = ctx.currentTurn;
      if (chain?.owns(event.cause)) {
        state.owner = chain;
        await chain.onTurnStarted(event.cause);
      } else {
        chain?.onOtherTurnStarted();
        state.owner = event.cause === "harness" ? await HarnessStartedTurn.begin(ctx, wakeCause) : "unowned";
      }
      return;
    }

    case "turn_ended": {
      const owner = state.owner;
      state.owner = undefined;
      if (owner instanceof HarnessStartedTurn) {
        await owner.end(event);
      } else if (owner && owner !== "unowned") {
        await owner.onTurnEnded(event);
      } else {
        reportTurnEnded(ctx, event, { repo: await attributionKey(ctx.config.projectDir) });
      }
      return;
    }

    default: {
      if (event.type === "task_started") state.wakeCauses.noteStarted(event);
      if (event.type === "task_settled") state.wakeCauses.noteSettled(event);
      const mapped = mapContentEvent(event);
      if (event.type === "compacted" && mapped[0]) stampContextReading(ctx, mapped[0], event.contextPercentage);
      trackBackgroundTasks(ctx, mapped);
      ctx.eventBuffer.push(...mapped);
    }
  }
}

/**
 * The session's one event pump: reads the Harness session's event stream for
 * the connector's whole life, handling each event in order. Resolves once the
 * stream ends (after the Harness session is closed), releasing any Command
 * chain still waiting on a Turn boundary that can no longer come.
 */
export async function pumpHarnessEvents(ctx: SessionContext): Promise<void> {
  const state: PumpState = { owner: undefined, wakeCauses: new WakeCauses() };
  for await (const event of ctx.harnessSession.events) {
    try {
      await handleHarnessEvent(ctx, event, state);
    } catch (e) {
      // One bad event must not stop every later one from being handled.
      console.error(`Failed to handle a Harness ${event.type} event:`, (e as Error).message);
    }
  }
  ctx.currentTurn?.release();
}
