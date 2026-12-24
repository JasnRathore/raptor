/**
 * OS notification plus sound for moments when raptor is waiting for the user.
 * Messages are fixed strings: nothing from the model reaches the command line.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { moduleFileUrl } from "./cli-runtime.js";
import type { PromptReader } from "./input.js";

const TITLE = "raptor";
export const WINDOWS_APP_ID = "dev.raptor.desktop";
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

function escapePowerShellSingleQuoted(value: string): string {
  return value.replace(/'/g, "''");
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Locate raptor's packaged icon (brand/raptor.png) relative to src/ or dist/. */
export function resolveNotificationIconPath(): string | null {
  try {
    const url = moduleFileUrl();
    if (url === null) return null;
    const dir = path.dirname(fileURLToPath(url));
    for (const candidate of [
      path.resolve(dir, "..", "brand", "raptor.png"),
      path.resolve(dir, "..", "brand", "favicon.ico"),
      path.resolve(dir, "..", "desktop", "src-tauri", "icons", "icon.png"),
    ]) {
      if (existsSync(candidate)) return candidate;
    }
  } catch {
    /* icon lookup is best effort */
  }
  return null;
}

export interface NotificationCommandOptions {
  iconPath?: string | null;
}

export function notificationCommands(
  message: string,
  platform: NodeJS.Platform = process.platform,
  opts: NotificationCommandOptions = {},
): Array<[string, string[]]> {
  if (platform === "win32") {
    const iconPath = opts.iconPath !== undefined ? opts.iconPath : resolveNotificationIconPath();
    const iconUri = iconPath ? pathToFileURL(iconPath).href : "";
    const psAppId = escapePowerShellSingleQuoted(WINDOWS_APP_ID);
    const psTitle = escapePowerShellSingleQuoted(TITLE);
    const psIconPath = iconPath ? escapePowerShellSingleQuoted(iconPath) : "";
    const logoNode = iconUri ? `<image placement="appLogoOverride" src="${escapeXml(iconUri)}"/>` : "";
    const xml = `<toast><visual><binding template="ToastGeneric"><text>${escapeXml(TITLE)}</text><text>${escapeXml(message)}</text>${logoNode}</binding></visual><audio silent="true"/></toast>`;
    const psXml = escapePowerShellSingleQuoted(xml);
    // Register raptor's own AppUserModelId under HKCU so Windows shows "raptor"
    // and the raptor icon instead of "Windows PowerShell" (no admin needed).
    const registerLines = [
      `$id = '${psAppId}'`,
      `$reg = "HKCU:\\Software\\Classes\\AppUserModelId\\$id"`,
      `try {`,
      `  if (-not (Test-Path $reg)) { New-Item -Path $reg -Force | Out-Null }`,
      `  Set-ItemProperty -Path $reg -Name 'DisplayName' -Value '${psTitle}' -ErrorAction Stop`,
      `  Set-ItemProperty -Path $reg -Name 'IconBackgroundColor' -Value '0' -ErrorAction SilentlyContinue`,
      ...(psIconPath ? [`  Set-ItemProperty -Path $reg -Name 'IconUri' -Value '${psIconPath}' -ErrorAction SilentlyContinue`] : []),
      `} catch {`,
      `  $id = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'`,
      `}`,
    ];
    const script = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
      "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null",
      ...registerLines,
      "$x = New-Object Windows.Data.Xml.Dom.XmlDocument",
      `$x.LoadXml('${psXml}')`,
      "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($id).Show((New-Object Windows.UI.Notifications.ToastNotification $x))",
      "[System.Media.SystemSounds]::Exclamation.Play()",
      "Start-Sleep -Milliseconds 1500",
    ].join("\n");
    return [["powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")]]];
  }
  if (platform === "darwin") {
    const escaped = message.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    return [["osascript", ["-e", `display notification "${escaped}" with title "${TITLE}" sound name "Glass"`]]];
  }
  const iconPath = opts.iconPath !== undefined ? opts.iconPath : resolveNotificationIconPath();
  const notifyArgs = iconPath ? ["-i", iconPath, TITLE, message] : [TITLE, message];
  return [
    ["notify-send", notifyArgs],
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
