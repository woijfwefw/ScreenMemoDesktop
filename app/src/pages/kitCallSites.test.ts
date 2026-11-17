/**
 * 应用详情 / 动态 / 时间线换成自有 UI 套件（app/src/ui）之后的调用点契约（读源码，node 环境）：
 *  - 动态卡片上的转圈是那一格唯一的内容 → 必须带 label（role="status" 的名字）；
 *    抽屉标签 / 合并判定里转圈旁边已经印着同一句字 → 不带 label，读屏不念两遍；
 *  - 补全 / 重建对话框 labelledBy / describedBy 指向的 id 真的存在，单选组有名字；
 *  - 每个 PopoverContent 都有 ariaLabel，触发器不再自己写 aria-expanded（PopoverTrigger 给）；
 *  - 应用详情「按应用设置」里的下拉、数字框都有名字，关着「自定义」时是原生 disabled（不在 Tab 顺序里）；
 *  - 这些文件不再从路径别名引第三方组件；改名后的 is-grow / is-inline 在 TSX 和 CSS 两边对得上；
 *  - 新包进 t() 的文案切到英文时都有译文。
 */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

// i18n 在模块加载时读 localStorage（node 环境里没有）：先打桩、定成英文，再动态导入
const store = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});
store.set("sm_lang", "en");
const { t, tf } = await import("../i18n");

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

/** 取出源码里所有 <Name …> 开标签（跳过属性里的 {…} 和字符串，属性值里有 => 也不会提前截断） */
function tags(src: string, name: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`<${name}\\b`, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    let depth = 0;
    let quote: string | null = null;
    let i = m.index + m[0].length;
    for (; i < src.length; i++) {
      const c = src[i];
      if (quote) {
        if (c === "\\") i++;
        else if (c === quote) quote = null;
      } else if (c === '"' || c === "'" || c === "`") quote = c;
      else if (c === "{") depth++;
      else if (c === "}") depth--;
      else if (c === ">" && depth === 0) break;
    }
    out.push(src.slice(m.index, i + 1));
  }
  return out;
}

const dynamics = read("./Dynamics.tsx");
const journal = read("./dynamics/JournalCard.tsx");
const drawer = read("./dynamics/Drawer.tsx");
const row = read("./dynamics/Row.tsx");
const appDetail = read("./apps/AppDetail.tsx");
const viewer = read("../timeline/Viewer.tsx");

