export interface CommandInfo {
  name: string;
  usage: string;
  summary: string;
}

export const COMMANDS: readonly CommandInfo[] = [
  { name: 'doctor', usage: 'doctor', summary: 'Check that Docker and this machine are ready for Koonj' },
  { name: 'install', usage: 'install', summary: 'Download, configure and start Koonj' },
  { name: 'start', usage: 'start', summary: 'Start the Koonj stack' },
  { name: 'stop', usage: 'stop', summary: 'Stop the Koonj stack' },
  { name: 'restart', usage: 'restart', summary: 'Restart the Koonj stack' },
  { name: 'status', usage: 'status', summary: 'Show the health of each service' },
  { name: 'logs', usage: 'logs [service…]', summary: 'Show service logs' },
  { name: 'open', usage: 'open', summary: 'Open the Koonj console in your browser' },
  { name: 'mount', usage: 'mount', summary: 'Mount the catalog as a drive or folder on this computer' },
  { name: 'config', usage: 'config get|set|edit', summary: 'View or change the configuration' },
  { name: 'upgrade', usage: 'upgrade', summary: 'Upgrade to a newer Koonj release' },
  { name: 'backup', usage: 'backup', summary: 'Back up the databases and configuration' },
  { name: 'restore', usage: 'restore [file]', summary: 'Restore the databases from a backup' },
  { name: 'uninstall', usage: 'uninstall', summary: 'Remove Koonj from this machine' },
];

export function findCommand(name: string): CommandInfo | undefined {
  return COMMANDS.find((command) => command.name === name);
}
