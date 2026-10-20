export interface CommandContext {
  emit(event: unknown): void;
}

export type Command = (
  args: Record<string, any>,
  context: CommandContext,
) => unknown | Promise<unknown>;

export type CommandMap = Record<string, Command>;
