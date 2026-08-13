type LogoInfo = {
  file: string;
  label: string;
  monochrome?: boolean;
};

const logo = (file: string, label: string, monochrome = false): LogoInfo => ({ file, label, monochrome });

/**
 * 与安卓端 ModelIconUtils 保持一致：优先根据实际模型名识别，模型名无法识别时再看提供商。
 * 图标全部来自本地 assets；models.dev 只提供模型元数据，不负责返回 Logo。
 */
export function resolveAiProviderLogo(provider?: string | null, model?: string | null): LogoInfo {
  const identify = (raw: string): LogoInfo | null => {
    const value = raw.trim().toLowerCase();
    if (!value) return null;

    if (/gemini/.test(value)) return logo("gemini-color.svg", "Google Gemini");
    if (/claude|anthropic|sonnet|opus|haiku/.test(value)) return logo("claude-color.svg", "Anthropic Claude");
    if (/mistral|mixtral/.test(value)) return logo("mistral-color.svg", "Mistral AI");
    if (/llama|\bmeta\b/.test(value)) return logo("meta-color.svg", "Meta Llama");
    if (/gemma/.test(value)) return logo("gemma-color.svg", "Google Gemma");
    if (/deepseek/.test(value)) return logo("deepseek-color.svg", "DeepSeek");
    if (/qwen|dashscope|通义|alibaba|aliyun|阿里/.test(value)) return logo("qwen-color.svg", "Qwen");
    if (/chatglm|\bglm|zhipu|zai-org|智谱/.test(value)) return logo("zhipu-color.svg", "Zhipu GLM");
    if (/wenxin|ernie|baidu|文心|百度/.test(value)) return logo("wenxin-color.svg", "Baidu Wenxin");
    if (/hunyuan|tencent|混元|腾讯/.test(value)) return logo("hunyuan-color.svg", "Tencent Hunyuan");
    if (/internlm|书生/.test(value)) return logo("internlm-color.svg", "InternLM");
    if (/(^|[-_/\s])yi([-. _/\d]|$)|01-ai|zeroone|零一万物/.test(value)) return logo("yi-color.svg", "01.AI Yi");
    if (/grok|\bxai\b|x\.ai/.test(value)) return logo("grok.svg", "xAI Grok", true);
    if (/perplexity|sonar/.test(value)) return logo("perplexity-color.svg", "Perplexity");
    if (/\bgroq\b/.test(value)) return logo("groq.svg", "Groq", true);
    if (/ollama/.test(value)) return logo("ollama.svg", "Ollama", true);
    if (/kimi/.test(value)) return logo("kimi-color.svg", "Kimi");
    if (/moonshot|月之暗面/.test(value)) return logo("moonshot.svg", "Moonshot AI", true);
    if (/(^|[-_/\s])phi([-. _/\d]|$)|microsoft/.test(value)) return logo("microsoft-color.svg", "Microsoft");
    if (/vertex/.test(value)) return logo("vertexai-color.svg", "Google Vertex AI");
    if (/bedrock|\baws\b/.test(value)) return logo("bedrock-color.svg", "Amazon Bedrock");
    if (/openrouter/.test(value)) return logo("openrouter.svg", "OpenRouter", true);
    if (/together/.test(value)) return logo("together-color.svg", "Together AI");
    if (/cohere|command-r/.test(value)) return logo("cohere-color.svg", "Cohere");
    if (/minimax/.test(value)) return logo("minimax-color.svg", "MiniMax");
    if (/doubao|bytedance|volces|豆包|火山/.test(value)) return logo("bytedance-color.svg", "ByteDance");
    if (/siliconflow|siliconcloud|硅基流动/.test(value)) return logo("siliconcloud-color.svg", "SiliconFlow");
    if (/spark|iflytek|xinghuo|讯飞|星火/.test(value)) return logo("spark-color.svg", "iFlytek Spark");
    if (/gpt|openai|codex|(^|[-_/\s])o[134](?:[-_.\d]|$)/.test(value)) {
      return logo("openai.svg", "OpenAI", true);
    }
    if (/\bgoogle\b/.test(value)) return logo("gemini-color.svg", "Google");
    return null;
  };

  return identify(model ?? "") ?? identify(provider ?? "") ?? logo("openai.svg", "AI", true);
}

export function AiProviderLogo({
  provider,
  model,
  size = 18,
}: {
  provider?: string | null;
  model?: string | null;
  size?: number;
}) {
  const info = resolveAiProviderLogo(provider, model);
  const src = `${import.meta.env.BASE_URL}ai-icons/${info.file}`;
  const title = [provider?.trim(), model?.trim()].filter(Boolean).join(" · ") || info.label;

  return (
    <span
      className={`ai-provider-logo${info.monochrome ? " monochrome" : ""}`}
      style={{ width: size, height: size }}
      title={title}
      role="img"
      aria-label={info.label}
    >
      {info.monochrome ? (
        <span
          className="ai-provider-logo-mask"
          style={{ WebkitMaskImage: `url("${src}")`, maskImage: `url("${src}")` }}
          aria-hidden="true"
        />
      ) : (
        <img src={src} alt="" draggable={false} aria-hidden="true" />
      )}
    </span>
  );
}
