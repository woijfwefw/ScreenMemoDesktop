/**
 * 控件套件（app/src/ui）的静态渲染（node 环境，renderToStaticMarkup）：DOM 结构、ARIA、旧布局钩子类名；
 * 以及 NumField 的按键 / 失焦逻辑（Esc 回滚不提交 —— 原来那份实现按 Esc 反而会保存）。
 * 打开状态要靠 portal 和 effect，静态渲染不出来；那部分逻辑在 listNav / floating / layers 的测试里，
 * Dialog / Lightbox 真的挂载起来的行为（showModal、焦点归还、浮层栈）在 dialog.runtime.test.ts 里。
 */
import { describe, expect, it, vi } from "vitest";

// i18n 在模块加载时读 localStorage（node 环境里没有）：先打桩再动态导入
const store = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => void store.set(key, String(value)),
  removeItem: (key: string) => void store.delete(key),
});
store.set("sm_lang", "zh");

const { createElement: h } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { Button } = await import("./Button");
const { IconButton } = await import("./IconButton");
const { Select } = await import("./Select");
const { Switch } = await import("./Switch");
const { Checkbox } = await import("./Checkbox");
const { RadioGroup, Radio } = await import("./Radio");
const { NumField, createNumFieldEditor } = await import("./NumField");
const { Spinner } = await import("./Spinner");
const { Dialog, Lightbox } = await import("./Dialog");
const { Popover, PopoverTrigger, PopoverContent } = await import("./Popover");
const { UI_EN } = await import("./strings");

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el);
const count = (s: string, needle: string) => s.split(needle).length - 1;

describe("Button", () => {
  it("默认 type=button、.btn.ui-btn、secondary / md", () => {
    const out = html(h(Button, null, "保存"));
    expect(out).toContain('type="button"');
    expect(out).toContain('class="btn ui-btn"');
    expect(out).toContain('data-variant="secondary"');
    expect(out).toContain('data-size="md"');
    expect(out).toContain(">保存</button>");
  });

  it("type 可覆盖；variant / size / className 落到根元素上", () => {
    const out = html(h(Button, { type: "submit", variant: "danger", size: "sm", className: "ap-x" }, "删除"));
    expect(out).toContain('type="submit"');
    expect(out).toContain('class="btn ui-btn ap-x"');
    expect(out).toContain('data-variant="danger"');
    expect(out).toContain('data-size="sm"');
  });
});

describe("IconButton", () => {
  it("名字在 aria-label 上，不写 title（提示由 Tooltip 出，不出两个）", () => {
    const out = html(h(IconButton, { label: "复制", icon: h("svg", null) }));
    expect(out).toContain('aria-label="复制"');
    expect(out).not.toContain("title=");
    expect(out).toContain('type="button"');
    expect(out).toContain('class="ui-iconbtn"');
    expect(out).toContain('data-size="md"');
    expect(out).toContain('data-variant="ghost"');
    // 静态渲染时提示还没挂（挂载后才进 layerHost）：不能留一个指向不存在元素的 aria-describedby
    expect(out).not.toContain("aria-describedby");
  });

  it("round / pressed / tooltip=false", () => {
    const out = html(h(IconButton, { label: "置顶", icon: null, round: true, pressed: true, tooltip: false, size: "lg", variant: "solid" }));
    expect(out).toContain("data-round");
    expect(out).toContain('aria-pressed="true"');
    expect(out).toContain('data-size="lg"');
    expect(out).toContain('data-variant="solid"');
  });
});

