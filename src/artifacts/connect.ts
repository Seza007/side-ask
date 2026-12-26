/** How agents outside of Obsidian get the `Artifact` tool. Each command writes the settings of its own agent. */

export interface Program { node: string; script: string }

/** `harness` is the name under which a page shows the agent. */
const AGENTS: Record<string, { name: string; harness: string; add: string }> = {
  claude: { name: 'Claude Code', harness: 'claude-code', add: 'claude mcp add --scope user artifacts --' },
  codex: { name: 'Codex', harness: 'codex', add: 'codex mcp add artifacts --' },
  antigravity: { name: 'Antigravity', harness: 'antigravity', add: 'agy mcp add artifacts --' },
  commandcode: { name: 'Command Code', harness: 'commandcode', add: 'commandcode mcp add --scope user artifacts --' },
  gemini: { name: 'Gemini CLI', harness: 'gemini', add: 'gemini mcp add --scope user artifacts' },
  opencode: { name: 'OpenCode', harness: 'opencode', add: 'opencode mcp add --global artifacts --' },
};
const OTHER = 'other';

export const agentNames = (): Record<string, string> => ({
  ...Object.fromEntries(Object.entries(AGENTS).map(([id, { name }]) => [id, name])),
  [OTHER]: 'Cursor or another agent',
});

/** A command for a terminal, or for an agent without one the entry for its settings file. */
export function connection(id: string, { node, script }: Program, platform: string): { text: string; isCommand: boolean } {
  const agent = AGENTS[id];
  const args = [script, 'mcp', '--harness', agent?.harness ?? 'agent'];
  if (!agent) return { text: JSON.stringify({ mcpServers: { artifacts: { command: node, args } } }, null, 2), isCommand: false };
  return { text: `${agent.add} ${[node, ...args].map((word) => quote(word, platform)).join(' ')}`, isCommand: true };
}

function quote(word: string, platform: string): string {
  if (/^[\w@%+=:,./-]+$/.test(word)) return word;
  return platform === 'win32' ? `"${word}"` : `'${word.replace(/'/g, "'\\''")}'`;
}
