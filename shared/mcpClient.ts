export function isClaudeClient(name: string): boolean {
  return /^(?:claude(?:[ _-]?(?:code|desktop|ai|web|mobile|app|mcp|cli))?|claude\.ai|claude via edgesonic local bridge)$/i.test(name.trim());
}