describe("Select（收起）", () => {
  const options = [
    { value: "a", label: "本地" },
    { value: "b", label: "云端" },
  ];

  it("触发器是 role=combobox 的按钮，收起时没有 aria-controls；外层 .cs 布局钩子", () => {
    const out = html(h(Select, { value: "b", options, onChange: () => {}, ariaLabel: "存储位置" }));
    expect(out).toMatch(/^<span class="cs ui-select" data-size="md">/);
    expect(out).toContain('role="combobox"');
    expect(out).toContain('aria-haspopup="listbox"');
    expect(out).toContain('aria-expanded="false"');
    expect(out).not.toContain("aria-controls");
    expect(out).not.toContain("aria-activedescendant");
    expect(out).toContain('aria-label="存储位置"');
    expect(out).toContain('type="button"');
    expect(out).toContain(">云端</span>");
    expect(out).not.toContain('role="listbox"');
  });

  it("值不在 options 里：显示 placeholder，没有就显示原始值（标成占位样式）", () => {
    const raw = html(h(Select, { value: "37", options, onChange: () => {}, ariaLabel: "间隔" }));
    expect(raw).toContain('data-placeholder="">37</span>');
    const ph = html(h(Select, { value: "", options, onChange: () => {}, ariaLabel: "间隔", placeholder: "未选择" }));
    expect(ph).toContain(">未选择</span>");
  });

  it("labelledBy / describedBy / id / disabled / className / size", () => {
    const out = html(
      h(Select, {
        value: "a",
        options,
        onChange: () => {},
        labelledBy: "lbl",
        describedBy: "hint",
        id: "trg",
        disabled: true,
        className: "history-select",
        size: "sm",
      }),
    );
    expect(out).toContain('aria-labelledby="lbl"');
    expect(out).not.toContain("aria-label=");
    expect(out).toContain('aria-describedby="hint"');
    expect(out).toContain('id="trg"');
    expect(out).toContain('disabled=""');
    expect(out).toContain('class="cs ui-select history-select"');
    expect(out).toContain('data-size="sm"');
  });
});

describe("Switch", () => {
  it(".sw 外层带 title；按钮 role=switch + aria-checked；没给 ariaLabel 时用 title；静态渲染不带 data-ready", () => {
    const out = html(h(Switch, { checked: true, onChange: () => {}, title: "启用服务" }));
    expect(out).toMatch(/^<span class="sw" title="启用服务">/);
    expect(out).toContain('role="switch"');
    expect(out).toContain('aria-checked="true"');
    expect(out).toContain('aria-label="启用服务"');
    expect(out).not.toContain("data-ready");
    expect(out).toContain('data-size="md"');
  });

  it("ariaLabel 优先；labelledBy 时不再写 aria-label；size / disabled / className", () => {
    const a = html(h(Switch, { checked: false, onChange: () => {}, ariaLabel: "录制", title: "提示", size: "sm", disabled: true, className: "x" }));
    expect(a).toContain('aria-label="录制"');
    expect(a).toContain('aria-checked="false"');
    expect(a).toContain('data-size="sm"');
    expect(a).toContain('disabled=""');
    expect(a).toContain('class="sw x"');
    const b = html(h(Switch, { checked: false, onChange: () => {}, labelledBy: "row-t", title: "提示" }));
    expect(b).toContain('aria-labelledby="row-t"');
    expect(b).not.toContain("aria-label=");
  });
});

describe("Checkbox", () => {
  it("原生 checkbox，外层 .ui-checkbox；不传 label 时不包 <label>", () => {
    const out = html(h(Checkbox, { checked: true, onCheckedChange: () => {}, "aria-label": "工具 A", className: "set-app-check" }));
    expect(out).toMatch(/^<span class="ui-checkbox set-app-check">/);
    expect(out).toContain('type="checkbox"');
    expect(out).toContain('class="ui-checkbox-input"');
    expect(out).toContain('checked=""');
    expect(out).toContain('aria-label="工具 A"');
    expect(out).not.toContain("<label");
    expect(out).toContain('aria-hidden="true"');
  });

  it("传 label：恰好一个 <label>，className 挂在 label 上", () => {
    const out = html(h(Checkbox, { checked: false, onCheckedChange: () => {}, label: "我已了解", className: "set-bw-check" }));
    expect(count(out, "<label")).toBe(1);
    expect(out).toMatch(/^<label class="ui-check-row set-bw-check"><span class="ui-checkbox">/);
    expect(out).toContain('<span class="ui-check-text">我已了解</span>');
    expect(out).not.toContain("checked=");
  });

  it("mixed 渲染成未勾选（indeterminate 在挂载后由 effect 设上）", () => {
    const out = html(h(Checkbox, { checked: "mixed", onCheckedChange: () => {} }));
    expect(out).not.toContain("checked=");
  });
});

