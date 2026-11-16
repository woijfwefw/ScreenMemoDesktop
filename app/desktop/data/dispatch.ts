/**
 * 数据 worker 的命令调度（desktop/data-worker.ts 用）：命令按到达顺序一条一条跑，一条跑完（包括它的 await）才跑下一条。
 *
 * 长任务（删一个应用的几十万帧、第一次开历史过期、历史压缩）一跑就是几分钟：带 OCR 全文的帧，删一帧要从 FTS5 trigram
 * 索引里逐个三字组删掉，约 1 ms 多一帧。整段占着队列的话，时间线、动态、设置页的命令都要等它跑完，界面像卡死。
 * 所以长任务在两批之间的安全点（这一批的事务已经提交、没有做到一半的事）调 yieldTurn()：先把已经排着的普通命令一条条
 * 跑完再回来接着删。别的长任务不在这时插进来，照旧排在后面（历史维护本身也排队，插进来会互相等）。
 * 不在数据 worker 里（测试直接调命令）时 yieldTurn 只让出一次事件循环。
 */

export type DataMessage = { id: string; command: string; args: Record<string, any> };
export type DataReply = { id: string; result?: unknown; error?: string };
type Commands = Record<string, (args: any) => unknown>;

const nextTick = () => new Promise<void>((resolve) => setImmediate(resolve));

let yielder: () => Promise<void> = nextTick;

/** 长任务在安全点调用：数据 worker 里先跑完已经排着的普通命令再回来 */
export function yieldTurn(): Promise<void> {
  return yielder();
}

/** 数据 worker 启动时把调度器的 yieldTurn 装上；传 null 恢复成只让出事件循环 */
export function setTurnYielder(next: (() => Promise<void>) | null): void {
  yielder = next ?? nextTick;
}

export function createDispatcher(commands: Commands, jobs: ReadonlySet<string>, post: (reply: DataReply) => void) {
  const queue: DataMessage[] = [];
  let running = false;

  async function runOne(message: DataMessage): Promise<void> {
    try {
      if (!Object.hasOwn(commands, message.command)) throw new Error(`未知桌面命令：${message.command}`);
      const result = await commands[message.command](message.args);
      post({ id: message.id, result });
    } catch (error) {
      post({ id: message.id, error: error instanceof Error ? error.message : String(error) });
    }
  }

  async function pump(): Promise<void> {
    if (running) return;
    running = true;
    try {
      while (queue.length > 0) await runOne(queue.shift()!);
    } finally {
      running = false;
    }
  }

  return {
    receive(message: DataMessage): void {
      queue.push(message);
      void pump();
    },
    /**
     * 长任务的安全点：让出一次事件循环（这期间到的消息才进得了队列），再把这时排着的普通命令按顺序跑完。
     * 跑的时候新来的留到下一次，长任务不会被源源不断的轮询拖住；排着的长任务不动。
     */
    async yieldTurn(): Promise<void> {
      await nextTick();
      if (!running) return;
      const ready = queue.filter((message) => !jobs.has(message.command));
      if (ready.length === 0) return;
      const picked = new Set(ready);
      const rest = queue.filter((message) => !picked.has(message));
      queue.splice(0, queue.length, ...rest);
      for (const message of ready) await runOne(message);
    },
  };
}
