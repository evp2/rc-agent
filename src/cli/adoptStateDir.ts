import { adoptOldStateDir } from "../stateDir";

// Imported ahead of everything else: other modules fix their paths under the state folder as they load.
const running = adoptOldStateDir();
if (running !== undefined) {
  console.warn(
    `Still using ~/.claude-remote-control: a connector is running (pid ${running}). ` +
      "Stop every connector to move it to ~/.rc-agent.",
  );
}