describe("RadioGroup / Radio", () => {
  it("role=radiogroup 带名字；同组共用一个 name；恰好一个选中", () => {
    const out = html(
      h(RadioGroup, {
        value: "b",
        onValueChange: () => {},
        ariaLabel: "范围",
        className: "dy-modal-opts",
        children: [
          h("label", { key: "a" }, h(Radio, { value: "a" }), "A"),
          h("label", { key: "b" }, h(Radio, { value: "b" }), "B"),
          h("label", { key: "c" }, h(Radio, { value: "c", disabled: true }), "C"),
        ],
      }),
    );
    expect(out).toMatch(/^<div role="radiogroup" class="ui-radiogroup dy-modal-opts" aria-label="范围">/);
    const names = [...out.matchAll(/name="([^"]+)"/g)].map((m) => m[1]);
    expect(names).toHaveLength(3);
    expect(new Set(names).size).toBe(1);
    expect(count(out, 'checked=""')).toBe(1);
    expect(out).toMatch(/<input[^>]*checked=""[^>]*value="b"/);
    expect(count(out, 'disabled=""')).toBe(1);
    expect(count(out, 'type="radio"')).toBe(3);
  });

  it("组禁用时每个 radio 都禁用；name 可指定", () => {
    const out = html(
      h(RadioGroup, {
        value: "a",
        onValueChange: () => {},
        labelledBy: "t",
        disabled: true,
        name: "scope",
        children: [h(Radio, { key: "a", value: "a" }), h(Radio, { key: "b", value: "b" })],
      }),
    );
    expect(out).toContain('aria-labelledby="t"');
    expect(out).toContain('aria-disabled="true"');
    expect(count(out, 'name="scope"')).toBe(2);
    expect(count(out, 'disabled=""')).toBe(2);
  });
});

describe("NumField", () => {
  it(".num-field 外层、type=number、右对齐、单位 .num-field-suffix", () => {
    const out = html(h(NumField, { value: 200, onCommit: () => {}, clamp: (n: number) => n, suffix: "KB", ariaLabel: "目标大小", className: "ap-kb", min: 50 }));
    expect(out).toMatch(/^<span class="ui-field num-field ap-kb" data-size="md" data-align="end">/);
    expect(out).toContain('type="number"');
    expect(out).toContain('inputMode="numeric"');
    expect(out).toContain('aria-label="目标大小"');
    expect(out).toContain('value="200"');
    expect(out).toContain('min="50"');
    expect(out).toContain('<span class="ui-field-suffix num-field-suffix">KB</span>');
  });

  it("没有单位时不渲染后缀", () => {
    expect(html(h(NumField, { value: 1, onCommit: () => {}, clamp: (n: number) => n, ariaLabel: "x" }))).not.toContain("suffix");
  });
});

describe("NumField 的按键 / 失焦逻辑", () => {
  /** 模拟 <input>：blur() 像浏览器一样同步触发失焦处理，并把框里当时的文字交过去 */
  function harness(value: number, clamp = (n: number) => Math.min(100, Math.max(1, Math.round(n || 1)))) {
    const onCommit = vi.fn();
    const drafts: string[] = [];
    const editor = createNumFieldEditor({ get: () => ({ value, clamp, onCommit }), setDraft: (d) => void drafts.push(d) });
    const input = { value: String(value), blur: () => editor.blur(input.value) };
    return { editor, input, onCommit, drafts };
  }

  it("Esc：回滚到原值、失焦，不提交（失焦那一刻框里还是刚敲的字）", () => {
    const { editor, input, onCommit, drafts } = harness(30);
    input.value = "75";
    editor.keyDown("Escape", input);
    expect(onCommit).not.toHaveBeenCalled();
    expect(drafts.at(-1)).toBe("30");
    // 之后正常失焦又会提交
    input.value = "40";
    input.blur();
    expect(onCommit).toHaveBeenCalledWith(40);
  });

  it("Enter：失焦并提交夹紧后的值", () => {
    const { editor, input, onCommit, drafts } = harness(30);
    input.value = "500";
    editor.keyDown("Enter", input);
    expect(onCommit).toHaveBeenCalledWith(100);
    expect(drafts.at(-1)).toBe("100");
  });

  it("失焦时值没变（夹紧后等于原值）不调 onCommit；其他键不处理", () => {
    const { editor, input, onCommit, drafts } = harness(1);
    input.value = "-5";
    input.blur();
    expect(onCommit).not.toHaveBeenCalled();
    expect(drafts.at(-1)).toBe("1");
    editor.keyDown("a", input);
    expect(onCommit).not.toHaveBeenCalled();
  });
});

