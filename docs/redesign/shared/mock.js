/*
 * ScreenMemo 重设计稿共用假数据 —— 所有方向用同一份内容，才能横向比较。
 * 用法：<script src="shared/mock.js"></script> 之后读 window.SM_MOCK。
 *
 *   SM_MOCK.stats            顶部统计（今日帧、天数、应用数、总帧、总占用、录制状态）
 *   SM_MOCK.days             有记录的日期 [{day:'2026-11-10', count:112}, ...]
 *   SM_MOCK.today            '2026-11-10'（周二）
 *   SM_MOCK.apps             应用表 {id:{id,name,color,glyph,kind}}
 *   SM_MOCK.frames           今天的帧（新→旧），每帧：
 *                              {id, ts, time:'14:32:06', hour:14, appId, title, size:'111 KB',
 *                               starred, ocr, note, aiDescription, seed}
 *   SM_MOCK.groupsByHour()   [{hour:14, label:'14:00', frames:[...]}, ...]（新→旧）
 *   SM_MOCK.hourBins()       长度 24 的帧数数组
 *   SM_MOCK.bins10()         长度 144 的 [{count, appId}]（每 10 分钟，appId 为该段主导应用）
 *   SM_MOCK.topApps()        今天按帧数排序 [{appId, name, count}]
 *   SM_MOCK.events           动态（AI 归纳的时间段卡片）[{start,end,title,summary,apps:[id]}]
 *   SM_MOCK.thumbSVG(frame)  返回 16:10 的 <svg> 字符串（假截图：整屏应用窗口 + Win11 任务栏）
 *   SM_MOCK.thumbURL(frame)  同上，data: URL，可直接给 <img src>
 *   SM_MOCK.appIcon(appId, px)  返回彩色圆角方块图标的 HTML 字符串
 */
