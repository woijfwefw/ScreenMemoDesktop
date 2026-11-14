/**
 * 模型服务商目录（设置 → AI → 新增服务 的卡片墙）。
 *
 * - Preset 是 ProviderEntry.provider 的取值；Card 是选择器里的一张卡，
 *   「自定义 OpenAI 兼容」「自定义 Anthropic 兼容」两张卡都落到 provider = "custom"，靠 protocol 区分。
 * - 地区不落盘：按清理后的 baseUrl 与 regions[].baseUrl 比对得出。
 * - 只有 logo 文件在 public/ai-icons 里的才用图片，其余用 1–3 个字的字标。
 * 纯数据 + 纯函数，不引 React、不发请求（单测见 provider.test.ts / endpoint.test.ts）。
 */

export type AiProtocol = "openai" | "openai-compatible" | "anthropic" | "google" | "cli";
export type PresetGroup = "common" | "cn" | "global" | "relay" | "local";
export type Region = { id: string; name: string; baseUrl: string; keysUrl?: string };

export type Preset = {
  /** ProviderEntry.provider */
  id: string;
  name: string;
  caption: string;
  /** 只参与搜索的别名（中英文、旧称） */
  aliases: string;
  group: PresetGroup;
  protocol: AiProtocol;
  /** 默认地址（有 regions 时 = regions[0].baseUrl）；CLI 为空（baseUrl 存可执行文件路径） */
  baseUrl: string;
  regions?: Region[];
  keysUrl?: string;
  /** 本地服务 / 自定义网关可以不填密钥 */
  keyOptional?: boolean;
  /** 本机运行：选中即自动获取，连接被拒绝时说「未启动」 */
  local?: boolean;
  /** 列表接口的额外查询串（硅基流动只取对话模型） */
  listQuery?: string;
  /** models.dev 的 provider id，元数据匹配时优先 */
  modelsDevId?: string;
  /** public/ai-icons 下的文件 */
  logo?: string;
  /** 单色 SVG：用 mask + currentColor 画，深色主题不发黑 */
  logoMono?: boolean;
  monogram?: string;
  /** 本机 CLI 的类型。CLI 的模型不在这里写：一律从 CLI 自己拉（cli_models） */
  cliKind?: "claude" | "codex";
};

export type PresetCard = {
  cardId: string;
  preset: Preset;
  /** 只有 custom 的两张卡带协议 */
  protocol?: "openai-compatible" | "anthropic";
  name: string;
  caption: string;
};

export const GROUPS: { id: PresetGroup; name: string; hint: string }[] = [
  { id: "common", name: "常用", hint: "兼容接口与本机命令行工具" },
  { id: "cn", name: "国内模型", hint: "国内厂商的官方接口" },
  { id: "global", name: "国际模型", hint: "海外厂商与云平台的官方接口" },
  { id: "relay", name: "聚合平台", hint: "一个密钥调用多家模型" },
  { id: "local", name: "本地运行", hint: "本机运行的模型服务，可以不填密钥" },
];

type PresetInit = Omit<Preset, "baseUrl" | "aliases"> & {
  baseUrl?: string;
  aliases?: string;
};

function preset(init: PresetInit): Preset {
  const baseUrl = init.baseUrl ?? init.regions?.[0]?.baseUrl ?? "";
  return {
    ...init,
    aliases: init.aliases ?? "",
    baseUrl,
  };
}

