/** What a connector tells the `rc-agent start` that launched it, before it has a Session to publish. */
export type StartReport =
  | { type: "building" }
  | { type: "progress"; text: string }
  | { type: "built" }
  | { type: "build_failed"; message: string };

/** Resolves once sent, or at once if nothing launched this process or it has stopped listening. */
export function reportToStarter(report: StartReport): Promise<void> {
  return new Promise((resolve) => {
    if (!process.connected || !process.send) return resolve();
    process.send(report, undefined, undefined, () => resolve());
  });
}
