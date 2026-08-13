import { useSyncExternalStore } from "react";

export type MediaProtectionSettings = {
  dimScreenshotsInDark: boolean;
  nsfwProtection: boolean;
  privacyMode: boolean;
};

type InspectableFrame = {
  ocrText?: string | null;
};

const KEY = "sm_media_protection";
const DEFAULTS: MediaProtectionSettings = {
  dimScreenshotsInDark: true,
  nsfwProtection: false,
  privacyMode: false,
};

const listeners = new Set<() => void>();

function read(): MediaProtectionSettings {
  if (typeof localStorage === "undefined") return DEFAULTS;
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<MediaProtectionSettings>;
    return {
      dimScreenshotsInDark: parsed.dimScreenshotsInDark ?? DEFAULTS.dimScreenshotsInDark,
      nsfwProtection: parsed.nsfwProtection ?? DEFAULTS.nsfwProtection,
      privacyMode: parsed.privacyMode ?? DEFAULTS.privacyMode,
    };
  } catch {
    return DEFAULTS;
  }
}

let snapshot = read();
let initialized = false;

function apply(value: MediaProtectionSettings) {
  const root = document.documentElement;
  root.dataset.dimScreenshots = String(value.dimScreenshotsInDark);
  root.dataset.nsfwProtection = String(value.nsfwProtection);
  root.dataset.privacyMode = String(value.privacyMode);
}

export function initMediaProtection() {
  snapshot = read();
  apply(snapshot);
  if (initialized) return;
  initialized = true;
  window.addEventListener("storage", (event) => {
    if (event.key !== KEY) return;
    snapshot = read();
    apply(snapshot);
    listeners.forEach((listener) => listener());
  });
}

export function updateMediaProtection(patch: Partial<MediaProtectionSettings>) {
  snapshot = { ...snapshot, ...patch };
  localStorage.setItem(KEY, JSON.stringify(snapshot));
  apply(snapshot);
  listeners.forEach((listener) => listener());
}

export function useMediaProtection() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => snapshot,
    () => DEFAULTS,
  );
}

// 两类判断均只读取本地 OCR，不上传图片，也不改变原始文件。
const NSFW_RE = /(?:\bnsfw\b|\bporn(?:ography)?\b|\bonlyfans\b|\bxxx\b|成人视频|成人内容|情色|色情|裸照|裸聊|性爱|性行为|成人视频)/i;
const PRIVATE_RE = /(?:验证码|动态口令|一次性密码|登录密码|支付密码|银行卡|信用卡|身份证|护照|社会保障号|私钥|助记词|恢复短语|密钥|访问令牌|api[ _-]?key|access[ _-]?token|secret[ _-]?key|password|passcode|otp|cvv|card number|private key|seed phrase)/i;

export const isNsfwFrame = (frame: InspectableFrame) => NSFW_RE.test(frame.ocrText ?? "");
export const isPrivateFrame = (frame: InspectableFrame) => PRIVATE_RE.test(frame.ocrText ?? "");
