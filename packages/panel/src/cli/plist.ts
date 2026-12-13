export const SERVICE_LABEL = "com.wa-agent-assistant.panel";

export interface PlistInput {
  label: string;
  programArguments: string[];
  workingDirectory: string;
  stdoutPath: string;
  stderrPath: string;
  environment: Record<string, string>;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

const str = (value: string): string => `<string>${escapeXml(value)}</string>`;

/** A LaunchAgent definition: starts at login and is restarted when it stops. */
export function renderPlist(input: PlistInput): string {
  const args = input.programArguments.map((arg) => `    ${str(arg)}`).join("\n");
  const environment = Object.entries(input.environment)
    .map(([key, value]) => `    <key>${escapeXml(key)}</key>\n    ${str(value)}`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${str(input.label)}
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>WorkingDirectory</key>
  ${str(input.workingDirectory)}
  <key>EnvironmentVariables</key>
  <dict>
${environment}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  ${str(input.stdoutPath)}
  <key>StandardErrorPath</key>
  ${str(input.stderrPath)}
</dict>
</plist>
`;
}
