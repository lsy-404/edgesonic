export function isClaudeClient(name: string): boolean {
  return /claude|anthropic/i.test(name);
}
