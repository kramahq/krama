/** What goes into the start-at-login entries. Pure text, so it is tested without touching the system. */

export const LAUNCH_AGENT_LABEL = 'com.krama.runner';
export const SYSTEMD_UNIT = 'krama-runner.service';
export const WINDOWS_RUN_VALUE = 'KramaRunner';
export const WINDOWS_RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
/** The exit status that means "this machine must be attached again": nothing should restart the runner. */
export const EXIT_ATTACH_AGAIN = 10;

const xml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * A macOS LaunchAgent: loaded in the user's own login session (never `LaunchDaemons`, never root), started at login. The
 * runner's own supervisor restarts it, so launchd does not need to.
 */
export function launchAgentPlist(o: { command: readonly string[]; logFile: string }): string {
  const args = o.command.map((a) => `    <string>${xml(a)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>${xml(o.logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(o.logFile)}</string>
</dict>
</plist>
`;
}

/** A systemd word: quoted when it has spaces, with `%` and `$` doubled (systemd expands both). */
const unitWord = (s: string): string => {
  const e = s
    .replace(/%/g, '%%')
    .replace(/\$/g, '$$$$')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"');
  return /[\s"'\\]/.test(s) ? `"${e}"` : e;
};

/** A systemd user unit (`~/.config/systemd/user`): runs as the user, not as root, and starts with the user's session. */
export function systemdUserUnit(o: { command: readonly string[] }): string {
  return `[Unit]
Description=Krama runner

[Service]
Type=simple
ExecStart=${o.command.map(unitWord).join(' ')}
Restart=on-failure
RestartSec=10
RestartPreventExitStatus=${EXIT_ATTACH_AGAIN}

[Install]
WantedBy=default.target
`;
}

/**
 * The value of the per-user `Run` entry. The program is a console program, so PowerShell starts it in a hidden window
 * (a console window at every sign-in would be a bad surprise).
 */
export function windowsRunCommand(o: { command: readonly string[] }): string {
  const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const [exe, ...rest] = o.command;
  const argList = rest.length ? ` -ArgumentList ${rest.map(q).join(',')}` : '';
  return `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command "Start-Process -WindowStyle Hidden -FilePath ${q(exe ?? '')}${argList}"`;
}
