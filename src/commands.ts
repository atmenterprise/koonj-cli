export interface CommandInfo {
  name: string;
  summary: string;
}

/** Commands planned for the CLI. Phase 1 ships the scaffolding; each lands in Phase 2. */
export const COMMANDS: readonly CommandInfo[] = [
  { name: 'doctor', summary: 'Check that Docker and this machine are ready for Koonj' },
  { name: 'install', summary: 'Download, configure and start Koonj' },
  { name: 'start', summary: 'Start the Koonj stack' },
  { name: 'stop', summary: 'Stop the Koonj stack' },
  { name: 'restart', summary: 'Restart the Koonj stack' },
  { name: 'status', summary: 'Show the health of each service' },
  { name: 'logs', summary: 'Show service logs' },
  { name: 'open', summary: 'Open the Koonj console in your browser' },
  { name: 'config', summary: 'View or change the configuration' },
  { name: 'upgrade', summary: 'Upgrade to a newer Koonj release' },
  { name: 'backup', summary: 'Back up the databases and configuration' },
  { name: 'restore', summary: 'Restore from a backup' },
  { name: 'uninstall', summary: 'Remove Koonj from this machine' },
];

export function findCommand(name: string): CommandInfo | undefined {
  return COMMANDS.find((command) => command.name === name);
}