describe("转圈", () => {
  it("动态卡片：转圈是唯一内容，带 label", () => {
    const spins = tags(journal, "Spinner");
    expect(spins.length).toBeGreaterThan(0);
    for (const s of spins) expect(s).toMatch(/\blabel=\{/);
  });
  it("抽屉：转圈旁边已有同一句字，不带 label", () => {
    const spins = tags(drawer, "Spinner");
    expect(spins.length).toBeGreaterThan(0);
    for (const s of spins) expect(s).not.toMatch(/\blabel=/);
  });
  it("动态页里的转圈跟着所在处的文字色（套件默认是中性色）", () => {
    const css = read("./dynamics.css");
    expect(css).toMatch(/:is\(\.dy-spin, \.dy-tag, \.dy-why\) \.ui-spin \{[^}]*border-top-color: currentColor/);
  });
});

describe("补全 / 重建对话框", () => {
  it("用套件 Dialog，名字和说明指向真实存在的 id", () => {
    const [dlg] = tags(dynamics, "Dialog");
    expect(dlg).toBeDefined();
    const labelled = dlg.match(/labelledBy="([^"]+)"/)?.[1];
    const described = dlg.match(/describedBy="([^"]+)"/)?.[1];
    expect(labelled).toBeTruthy();
    expect(described).toBeTruthy();
    expect(dynamics).toContain(`id="${labelled}"`);
    expect(dynamics).toContain(`id="${described}"`);
    expect(dynamics).not.toContain("dy-modal-mask");
  });
  it("单选组有名字；选项是 label 包着原生单选，不再自己接 onClick", () => {
    const [group] = tags(dynamics, "RadioGroup");
    expect(group).toMatch(/ariaLabel=\{t\(/);
    for (const opt of tags(dynamics, "label").filter((l) => l.includes("dy-modal-opt"))) expect(opt).not.toMatch(/onClick/);
    expect(tags(dynamics, "Radio").length).toBe(2);
  });
});

describe("弹层", () => {
  it("每个 PopoverContent 都有 ariaLabel", () => {
    const contents = [...tags(dynamics, "PopoverContent"), ...tags(appDetail, "PopoverContent")];
    expect(contents.length).toBe(2);
    for (const c of contents) expect(c).toMatch(/ariaLabel=\{t\(/);
  });
  it("「N 个窗口」触发器不自己写 aria-expanded（PopoverTrigger 补）", () => {
    const [more] = tags(appDetail, "button").filter((b) => b.includes("ap-winmore"));
    expect(more).toBeDefined();
    expect(more).not.toMatch(/aria-expanded/);
  });
  it("不再传旧弹层的 panelRadius", () => {
    expect(dynamics).not.toMatch(/panelRadius/);
    expect(appDetail).not.toMatch(/panelRadius/);
  });
});

describe("应用详情：按应用设置", () => {
  it("两个下拉都有名字，并随「自定义」开关原生禁用", () => {
    const selects = tags(appDetail, "Select");
    expect(selects.length).toBe(2);
    for (const s of selects) {
      expect(s).toMatch(/ariaLabel=\{t\(/);
      expect(s).toMatch(/disabled=\{disabled\}/);
    }
  });
  it("目标大小数字框同样随开关禁用，名字走 t()", () => {
    const [num] = tags(appDetail, "NumField");
    expect(num).toMatch(/disabled=\{disabled\}/);
    expect(num).toMatch(/ariaLabel=\{t\(/);
  });
  it("关着「自定义」：整块已经淡到一半，里面禁用的下拉和数字框都不再自己淡一次（否则叠成四分之一）", () => {
    // ui.css 的 .ap-panel-body.off { opacity: .5 } × kit.css 的 :disabled { opacity: .5 }
    expect(read("../ui.css")).toMatch(/\.ap-panel-body\.off \{[^}]*opacity: 0\.5/);
    const kit = read("../ui/kit.css");
    expect(kit).toMatch(/\.ui-select-trigger:disabled \{[^}]*opacity: \.5/);
    expect(kit).toMatch(/\.ui-field-input:disabled \{[^}]*opacity: \.5/);
    const exempt = read("./apps.css").match(/\.ap-panel-body\.off :is\(([^)]*)\):disabled \{ opacity: 1; \}/);
    expect(exempt).not.toBeNull();
    const covered = exempt![1].split(",").map((s) => s.trim());
    expect(covered).toEqual(expect.arrayContaining([".ui-select-trigger", ".ui-field-input"]));
  });
  it("危险按钮不再挂旧的补丁类", () => {
    expect(appDetail).not.toContain("ap-btn-danger");
    expect(dynamics).not.toContain("ap-btn-danger");
  });
  it("顶栏「返回」是 28px 方钮：用 IconButton 中号（Button 的 icon 尺寸是 32 宽，后加载的 .ui-btn[data-size] 压过 .hm-nav-btn）", () => {
    const [back] = [...tags(appDetail, "IconButton"), ...tags(appDetail, "Button")].filter((b) => b.includes("ap-dh-back"));
    expect(back).toMatch(/^<IconButton\b/);
    expect(back).toMatch(/label=\{t\("返回"\)\}/);
    expect(back).not.toMatch(/\bsize=/);
    // 18px 图标要压过 .ui-iconbtn > svg（0,1,1，kit.css 晚于 apps.css 加载）：至少两个类
    expect(read("./apps.css")).toMatch(/\.ap-dh \.ap-dh-back > svg \{[^}]*width: 18px/);
  });
});

describe("迁移残留", () => {
  it("这些文件不再从路径别名引组件", () => {
    const alias = ["from ", '"', "@", "/"].join("");
    for (const src of [dynamics, journal, drawer, row, appDetail, viewer, read("../timeline/TimelinePage.tsx"), read("../App.tsx")]) {
      expect(src).not.toContain(alias);
    }
  });
  it("自己的类名改成 is-grow / is-inline，CSS 跟着改", () => {
    expect(viewer).toContain('"vw-btn is-grow"');
    expect(read("../timeline/page.css")).toContain(".vw-btn.is-grow");
    expect(row).toContain('" is-inline"');
    expect(read("./dynamics.css")).toContain(".dy-confirm.is-inline");
  });
});

describe("英文", () => {
  it("新包进 t() 的文案都有译文", () => {
    const keys = [
      // 应用详情
      "对这个应用使用自定义设置",
      "已自定义——下方未设置的项仍跟随全局",
      "跟随全局设置；打开后可单独定制",
      "按应用自定义",
      "该应用在前台时的最小采集间隔",
      "跟随全局",
      "限制该应用每帧文件大小（自动质量二分，强制 JPEG）",
      "始终开启",
      "始终关闭",
      "目标大小（KB）",
      "最低 50 KB",
      "删除该应用的全部截图",
      "不可恢复；不会把应用从记录范围移除",
      "删除全部",
      // 动态
      "正在停止当前请求…",
      "重建动态",
      "补全动态",
      "删除所选范围内的全部事件卡片，重新规划并归纳。会重新消耗 AI 调用。",
      "扫描所选范围，规划并归纳缺失的时间窗；已完成的卡片保持不动。",
      "全部日期",
      "未选模型",
      "未配置",
      "开始重建",
      "开始补全",
      "范围",
      "归纳设置",
      "常用窗口",
      // 时间线
      "今天没有收藏的帧",
      "这一天没有收藏的帧",
      "搜索结果里没有收藏的帧",
      "今天没有写过备注的帧",
      "这一天没有写过备注的帧",
      "搜索结果里没有写过备注的帧",
      "在卡片右上角点星标，或在查看器里收藏。",
      "在查看器里给某一帧写句备注，它会进入全文检索。",
      "当前筛选条件下没有帧",
      "搜索有结果，只是被应用 / 设备筛选挡住了。",
      "这一天有记录，只是被应用 / 设备筛选挡住了。",
      "清除筛选",
      "没有找到匹配的画面",
      "换个词试试——OCR 已索引画面里的所有文字。",
      "引擎正在记录，稍等片刻就会出现新的帧。",
      "到「设置」里开始录制，这里会持续出现你的屏幕记忆。",
      "去开始录制",
      "查看全部",
      "清除搜索",
      "这一天还没有记录",
      // 存储页
      "打开",
    ];
    const missing = keys.filter((k) => t(k) === k || /[一-鿿]/.test(t(k)));
    expect(missing).toEqual([]);
  });
  it("带占位符的几句", () => {
    expect(tf("看最近有记录的一天：{day}", { day: "Nov 16" })).toBe("Go to the latest day with records: Nov 16");
    expect(tf("共 {n} 天", { n: 12 })).toBe("12 days");
    expect(tf("使用模型：{model}", { model: "X" })).toBe("Model: X");
    expect(tf("{n} 秒", { n: 5 })).toBe("5 s");
  });
  it("「关闭」是 Close：按应用设置的三态下拉不能拿它当「关」", () => {
    expect(t("关闭")).toBe("Close");
    const [, target] = tags(appDetail, "Select");
    expect(target).not.toMatch(/t\("关闭"\)|t\("开启"\)/);
  });
});
