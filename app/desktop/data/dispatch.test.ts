/**
 * 数据 worker 的命令调度（dispatch.ts）：普通命令按到达顺序一条条跑完；长任务在安全点 yieldTurn() 时，
 * 已经排着的普通命令先跑，别的长任务仍排在后面。
 */
import { afterEach, describe, expect, it } from "vitest";
import { createDispatcher, setTurnYielder, type DataReply } from "./dispatch.js";

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function harness(commands: Record<string, (args: any) => unknown>, jobs: string[] = []) {
  const replies: DataReply[] = [];
  const dispatcher = createDispatcher(commands, new Set(jobs), (reply) => replies.push(reply));
  setTurnYielder(dispatcher.yieldTurn);
  let n = 0;
  const send = (command: string, args: Record<string, any> = {}) => {
    const id = `m${++n}`;
    dispatcher.receive({ id, command, args });
    return id;
  };
  const settled = async (count: number) => {
    for (let i = 0; i < 200 && replies.length < count; i += 1) await tick();
    return replies;
  };
  return { send, replies, settled, yieldTurn: dispatcher.yieldTurn };
}

afterEach(() => setTurnYielder(null));

describe("数据 worker 的命令调度", () => {
  it("普通命令按到达顺序一条条跑，异步命令跑完（包括 await）才跑下一条；未知命令报错", async () => {
    const log: string[] = [];
    const h = harness({
      slow: async ({ name }) => {
        log.push(`${name} 开始`);
        await tick();
        await tick();
        log.push(`${name} 结束`);
        return name;
      },
      quick: ({ name }) => {
        log.push(name);
        return name;
      },
    });
    h.send("slow", { name: "a" });
    h.send("quick", { name: "b" });
    h.send("nope");
    h.send("slow", { name: "c" });
    const replies = await h.settled(4);
    expect(log).toEqual(["a 开始", "a 结束", "b", "c 开始", "c 结束"]);
    expect(replies.map((r) => r.result ?? r.error)).toEqual(["a", "b", "未知桌面命令：nope", "c"]);
  });

  it("长任务在安全点让出：已经排着的普通命令先跑完再回来；排着的别的长任务不插进来", async () => {
    const log: string[] = [];
    const job = async ({ name }: { name: string }) => {
      for (let step = 1; step <= 3; step += 1) {
        log.push(`${name}${step}`);
        await h.yieldTurn();
      }
      return name;
    };
    const h = harness({ job, query: ({ name }) => (log.push(name), name) }, ["job"]);
    h.send("job", { name: "删" });
    h.send("query", { name: "时间线" });
    h.send("job", { name: "过期" });
    h.send("query", { name: "动态" });
    const replies = await h.settled(4);
    // 两条查询在「删」的第一个安全点就跑了；「过期」等「删」跑完
    expect(log).toEqual(["删1", "时间线", "动态", "删2", "删3", "过期1", "过期2", "过期3"]);
    expect(replies.map((r) => r.result)).toEqual(["时间线", "动态", "删", "过期"]);
  });

  it("长任务让出期间新到的命令留到下一个安全点，不会被源源不断的轮询拖住", async () => {
    const log: string[] = [];
    let sent = 0;
    const h = harness({
      job: async () => {
        for (let step = 1; step <= 3; step += 1) {
          log.push(`job${step}`);
          await h.yieldTurn();
        }
        return "done";
      },
      // 每跑一次轮询，就又来一条新的轮询
      poll: () => {
        log.push("poll");
        if (++sent < 10) h.send("poll");
        return sent;
      },
    }, ["job"]);
    h.send("job");
    h.send("poll");
    await h.settled(11);
    expect(log.slice(0, 6)).toEqual(["job1", "poll", "job2", "poll", "job3", "poll"]);
  });

  it("不在调度器里（测试直接调命令）时 yieldTurn 只让出一次事件循环", async () => {
    const h = harness({});
    await expect(h.yieldTurn()).resolves.toBeUndefined();
  });
});