describe("NumField 卸载时补提交（父组件在 React 提交阶段卸掉它，onBlur 收不到）", () => {
  function harness(value: number, clamp = (n: number) => Math.min(100, Math.max(1, Math.round(n || 1)))) {
    const onCommit = vi.fn();
    const drafts: string[] = [];
    const editor = createNumFieldEditor({ get: () => ({ value, clamp, onCommit }), setDraft: (d) => void drafts.push(d) });
    /** type = 用户在框里敲字（onChange） */
    const input = {
      value: String(value),
      type(raw: string) {
        input.value = raw;
        editor.change(raw);
      },
      blur: () => editor.blur(input.value),
    };
    return { editor, input, onCommit, drafts };
  }

  it("敲了字、还没失焦就被卸掉（比如弹层里输入时按 Ctrl+K 切走页面）：卸载时按框里的字提交，夹紧", () => {
    const { editor, input, onCommit } = harness(10);
    input.type("15");
    editor.unmount(input.value);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith(15);

    const big = harness(10);
    big.input.type("500");
    big.editor.unmount(big.input.value);
    expect(big.onCommit).toHaveBeenCalledWith(100);
  });

  it("已经失焦提交过（弹层自己收起时先 blur）：卸载时不再提交第二遍", () => {
    const { editor, input, onCommit } = harness(10);
    input.type("15");
    input.blur();
    expect(onCommit).toHaveBeenCalledTimes(1);
    // 父组件还没重渲染，get().value 仍是 10，框里还是 "15"
    editor.unmount(input.value);
    expect(onCommit).toHaveBeenCalledTimes(1);
  });

  it("Esc 回滚后卸载：不提交", () => {
    const { editor, input, onCommit } = harness(10);
    input.type("15");
    editor.keyDown("Escape", input);
    editor.unmount(input.value);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("Esc 的 blur 被吞掉（回滚标记还在）时卸载：也不提交", () => {
    const { editor, input, onCommit } = harness(10);
    input.type("15");
    editor.keyDown("Escape", { blur: () => {} });
    editor.unmount(input.value);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("没改过 / 改回了原值：卸载时不提交，也不再写草稿", () => {
    const untouched = harness(10);
    untouched.editor.unmount(untouched.input.value);
    expect(untouched.onCommit).not.toHaveBeenCalled();

    const same = harness(10);
    same.input.type("12");
    same.input.type("10");
    const before = same.drafts.length;
    same.editor.unmount(same.input.value);
    expect(same.onCommit).not.toHaveBeenCalled();
    expect(same.drafts.length).toBe(before);
  });
});

describe("Spinner", () => {
  it("没有 label：对读屏隐藏；有 label：role=status + 名字", () => {
    const quiet = html(h(Spinner, { size: 11 }));
    expect(quiet).toContain('aria-hidden="true"');
    expect(quiet).not.toContain("role=");
    expect(quiet).toContain("--spin-size:11px");
    const loud = html(h(Spinner, { label: "正在生成" }));
    expect(loud).toContain('role="status"');
    expect(loud).toContain('aria-label="正在生成"');
    expect(loud).not.toContain("aria-hidden");
  });
});

describe("Dialog / Lightbox", () => {
  it("open=false 什么都不渲染", () => {
    expect(html(h(Dialog, { open: false, onClose: () => {}, ariaLabel: "x", children: "内容" }))).toBe("");
    expect(html(h(Lightbox, { open: false, onClose: () => {}, src: "a.png", alt: "图" }))).toBe("");
  });
});

describe("Popover", () => {
  it("触发器补上 aria-haspopup=dialog / aria-expanded=false / data-state，收起时没有 aria-controls，面板不渲染", () => {
    const out = html(
      h(Popover, {
        open: false,
        onOpenChange: () => {},
        children: [
          h(PopoverTrigger, { key: "t", children: h("button", { type: "button", className: "ap-winmore" }, "3 个窗口") }),
          h(PopoverContent, { key: "c", ariaLabel: "常用窗口", children: "列表" }),
        ],
      }),
    );
    expect(out).toContain('aria-haspopup="dialog"');
    expect(out).toContain('aria-expanded="false"');
    expect(out).toContain('data-state="closed"');
    expect(out).not.toContain("aria-controls");
    expect(out).not.toContain("列表");
    expect(out).toContain('class="ap-winmore"');
  });
});

describe("套件文案", () => {
  it("套件里用到的中文都有英文", () => {
    expect(UI_EN["关闭"]).toBe("Close");
    expect(UI_EN["图片预览"]).toBe("Image preview");
  });
});
