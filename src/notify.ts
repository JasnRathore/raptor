/**
 * OS notification plus sound for moments when freecode is waiting for the user.
 * Messages are fixed strings: nothing from the model reaches the command line.
 */
import { spawn } from "node:child_process";
import type { PromptReader } from "./input.js";

const TITLE = "freecode";
/** A finished turn is announced only if it ran at least this long. */
const LONG_TURN_MS = 10_000;

const MESSAGES: Record<string, string> = {
  approval: "A command needs your approval.",
  "write-approval": "A file change needs your approval.",
  ask: "A question is waiting for your answer.",
  secret: "Sign-in needs your input.",
  main: "Finished. Waiting for your next message.",
};

export function promptNotificationMessage(kind: string): string | null {
  return MESSAGES[kind] ?? null;
}

export function notificationCommands(message: string, platform: NodeJS.Platform = process.platform): Array<[string, string[]]> {
  if (platform === "win32") {
    const script = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
      "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null",
      "$x = New-Object Windows.Data.Xml.Dom.XmlDocument",
      `$x.LoadXml('<toast><visual><binding template="ToastGeneric"><text>${TITLE}</text><text>${message}</text></binding></visual><audio silent="true"/></toast>')`,
      "$id = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
      "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($id).Show((New-Object Windows.UI.Notifications.ToastNotification $x))",
      "[System.Media.SystemSounds]::Exclamation.Play()",
      "Start-Sleep -Milliseconds 1500",
    ].join("; ");
    return [["powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")]]];
  }
  if (platform === "darwin") {
    return [["osascript", ["-e", `display notification "${message}" with title "${TITLE}" sound name "Glass"`]]];
  }
  return [
    ["notify-send", [TITLE, message]],
    ["paplay", ["/usr/share/sounds/freedesktop/stereo/message.oga"]],
  ];
}

export function sendNotification(message: string): void {
  for (const [command, args] of notificationCommands(message)) {
    try {
      const child = spawn(command, args, { stdio: "ignore", windowsHide: true });
      child.on("error", () => {});
      child.unref();
    } catch {
      /* notifications are best effort */
    }
  }
}

/** Make `reader` announce each prompt that waits on the user. */
export function notifyOnPrompts(reader: PromptReader, send: (message: string) => void = sendNotification, now: () => number = Date.now): void {
  const question = reader.question.bind(reader);
  let turnStarted: number | null = null;
  reader.question = (async (...args: Parameters<PromptReader["question"]>) => {
    const kind = args[1]?.kind ?? "";
    const message = MESSAGES[kind];
    if (message !== undefined && (kind !== "main" || (turnStarted !== null && now() - turnStarted >= LONG_TURN_MS))) send(message);
    const answer = await question(...args);
    if (kind === "main") turnStarted = now();
    return answer;
  }) as PromptReader["question"];
}