export const PRESETS: Preset[] = [
  /* —— 常用 —— */
  preset({
    id: "custom",
    name: "自定义 OpenAI 兼容",
    caption: "任意 /chat/completions 接口",
    aliases: "自定义 custom openai compatible 网关 gateway 中转 one-api new-api 兼容",
    group: "common",
    protocol: "openai-compatible",
    baseUrl: "",
    keyOptional: true,
    monogram: "{}",
  }),
  preset({
    id: "claude-cli",
    name: "Claude Code CLI",
    caption: "本机命令行 · 用它自己的登录",
    aliases: "Anthropic 本机 claude code cli 命令行",
    group: "common",
    protocol: "cli",
    baseUrl: "",
    cliKind: "claude",
    logo: "claude-color.svg",
  }),
  preset({
    id: "codex-cli",
    name: "Codex CLI",
    caption: "本机命令行 · 用 ChatGPT 登录",
    aliases: "OpenAI codex cli 本机 命令行 ChatGPT",
    group: "common",
    protocol: "cli",
    baseUrl: "",
    cliKind: "codex",
    logo: "openai.svg",
    logoMono: true,
  }),

  /* —— 国内模型 —— */
  preset({
    id: "deepseek",
    name: "DeepSeek",
    caption: "DeepSeek 官方接口",
    aliases: "深度求索 deepseek",
    group: "cn",
    protocol: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1",
    keysUrl: "https://platform.deepseek.com/api_keys",
    modelsDevId: "deepseek",
    logo: "deepseek-color.svg",
  }),
  preset({
    id: "moonshot",
    name: "Kimi",
    caption: "月之暗面 · 国内 / 国际",
    aliases: "moonshot 月之暗面 kimi code",
    group: "cn",
    protocol: "openai-compatible",
    regions: [
      { id: "cn", name: "国内", baseUrl: "https://api.moonshot.cn/v1" },
      { id: "intl", name: "国际", baseUrl: "https://api.moonshot.ai/v1", keysUrl: "https://platform.moonshot.ai/console/api-keys" },
      { id: "code-cn", name: "Kimi Code 会员 · 国内", baseUrl: "https://api.kimi.com/coding/v1", keysUrl: "https://www.kimi.com/code/console" },
    ],
    keysUrl: "https://platform.moonshot.cn/console/api-keys",
    modelsDevId: "moonshotai-cn",
    logo: "kimi-color.svg",
  }),
  preset({
    id: "qwen",
    name: "通义千问",
    caption: "阿里云百炼 · 国内 / 国际",
    aliases: "通义 千问 阿里 百炼 DashScope qwen alibaba aliyun",
    group: "cn",
    protocol: "openai-compatible",
    regions: [
      { id: "cn", name: "国内", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1" },
      {
        id: "intl",
        name: "国际",
        baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
        keysUrl: "https://modelstudio.console.alibabacloud.com/?tab=playground#/api-key",
      },
    ],
    keysUrl: "https://bailian.console.aliyun.com/?tab=model#/api-key",
    modelsDevId: "alibaba-cn",
    logo: "qwen-color.svg",
  }),
  preset({
    id: "zhipu",
    name: "智谱 GLM",
    caption: "智谱开放平台 · 含 Z.ai 国际",
    aliases: "智谱 GLM ChatGLM Z.ai zhipu bigmodel",
    group: "cn",
    protocol: "openai-compatible",
    regions: [
      { id: "api", name: "按量付费", baseUrl: "https://open.bigmodel.cn/api/paas/v4" },
      { id: "coding", name: "GLM Coding Plan", baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4" },
      { id: "zai", name: "Z.ai 国际", baseUrl: "https://api.z.ai/api/paas/v4", keysUrl: "https://z.ai/manage-apikey/apikey-list" },
      {
        id: "zai-coding",
        name: "Z.ai Coding Plan",
        baseUrl: "https://api.z.ai/api/coding/paas/v4",
        keysUrl: "https://z.ai/manage-apikey/apikey-list",
      },
    ],
    keysUrl: "https://open.bigmodel.cn/usercenter/proj-mgmt/apikeys",
    modelsDevId: "zhipuai",
    logo: "zhipu-color.svg",
  }),
  preset({
    id: "doubao",
    name: "豆包",
    caption: "火山方舟",
    aliases: "字节 火山 方舟 Volcengine Ark doubao bytedance",
    group: "cn",
    protocol: "openai-compatible",
    baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    keysUrl: "https://ark.volcengine.com/region:cn-beijing/apikey",
    modelsDevId: "volcengine",
    logo: "bytedance-color.svg",
  }),
  preset({
    id: "minimax",
    name: "MiniMax",
    caption: "MiniMax 开放平台 · 国内 / 国际",
    aliases: "minimax 海螺",
    group: "cn",
    protocol: "openai-compatible",
    regions: [
      { id: "cn", name: "国内", baseUrl: "https://api.minimaxi.com/v1" },
      {
        id: "intl",
        name: "国际",
        baseUrl: "https://api.minimax.io/v1",
        keysUrl: "https://platform.minimax.io/user-center/basic-information/interface-key",
      },
    ],
    keysUrl: "https://platform.minimaxi.com/user-center/basic-information/interface-key",
    modelsDevId: "minimax-cn",
    logo: "minimax-color.svg",
  }),
  preset({
    id: "stepfun",
    name: "阶跃星辰",
    caption: "StepFun 开放平台",
    aliases: "阶跃 StepFun step",
    group: "cn",
    protocol: "openai-compatible",
    regions: [
      { id: "cn", name: "国内", baseUrl: "https://api.stepfun.com/v1" },
      { id: "intl", name: "国际", baseUrl: "https://api.stepfun.ai/v1", keysUrl: "https://platform.stepfun.ai/interface-key" },
    ],
    keysUrl: "https://platform.stepfun.com/interface-key",
    monogram: "阶",
  }),
  preset({
    id: "qianfan",
    name: "百度千帆",
    caption: "百度智能云 · 文心等模型",
    aliases: "百度 文心 ERNIE qianfan baidu",
    group: "cn",
    protocol: "openai-compatible",
    baseUrl: "https://qianfan.baidubce.com/v2",
    keysUrl: "https://console.bce.baidu.com/iam/#/iam/apikey/list",
    logo: "wenxin-color.svg",
  }),
  preset({
    id: "tencent",
    name: "腾讯云 TokenHub",
    caption: "腾讯云 · 混元等模型",
    aliases: "腾讯 混元 Hunyuan tencent tokenhub",
    group: "cn",
    protocol: "openai-compatible",
    regions: [
      { id: "cn", name: "国内", baseUrl: "https://tokenhub.tencentmaas.com/v1" },
      {
        id: "intl",
        name: "国际",
        baseUrl: "https://tokenhub-intl.tencentmaas.com/v1",
        keysUrl: "https://console.tencentcloud.com/tokenhub/apikey",
      },
    ],
    keysUrl: "https://console.cloud.tencent.com/tokenhub/apikey",
    modelsDevId: "tencent-tokenhub",
    logo: "hunyuan-color.svg",
  }),
  preset({
    id: "xiaomi",
    name: "小米 MiMo",
    caption: "小米 MiMo 开放平台",
    aliases: "小米 MiMo Xiaomi",
    group: "cn",
    protocol: "openai-compatible",
    baseUrl: "https://api.xiaomimimo.com/v1",
    keysUrl: "https://platform.xiaomimimo.com",
    monogram: "Mi",
  }),

  /* —— 国际模型 —— */
  preset({
    id: "openai",
    name: "OpenAI",
    caption: "OpenAI 官方接口",
    aliases: "openai gpt chatgpt",
    group: "global",
    protocol: "openai",
    baseUrl: "https://api.openai.com/v1",
    keysUrl: "https://platform.openai.com/api-keys",
    modelsDevId: "openai",
    logo: "openai.svg",
    logoMono: true,
  }),
  preset({
    id: "claude",
    name: "Claude",
    caption: "Anthropic 官方接口",
    aliases: "Anthropic claude",
    group: "global",
    protocol: "anthropic",
    baseUrl: "https://api.anthropic.com",
    keysUrl: "https://console.anthropic.com/settings/keys",
    modelsDevId: "anthropic",
    logo: "claude-color.svg",
  }),
  preset({
    id: "gemini",
    name: "Gemini",
    caption: "Google AI Studio",
    aliases: "谷歌 Google gemini ai studio",
    group: "global",
    protocol: "google",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    keysUrl: "https://aistudio.google.com/apikey",
    modelsDevId: "google",
    logo: "gemini-color.svg",
  }),
  preset({
    id: "xai",
    name: "xAI Grok",
    caption: "Grok 系列模型",
    aliases: "xai grok x.ai",
    group: "global",
    protocol: "openai-compatible",
    baseUrl: "https://api.x.ai/v1",
    keysUrl: "https://console.x.ai",
    modelsDevId: "xai",
    logo: "grok.svg",
    logoMono: true,
  }),
  preset({
    id: "mistral",
    name: "Mistral",
    caption: "Mistral 官方接口",
    aliases: "mistral",
    group: "global",
    protocol: "openai-compatible",
    baseUrl: "https://api.mistral.ai/v1",
    keysUrl: "https://console.mistral.ai/api-keys",
    modelsDevId: "mistral",
    logo: "mistral-color.svg",
  }),
  preset({
    id: "groq",
    name: "Groq",
    caption: "高速推理 · 开源模型",
    aliases: "groq",
    group: "global",
    protocol: "openai-compatible",
    baseUrl: "https://api.groq.com/openai/v1",
    keysUrl: "https://console.groq.com/keys",
    modelsDevId: "groq",
    logo: "groq.svg",
    logoMono: true,
  }),

  /* —— 聚合平台 —— */
  preset({
    id: "siliconflow",
    name: "硅基流动",
    caption: "SiliconCloud · 国内 / 国际",
    aliases: "硅基 SiliconFlow SiliconCloud",
    group: "relay",
    protocol: "openai-compatible",
    regions: [
      { id: "cn", name: "国内", baseUrl: "https://api.siliconflow.cn/v1" },
      { id: "intl", name: "国际", baseUrl: "https://api.siliconflow.com/v1", keysUrl: "https://cloud.siliconflow.com/account/ak" },
    ],
    keysUrl: "https://cloud.siliconflow.cn/account/ak",
    listQuery: "?type=text&sub_type=chat",
    modelsDevId: "siliconflow-cn",
    logo: "siliconcloud-color.svg",
  }),
  preset({
    id: "openrouter",
    name: "OpenRouter",
    caption: "多模型聚合服务",
    aliases: "openrouter",
    group: "relay",
    protocol: "openai-compatible",
    baseUrl: "https://openrouter.ai/api/v1",
    keysUrl: "https://openrouter.ai/keys",
    modelsDevId: "openrouter",
    logo: "openrouter.svg",
    logoMono: true,
  }),
  preset({
    id: "modelscope",
    name: "魔搭 ModelScope",
    caption: "魔搭 API-Inference",
    aliases: "魔搭 阿里 modelscope",
    group: "relay",
    protocol: "openai-compatible",
    baseUrl: "https://api-inference.modelscope.cn/v1",
    keysUrl: "https://modelscope.cn/my/myaccesstoken",
    monogram: "魔",
  }),
  preset({
    id: "together",
    name: "Together AI",
    caption: "开源模型托管",
    aliases: "together",
    group: "relay",
    protocol: "openai-compatible",
    baseUrl: "https://api.together.xyz/v1",
    keysUrl: "https://api.together.ai/settings/api-keys",
    modelsDevId: "togetherai",
    logo: "together-color.svg",
  }),
  preset({
    id: "fireworks",
    name: "Fireworks",
    caption: "开源模型托管",
    aliases: "fireworks",
    group: "relay",
    protocol: "openai-compatible",
    baseUrl: "https://api.fireworks.ai/inference/v1",
    keysUrl: "https://app.fireworks.ai/settings/users/api-keys",
    modelsDevId: "fireworks-ai",
    monogram: "F",
  }),
  preset({
    id: "nvidia",
    name: "NVIDIA NIM",
    caption: "英伟达模型服务",
    aliases: "英伟达 nvidia nim",
    group: "relay",
    protocol: "openai-compatible",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    keysUrl: "https://build.nvidia.com/settings/api-keys",
    modelsDevId: "nvidia",
    monogram: "N",
  }),
  preset({
    id: "aihubmix",
    name: "AiHubMix",
    caption: "一个密钥用多家模型",
    aliases: "aihubmix",
    group: "relay",
    protocol: "openai-compatible",
    baseUrl: "https://aihubmix.com/v1",
    keysUrl: "https://console.aihubmix.com/token",
    monogram: "A",
  }),
  preset({
    id: "302ai",
    name: "302.AI",
    caption: "多模型聚合服务",
    aliases: "302 302ai",
    group: "relay",
    protocol: "openai-compatible",
    baseUrl: "https://api.302.ai/v1",
    keysUrl: "https://302.ai/api-keys/list",
    monogram: "302",
  }),

  /* —— 本地运行 —— */
  preset({
    id: "ollama",
    name: "Ollama",
    caption: "本地模型 · 默认端口 11434",
    aliases: "ollama 本地 local",
    group: "local",
    protocol: "openai-compatible",
    baseUrl: "http://127.0.0.1:11434/v1",
    keyOptional: true,
    local: true,
    logo: "ollama.svg",
    logoMono: true,
  }),
  preset({
    id: "lmstudio",
    name: "LM Studio",
    caption: "本地模型 · 默认端口 1234",
    aliases: "lm studio lmstudio 本地 local",
    group: "local",
    protocol: "openai-compatible",
    baseUrl: "http://127.0.0.1:1234/v1",
    keyOptional: true,
    local: true,
    monogram: "LM",
  }),
];

const BY_ID = new Map(PRESETS.map((p) => [p.id, p]));
const CUSTOM = BY_ID.get("custom")!;

/** 未知类型（更新的版本写进来的、手改的）一律当自定义 OpenAI 兼容处理 */
export const presetOf = (id: string): Preset => BY_ID.get(id) ?? CUSTOM;
export const hasPreset = (id: string) => BY_ID.has(id);

/** 本地 CLI 类型（走子进程而非 HTTP） */
export const isCliProviderType = (id: string) => id === "claude-cli" || id === "codex-cli";

/** 有效协议：CLI → cli；custom 看 entry.protocol；其余看预设 */
export function protocolOf(entry: { provider: string; protocol?: string }): AiProtocol {
  if (isCliProviderType(entry.provider)) return "cli";
  if (entry.provider === "custom" || !BY_ID.has(entry.provider)) {
    return entry.protocol === "anthropic" ? "anthropic" : "openai-compatible";
  }
  return presetOf(entry.provider).protocol;
}

/** 选择器卡片：custom 拆成两张，其余一预设一张。顺序 = 分组顺序 + 预设顺序 */
export const PRESET_CARDS: PresetCard[] = (() => {
  const cards: PresetCard[] = [];
  for (const p of PRESETS) {
    if (p.id === "custom") {
      cards.push({ cardId: "custom", preset: p, protocol: "openai-compatible", name: p.name, caption: p.caption });
      cards.push({
        cardId: "custom-anthropic",
        preset: p,
        protocol: "anthropic",
        name: "自定义 Anthropic 兼容",
        caption: "Claude Messages 协议网关",
      });
    } else {
      cards.push({ cardId: p.id, preset: p, name: p.name, caption: p.caption });
    }
  }
  const order = new Map(GROUPS.map((g, i) => [g.id, i]));
  return cards
    .map((card, index) => ({ card, index }))
    .sort((a, b) => order.get(a.card.preset.group)! - order.get(b.card.preset.group)! || a.index - b.index)
    .map((x) => x.card);
})();

/** 已保存的服务对应哪张卡 */
export function cardOf(entry: { provider: string; protocol?: string }): PresetCard {
  if (entry.provider === "custom" || !BY_ID.has(entry.provider)) {
    const id = entry.protocol === "anthropic" ? "custom-anthropic" : "custom";
    return PRESET_CARDS.find((c) => c.cardId === id)!;
  }
  return PRESET_CARDS.find((c) => c.cardId === entry.provider)!;
}

const tidy = (url: string) =>
  url
    .trim()
    .replace(/[?#].*$/, "")
    .replace(/\/+$/, "")
    .toLowerCase();

/** 当前地址落在哪个地区；匹配不上（自定义地址）返回 null */
export function regionOf(entry: { provider: string; baseUrl: string }): Region | null {
  const p = presetOf(entry.provider);
  if (!p.regions) return null;
  const want = tidy(entry.baseUrl || p.baseUrl);
  return p.regions.find((r) => tidy(r.baseUrl) === want) ?? null;
}

/** 「获取 API 密钥」链接：优先地区自己的控制台 */
export function keysUrlOf(entry: { provider: string; baseUrl: string }): string | undefined {
  return regionOf(entry)?.keysUrl ?? presetOf(entry.provider).keysUrl;
}

/** 搜索用文本：名称 + 说明 + 别名 + id（调用方转小写比较） */
export function presetSearchText(card: PresetCard): string {
  return [card.name, card.caption, card.preset.aliases, card.preset.id, card.cardId].join(" ");
}

/** 首屏「常用服务商」六张 */
export const POPULAR_CARD_IDS = ["deepseek", "qwen", "siliconflow", "openai", "moonshot", "ollama"];
