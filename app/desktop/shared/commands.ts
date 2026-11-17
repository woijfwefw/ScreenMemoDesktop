export interface CommandContext {
  emit(event: unknown): void;
  /** 发起命令的渲染进程（webContents.id）；测试、进程内调用没有 */
  senderId?: number;
  /** 发起命令的渲染进程没了（关窗、崩溃、重新加载 / 整页刷新）时回调一次；返回取消订阅 */
  onSenderGone?(cb: () => void): () => void;
}

export type Command = (
  args: Record<string, any>,
  context: CommandContext,
) => unknown | Promise<unknown>;

export type CommandMap = Record<string, Command>;