(function () {
  "use strict";

  /* ---------- 随机数（固定种子，每次刷新一致） ---------- */
  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const R = mulberry32(20261110);
  const pick = (arr, r = R) => arr[Math.floor(r() * arr.length)];
  const range = (lo, hi, r = R) => lo + r() * (hi - lo);

  /* ---------- 应用 ---------- */
  const APP_LIST = [
    { id: "chrome",   name: "Chrome",         color: "#1A73E8", glyph: "C",  kind: "browser" },
    { id: "vscode",   name: "VS Code",        color: "#0E7AD8", glyph: "</>", kind: "code" },
    { id: "wechat",   name: "微信",           color: "#07C160", glyph: "微", kind: "chat" },
    { id: "claude",   name: "Claude",         color: "#D97757", glyph: "✳", kind: "assistant" },
    { id: "feishu",   name: "飞书",           color: "#3370FF", glyph: "飞", kind: "doc" },
    { id: "terminal", name: "终端",           color: "#2B2B2B", glyph: ">_", kind: "terminal" },
    { id: "figma",    name: "Figma",          color: "#9747FF", glyph: "F",  kind: "design" },
    { id: "bilibili", name: "哔哩哔哩",       color: "#FB7299", glyph: "B",  kind: "video" },
    { id: "explorer", name: "文件资源管理器", color: "#E8A317", glyph: "▤",  kind: "files" },
    { id: "qq",       name: "QQ",             color: "#12B7F5", glyph: "Q",  kind: "chat" },
    { id: "wps",      name: "WPS 表格",       color: "#1E9E5A", glyph: "S",  kind: "sheet" },
  ];
  const APPS = {};
  APP_LIST.forEach((a) => (APPS[a.id] = a));

  const TITLES = {
    chrome: [
      "GitHub · ScreenMemo/desktop · Pull request #128",
      "shadcn/ui — Beautifully designed components",
      "Electron 文档 · BrowserWindow titleBarOverlay",
      "Rust 异步编程实践 - 知乎",
      "Tailwind CSS v4.0 发布说明",
      "Google 搜索 · windows 无边框窗口 拖拽区域",
    ],
    vscode: ["App.tsx — ScreenMemoDesktop", "theme.css — ScreenMemoDesktop", "capture.rs — screenmemo-engine", "ui.css — ScreenMemoDesktop"],
    wechat: ["产品讨论群 (8)", "文件传输助手", "张伟", "设计评审小组"],
    claude: ["重新设计时间线页面", "解释 Rust 生命周期标注", "写一个 SQLite FTS5 查询"],
    feishu: ["Q4 路线图 · 飞书文档", "周会纪要 11-10", "ScreenMemo 发布清单"],
    terminal: ["npm run dev", "cargo build --release", "git log --oneline"],
    figma: ["ScreenMemo · Desktop v2", "Icon set · 2026"],
    bilibili: ["【中字】shadcn/ui 从零到一", "一口气看完 Rust 所有权"],
    explorer: ["下载", "ScreenMemoDesktop", "截图"],
    qq: ["开发者交流群", "李雷"],
    wps: ["11 月预算.xlsx", "用户访谈记录.xlsx"],
  };

  /* 应用出现权重（越大越常见） */
  const WEIGHTS = { chrome: 9, vscode: 8, wechat: 6, claude: 6, feishu: 3, terminal: 4, figma: 2, bilibili: 1, explorer: 2, qq: 2, wps: 1 };
  const weighted = [];
  Object.entries(WEIGHTS).forEach(([k, w]) => { for (let i = 0; i < w; i++) weighted.push(k); });

  /* ---------- 今天的帧 ---------- */
  const TODAY = "2026-11-10";
  const base = new Date(2026, 10, 10, 0, 0, 0).getTime();
  const pad = (n) => String(n).padStart(2, "0");
  // 每小时帧数（合计 112，14 点 48 帧 —— 与真实截图一致）
  const HOUR_PLAN = { 9: 8, 10: 14, 11: 18, 12: 4, 13: 20, 14: 48 };
  const AI_DESC = {
    browser: "浏览器中打开了一个网页，左侧为导航，正文是一篇技术文档，右侧有目录。",
    code: "VS Code 中打开了源代码文件，左侧为文件树，底部终端正在运行开发服务器。",
    chat: "聊天窗口，左侧为会话列表，右侧是群聊消息，正在讨论界面改版方案。",
    assistant: "AI 助手对话页，用户正在询问如何重新设计时间线页面的布局与配色。",
    doc: "在线文档页面，标题为会议纪要，正文包含待办事项与负责人。",
    terminal: "终端窗口，正在执行构建命令，输出编译进度与警告信息。",
    design: "设计工具中打开了桌面端界面稿，画布上有多个画板，右侧为属性面板。",
    video: "视频网站播放页，正在播放一段技术教学视频，右侧为推荐列表。",
    files: "文件资源管理器，当前位于下载目录，网格视图显示若干文件夹。",
    sheet: "表格软件中打开了预算表，第一行为表头，部分单元格高亮。",
  };

  const frames = [];
  let id = 2428;
  Object.keys(HOUR_PLAN).map(Number).sort((a, b) => b - a).forEach((h) => {
    const n = HOUR_PLAN[h];
    // 该小时内按「会话」生成：同一应用连续若干帧
    const end = h === 14 ? 32 * 60 + 6 : 59 * 60 + 50; // 秒
    let t = end;
    let left = n;
    while (left > 0) {
      const appId = pick(weighted);
      const run = Math.min(left, 1 + Math.floor(R() * 5));
      const title = pick(TITLES[appId]);
      for (let i = 0; i < run && left > 0; i++, left--) {
        const sec = Math.max(0, Math.round(t));
        const ts = base + h * 3600000 + sec * 1000;
        const kb = Math.round(range(86, 320) + (APPS[appId].kind === "video" ? 300 : 0));
        frames.push({
          id: id--,
          ts,
          time: `${pad(h)}:${pad(Math.floor(sec / 60))}:${pad(sec % 60)}`,
          hour: h,
          appId,
          title,
          size: kb >= 1000 ? (kb / 1024).toFixed(1) + " MB" : kb + " KB",
          starred: R() < 0.07,
          ocr: `${title}\n${APPS[appId].name} · 今天 ${pad(h)}:${pad(Math.floor(sec / 60))}`,
          note: null,
          aiDescription: AI_DESC[APPS[appId].kind] || AI_DESC.browser,
          seed: Math.floor(R() * 1e9),
        });
        const step = h === 14 ? range(4.6, 6.2) : range(5, (end / n) * 1.6);
        t -= step;
      }
      t -= h === 14 ? range(0, 4) : range(20, 140);
    }
  });
  frames.sort((a, b) => b.ts - a.ts);
  // 让第一帧（最新）稳定为 VS Code，作为默认详情帧
  frames[0].appId = "vscode"; frames[0].title = "App.tsx — ScreenMemoDesktop";
  frames[0].aiDescription = AI_DESC.code; frames[0].note = "时间线网格改成 6 列之后的样子";
  frames[0].ocr = "App.tsx — ScreenMemoDesktop\nconst groups = useMemo(() => {\n  const m = new Map<string, FrameRow[]>();\n  shown.slice(0, gridCount).forEach((f) => {\nnpm run dev  ·  VITE v7.0.4  ready in 412 ms";
  frames[0].starred = true;

  /* ---------- 聚合 ---------- */
  function groupsByHour(list = frames) {
    const m = new Map();
    list.forEach((f) => { if (!m.has(f.hour)) m.set(f.hour, []); m.get(f.hour).push(f); });
    return [...m.entries()].sort((a, b) => b[0] - a[0]).map(([hour, fs]) => ({ hour, label: `${pad(hour)}:00`, frames: fs }));
  }
  function hourBins(list = frames) {
    const arr = Array(24).fill(0);
    list.forEach((f) => arr[f.hour]++);
    return arr;
  }
  function bins10(list = frames) {
    const bins = Array.from({ length: 144 }, () => ({ count: 0, apps: {} }));
    list.forEach((f) => {
      const d = new Date(f.ts);
      const b = bins[d.getHours() * 6 + Math.floor(d.getMinutes() / 10)];
      b.count++; b.apps[f.appId] = (b.apps[f.appId] || 0) + 1;
    });
    return bins.map((b) => ({
      count: b.count,
      appId: b.count ? Object.entries(b.apps).sort((x, y) => y[1] - x[1])[0][0] : null,
    }));
  }
  function topApps(list = frames) {
    const c = {};
    list.forEach((f) => (c[f.appId] = (c[f.appId] || 0) + 1));
    return Object.entries(c).sort((a, b) => b[1] - a[1]).map(([appId, count]) => ({ appId, name: APPS[appId].name, count }));
  }

  const stats = {
    recording: true,
    todayCount: frames.length,   // 112
    dayCount: 5,
    appCount: 19,
    totalCount: 2428,
    totalSize: "638.6 MB",
    lastCaptured: frames[0].time,
    device: "DESKTOP-46 · Windows 11",
  };
  const days = [
    { day: "2026-11-06", count: 486 },
    { day: "2026-11-07", count: 612 },
    { day: "2026-11-08", count: 398 },
    { day: "2026-11-09", count: 820 },
    { day: "2026-11-10", count: frames.length },
  ];
  const events = [
    { start: "14:05", end: "14:32", title: "重新设计 ScreenMemo 时间线界面", summary: "在 VS Code 修改 App.tsx 与 theme.css，同时向 Claude 询问 shadcn 风格的布局方案，并查阅 Electron titleBarOverlay 文档。", apps: ["vscode", "claude", "chrome"] },
    { start: "13:12", end: "13:58", title: "评审 PR #128 并在群里同步结论", summary: "逐条查看 GitHub 上的改动，在产品讨论群回复了关于滚动条与图标的问题。", apps: ["chrome", "wechat"] },
    { start: "12:20", end: "12:41", title: "午休 · 看视频", summary: "在哔哩哔哩观看 shadcn/ui 教学视频。", apps: ["bilibili"] },
    { start: "11:03", end: "11:57", title: "实现截图引擎的去重逻辑", summary: "在 capture.rs 中加入感知哈希比较，终端里多次运行 cargo build。", apps: ["vscode", "terminal"] },
    { start: "10:02", end: "10:48", title: "周会：Q4 路线图", summary: "在飞书文档里整理了周会纪要，确认手机导入为下一优先级。", apps: ["feishu", "wechat"] },
    { start: "09:14", end: "09:40", title: "处理消息与邮件", summary: "回复了微信与 QQ 上的消息，整理下载目录。", apps: ["wechat", "qq", "explorer"] },
  ];

  /* ---------- 假截图（SVG） ---------- */
  const W = 320, H = 200, TB = 10; // 任务栏高
  const CH = H - TB;              // 内容区高
  const rect = (x, y, w, h, fill, rx = 0, extra = "") =>
    `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${Math.max(0, w).toFixed(1)}" height="${Math.max(0, h).toFixed(1)}" rx="${rx}" fill="${fill}" ${extra}/>`;
  const circ = (cx, cy, r, fill) => `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r}" fill="${fill}"/>`;
  function lines(r, x, y, maxW, n, gap, h, fill, minFrac = 0.35) {
    let s = "";
    for (let i = 0; i < n; i++) s += rect(x, y + i * gap, maxW * range(minFrac, 1, r), h, fill, h / 2);
    return s;
  }
  const HUES = ["#4F46E5", "#0EA5E9", "#10B981", "#F59E0B", "#EF4444", "#8B5CF6", "#EC4899", "#14B8A6"];

  function taskbar(r, appId) {
    let s = rect(0, CH, W, TB, "#E9EDF2") + rect(0, CH, W, 0.5, "#D5DAE1");
    const icons = ["#1A73E8", "#0E7AD8", "#07C160", "#D97757", "#E8A317", "#2B2B2B", "#12B7F5", "#9747FF"];
    const n = icons.length, w = 6, gap = 3.2;
    const x0 = W / 2 - ((n * (w + gap)) / 2);
    s += rect(x0 - 12, CH + 2, 7, 6, "#0078D4", 1.2); // 开始
    icons.forEach((c, i) => {
      s += rect(x0 + i * (w + gap), CH + 2, w, w, c, 1.4);
      if (c === APPS[appId].color) s += rect(x0 + i * (w + gap) + 1.5, CH + 8.8, 3, 0.8, "#0078D4", 0.4);
    });
    s += rect(W - 30, CH + 3.5, 24, 3, "#9AA3AF", 1.5);
    return s;
  }

  const T = {
    browser(r, f) {
      let s = rect(0, 0, W, CH, "#FFFFFF");
      s += rect(0, 0, W, 13, "#DEE1E6");
      const tabs = 3 + Math.floor(r() * 3);
      for (let i = 0; i < tabs; i++) s += rect(6 + i * 52, 3, 49, 10, i === 0 ? "#FFFFFF" : "#DEE1E6", 3) + rect(10 + i * 52, 6.5, 4, 4, pick(HUES, r), 1) + rect(17 + i * 52, 7.5, range(16, 28, r), 2, "#5F6368", 1);
      s += rect(0, 13, W, 12, "#FFFFFF") + rect(34, 15.5, 200, 7, "#F1F3F4", 3.5) + rect(40, 18, 70, 2, "#80868B", 1);
      s += rect(0, 25, W, 0.6, "#E5E7EB");
      const v = Math.floor(r() * 3);
      if (v === 0) { // GitHub 风格列表
        s += rect(0, 25.6, W, 14, "#F6F8FA") + rect(16, 30, 60, 4, "#1F2328", 2) + rect(240, 29, 60, 7, "#1F883D", 2);
        for (let i = 0; i < 9; i++) {
          const y = 46 + i * 15;
          s += rect(16, y, W - 32, 14, i % 2 ? "#FFFFFF" : "#FBFCFD") + circ(24, y + 7, 3, i % 3 ? "#1F883D" : "#8250DF");
          s += rect(32, y + 4, range(90, 200, r), 2.6, "#1F2328", 1.3) + rect(32, y + 9, range(40, 90, r), 1.8, "#8C959F", 0.9);
        }
      } else if (v === 1) { // 文档 + 侧栏目录
        s += rect(0, 25.6, 70, CH - 25.6, "#F8FAFC");
        s += lines(r, 10, 34, 50, 12, 9, 2.4, "#94A3B8");
        s += rect(88, 36, range(110, 160, r), 6, "#0F172A", 2);
        s += lines(r, 88, 50, 150, 5, 6, 2.2, "#64748B", 0.6);
        s += rect(88, 86, 150, 40, "#0F172A", 3) + lines(r, 94, 92, 110, 4, 7, 2, "#7DD3FC", 0.3);
        s += lines(r, 88, 134, 150, 6, 6, 2.2, "#64748B", 0.6);
        s += lines(r, 256, 36, 50, 8, 7, 2, "#CBD5E1");
      } else { // 搜索 / 资讯
        s += rect(60, 34, 150, 9, "#FFFFFF", 4.5, 'stroke="#DADCE0" stroke-width="0.8"');
        for (let i = 0; i < 6; i++) {
          const y = 52 + i * 22;
          s += rect(60, y, range(50, 80, r), 1.8, "#5F6368", 0.9) + rect(60, y + 4.5, range(110, 170, r), 3.2, "#1A0DAB", 1.6) + lines(r, 60, y + 11, 170, 2, 4.5, 1.8, "#9AA0A6", 0.5);
        }
        s += rect(240, 52, 66, 90, "#F8F9FA", 4) + rect(246, 58, 54, 34, pick(HUES, r), 2, 'opacity=".55"') + lines(r, 246, 98, 54, 5, 6, 2, "#9AA0A6");
      }
      return s;
    },
    code(r) {
      let s = rect(0, 0, W, CH, "#1E1E1E");
      s += rect(0, 0, W, 8, "#323233") + rect(0, 8, 9, CH - 8, "#2C2C2C");
      s += rect(9, 8, 62, CH - 8, "#252526") + lines(r, 14, 15, 48, 16, 7, 2, "#8B8B8B", 0.3);
      s += rect(71, 8, W - 71, 9, "#2D2D2D") + rect(71, 8, 52, 9, "#1E1E1E") + rect(76, 11.5, 30, 2, "#CCCCCC", 1);
      const colors = ["#569CD6", "#9CDCFE", "#CE9178", "#C586C0", "#DCDCAA", "#4EC9B0", "#6A9955", "#D4D4D4"];
      const termTop = 130;
      for (let i = 0; i < 16; i++) {
        const y = 22 + i * 6.5;
        if (y > termTop - 6) break;
        s += rect(76, y, 6, 2, "#5A5A5A", 1);
        let x = 90 + Math.floor(r() * 4) * 7;
        const toks = 1 + Math.floor(r() * 4);
        for (let k = 0; k < toks; k++) { const w = range(8, 34, r); s += rect(x, y, w, 2.2, pick(colors, r), 1.1); x += w + 3; }
      }
      s += rect(71, termTop, W - 71, CH - termTop - 5, "#1E1E1E") + rect(71, termTop, W - 71, 0.6, "#3C3C3C");
      s += rect(78, termTop + 4, 26, 2, "#E7E7E7", 1) + lines(r, 78, termTop + 11, 150, 6, 6, 2, "#9CDCFE", 0.25);
      s += rect(0, CH - 5, W, 5, "#007ACC");
      return s;
    },
    chat(r, f) {
      const green = f.appId === "qq" ? "#12B7F5" : "#95EC69";
      let s = rect(0, 0, W, CH, "#F5F5F5");
      s += rect(0, 0, 14, CH, "#2E2E2E") + circ(7, 10, 3.5, "#9CA3AF") + rect(4, 22, 6, 6, "#07C160", 1.5) + rect(4, 32, 6, 6, "#6B7280", 1.5) + rect(4, 42, 6, 6, "#6B7280", 1.5);
      s += rect(14, 0, 86, CH, "#EDEDED") + rect(19, 5, 76, 8, "#E2E2E2", 2);
      for (let i = 0; i < 10; i++) {
        const y = 17 + i * 17;
        if (i === 1) s += rect(14, y - 2, 86, 17, "#D6D6D6");
        s += rect(19, y, 12, 12, pick(HUES, r), 2) + rect(35, y + 2, range(24, 40, r), 2.4, "#1F1F1F", 1.2) + rect(35, y + 7.5, range(30, 55, r), 2, "#9B9B9B", 1);
      }
      s += rect(100, 0, W - 100, 14, "#F5F5F5") + rect(108, 5, 60, 3, "#1F1F1F", 1.5) + rect(100, 14, W - 100, 0.6, "#E0E0E0");
      let y = 22;
      while (y < CH - 46) {
        const me = r() < 0.4, w = range(40, 140, r), h = r() < 0.3 ? 16 : 10;
        if (me) s += rect(W - 20 - w, y, w, h, green, 2.5) + rect(W - 16, y, 10, 10, "#6B7280", 2);
        else s += rect(106, y, 10, 10, pick(HUES, r), 2) + rect(120, y, w, h, "#FFFFFF", 2.5);
        y += h + 7;
      }
      s += rect(100, CH - 40, W - 100, 40, "#FFFFFF") + rect(100, CH - 40, W - 100, 0.6, "#E0E0E0") + lines(r, 108, CH - 34, 12, 1, 0, 3, "#9B9B9B") + rect(W - 34, CH - 12, 26, 8, "#E9E9E9", 2);
      return s;
    },
    assistant(r) {
      let s = rect(0, 0, W, CH, "#FAF9F5");
      s += rect(0, 0, 58, CH, "#F0EEE6") + rect(8, 8, 42, 7, "#E3DFD3", 3.5) + lines(r, 8, 24, 42, 14, 8, 2.2, "#8C887D", 0.4);
      s += rect(200, 16, 100, 14, "#E8E5DA", 6) + lines(r, 206, 21, 85, 1, 0, 2.4, "#3D3929");
      s += circ(84, 44, 4, "#D97757") + lines(r, 94, 42, 190, 6, 7, 2.4, "#3D3929", 0.55);
      s += rect(94, 90, 190, 36, "#1F1E1D", 3) + lines(r, 100, 96, 120, 4, 7, 2, "#E5C07B", 0.3);
      s += lines(r, 94, 134, 190, 3, 7, 2.4, "#3D3929", 0.5);
      s += rect(84, CH - 30, 210, 22, "#FFFFFF", 6, 'stroke="#E3DFD3" stroke-width="0.8"') + rect(92, CH - 22, 60, 2.4, "#A8A496", 1.2) + rect(280, CH - 15, 9, 6, "#D97757", 2);
      return s;
    },
    doc(r) {
      let s = rect(0, 0, W, CH, "#FFFFFF");
      s += rect(0, 0, W, 14, "#FFFFFF") + rect(0, 14, W, 0.6, "#E5E6EB") + rect(8, 4, 6, 6, "#3370FF", 1.5) + rect(18, 5.5, 60, 3, "#1F2329", 1.5) + rect(W - 44, 3.5, 36, 7, "#3370FF", 2);
      s += rect(0, 14.6, 64, CH - 14.6, "#F5F6F7") + lines(r, 8, 22, 46, 15, 8, 2.2, "#8F959E", 0.4);
      s += rect(96, 26, range(100, 150, r), 7, "#1F2329", 2) + rect(96, 38, 60, 2.4, "#8F959E", 1.2);
      let y = 50;
      for (let b = 0; b < 4; b++) {
        if (r() < 0.35) { s += rect(96, y, 4, 4, "#3370FF", 1) + rect(104, y + 0.8, range(60, 120, r), 2.4, "#1F2329", 1.2); y += 9; }
        s += rect(96, y, range(40, 70, r), 3.6, "#1F2329", 1.8); y += 8;
        s += lines(r, 96, y, 180, 3, 6, 2.2, "#646A73", 0.5); y += 22;
      }
      return s;
    },
    terminal(r) {
      let s = rect(0, 0, W, CH, "#0C0C0C");
      s += rect(0, 0, W, 12, "#1F1F1F") + rect(4, 2, 60, 10, "#0C0C0C", 2) + rect(9, 5.5, 34, 2.4, "#CCCCCC", 1.2);
      const cs = ["#CCCCCC", "#8B949E", "#3FB950", "#D29922", "#58A6FF"];
      for (let i = 0; i < 24; i++) {
        const y = 18 + i * 7;
        if (y > CH - 8) break;
        if (i % 6 === 0) s += rect(6, y, 22, 2.4, "#3FB950", 1.2) + rect(32, y, range(40, 110, r), 2.4, "#E6EDF3", 1.2);
        else s += rect(6, y, range(40, 260, r), 2.2, pick(cs, r), 1.1);
      }
      s += rect(6, CH - 10, 22, 2.4, "#3FB950", 1.2) + rect(32, CH - 10.5, 4, 3.5, "#E6EDF3");
      return s;
    },
    design(r) {
      let s = rect(0, 0, W, CH, "#E5E5E5");
      s += rect(0, 0, W, 12, "#2C2C2C") + rect(6, 3.5, 5, 5, "#9747FF", 1) + lines(r, 16, 5, 50, 1, 0, 2.2, "#B3B3B3");
      s += rect(0, 12, 62, CH - 12, "#FFFFFF") + lines(r, 6, 20, 46, 16, 8, 2, "#8C8C8C", 0.4);
      s += rect(W - 66, 12, 66, CH - 12, "#FFFFFF") + lines(r, W - 60, 20, 52, 12, 10, 2, "#B3B3B3", 0.5);
      const ab = [[78, 28, 80, 120], [168, 28, 78, 60], [168, 96, 78, 52]];
      ab.forEach(([x, y, w, h]) => {
        s += rect(x, y - 5, 30, 2, "#8C8C8C", 1) + rect(x, y, w, h, "#FFFFFF", 1);
        s += rect(x + 5, y + 5, w - 10, 6, pick(HUES, r), 1.5) + lines(r, x + 5, y + 16, w - 10, Math.floor(h / 12), 7, 2, "#D4D4D4");
      });
      s += rect(78, 28, 80, 120, "none", 1, 'stroke="#0D99FF" stroke-width="1"');
      return s;
    },
    video(r) {
      const hue = pick(HUES, r);
      let s = rect(0, 0, W, CH, "#FFFFFF");
      s += rect(0, 0, W, 14, "#FFFFFF") + rect(8, 4, 16, 6, "#FB7299", 2) + rect(100, 3.5, 120, 7, "#F1F2F3", 3.5);
      s += `<defs><linearGradient id="vg${r().toString(36).slice(2, 7)}" x1="0" x2="1" y1="0" y2="1"><stop offset="0" stop-color="${hue}"/><stop offset="1" stop-color="#111827"/></linearGradient></defs>`;
      const gid = s.match(/id="(vg[^"]+)"/)[1];
      s += rect(10, 20, 214, 120, `url(#${gid})`, 3) + `<polygon points="110,68 110,92 130,80" fill="#FFFFFF" opacity=".85"/>`;
      s += rect(10, 136, 214, 4, "#000000", 0, 'opacity=".35"') + rect(10, 137, 90, 2, "#FB7299", 1);
      s += rect(10, 148, 160, 4, "#18191C", 2) + lines(r, 10, 158, 120, 2, 6, 2.2, "#9499A0");
      for (let i = 0; i < 4; i++) { const y = 20 + i * 38; s += rect(232, y, 40, 26, pick(HUES, r), 2, 'opacity=".6"') + lines(r, 276, y + 2, 36, 3, 6, 2, "#61666D"); }
      return s;
    },
    files(r) {
      let s = rect(0, 0, W, CH, "#FFFFFF");
      s += rect(0, 0, W, 24, "#F3F3F3") + rect(8, 4, 50, 7, "#FFFFFF", 2) + rect(70, 15, 160, 6, "#FFFFFF", 2) + rect(0, 24, W, 0.6, "#E0E0E0");
      s += rect(0, 24.6, 64, CH - 24.6, "#F9F9F9") + lines(r, 8, 32, 48, 14, 9, 2.2, "#6B6B6B", 0.4);
      for (let i = 0; i < 18; i++) {
        const cx = 80 + (i % 6) * 38, cy = 34 + Math.floor(i / 6) * 44;
        const isFolder = r() < 0.7;
        s += isFolder ? rect(cx, cy + 3, 26, 18, "#F2C94C", 2) + rect(cx, cy, 11, 5, "#E0B23C", 1.5) : rect(cx + 5, cy, 16, 21, "#FFFFFF", 1.5, 'stroke="#C8C8C8" stroke-width=".8"') + rect(cx + 8, cy + 14, 10, 3, pick(HUES, r), 1);
        s += rect(cx, cy + 26, range(16, 28, r), 2, "#3B3B3B", 1);
      }
      return s;
    },
    sheet(r) {
      let s = rect(0, 0, W, CH, "#FFFFFF");
      s += rect(0, 0, W, 10, "#1E9E5A") + rect(0, 10, W, 18, "#F7F7F7") + lines(r, 6, 15, 260, 1, 0, 3, "#9CA3AF");
      s += rect(0, 28, W, 8, "#EFEFEF") + rect(0, 36, 14, CH - 36, "#EFEFEF");
      for (let c = 0; c < 9; c++) s += rect(14 + c * 34, 28, 0.5, CH - 28, "#D9D9D9");
      for (let row = 0; row < 19; row++) {
        const y = 36 + row * 8;
        s += rect(0, y, W, 0.5, "#E3E3E3");
        for (let c = 0; c < 9; c++) {
          if (row === 0) s += rect(17 + c * 34, y + 2.5, 22, 2.6, "#111827", 1.3);
          else if (r() < 0.75) s += rect(17 + c * 34 + (c > 1 ? 8 : 0), y + 2.8, range(10, 24, r), 2.2, "#4B5563", 1.1);
          if (row > 0 && r() < 0.05) s += rect(14 + c * 34, y, 34, 8, "#FDE68A", 0, 'opacity=".7"');
        }
      }
      return s;
    },
  };

  function thumbSVG(f) {
    const r = mulberry32(f.seed || 1);
    const kind = APPS[f.appId].kind;
    const body = (T[kind] || T.browser)(r, f);
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid slice" width="100%" height="100%" style="display:block">${body}${taskbar(r, f.appId)}</svg>`;
  }
  const urlCache = new Map();
  function thumbURL(f) {
    if (!urlCache.has(f.id)) urlCache.set(f.id, "data:image/svg+xml;charset=utf-8," + encodeURIComponent(thumbSVG(f)));
    return urlCache.get(f.id);
  }
  function appIcon(appId, px = 16) {
    const a = APPS[appId];
    // "</>" / ">_" 必须转义，否则 "</>" 会被 HTML 解析器当成空结束标签吞掉
    const g = a.glyph.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const fs = g.length > 1 ? px * 0.42 : px * 0.58;
    return `<span class="sm-appicon" title="${a.name}" style="display:inline-grid;place-items:center;flex:none;width:${px}px;height:${px}px;border-radius:${Math.round(px * 0.26)}px;background:${a.color};color:#fff;font:600 ${fs.toFixed(1)}px/1 'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;letter-spacing:-.02em">${g}</span>`;
  }

  window.SM_MOCK = {
    today: TODAY,
    todayLabel: "11 月 10 日 周二",
    stats, days, events,
    apps: APPS, appList: APP_LIST,
    frames,
    groupsByHour, hourBins, bins10, topApps,
    thumbSVG, thumbURL, appIcon,
  };
})();
