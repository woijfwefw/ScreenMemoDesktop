/**
 * 秘密信息兜底遮蔽：提示词已经要求模型绝不抄录密码、验证码、卡号、证件号、密钥（规则 style.privacy），
 * 这里在落库前对所有文本字段再过一遍，防模型偶尔照抄屏幕。
 *
 * 只遮蔽「几乎不可能是正常内容」的形态，宁可漏也不误伤（订单号、物流单号、版本号、时间、日期、价格都是正常内容）：
 * - 卡号：13–19 位且通过 Luhn 校验，**并且**前面不远处有卡的字样（card / 卡 / Visa / カード …）或按 4-4-4-4 分组 → `•••• 1234`
 * - 验证码：紧跟在 验证码 / verification code / OTP / PIN / 認証コード / 인증번호 之后的 4–8 位数字码 → `••••••`；
 *   单独一个 code 只认 6 位（「exit code 1」「error code 100045」「Port 5173」不受影响）
 * - 带标签的号码：手机 / 电话 / phone / mobile、身份证 / 证件号 / passport / SSN、账号 / 卡号 / account number 后面的号码
 *   → 只留后 4 位；18 位中国身份证号（出生日期合理、校验位正确）不带标签也遮
 * - IBAN（mod-97 校验通过）→ 只留后 4 位
 * - 密码：password / 密码 / 口令 后面跟着冒号或等号的那一串 → `[已隐藏]` / `[hidden]`
 * - 常见密钥前缀（sk- / ghp_ / xoxb- / AKIA / AIza / -----BEGIN … PRIVATE KEY-----）→ `[已隐藏]` / `[hidden]`
 * 邮箱和不带标签的电话不自动遮（店铺、客服、工作地址都是正常内容），提示词另外禁止抄录个人的完整号码。
 */

const luhn = (digits: string) => {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
};

/** IBAN 的 mod-97 校验 */
function ibanOk(raw: string): boolean {
  const s = raw.replace(/\s+/g, "").toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(s)) return false;
  const moved = s.slice(4) + s.slice(0, 4);
  let rem = 0;
  for (const ch of moved) {
    const v = ch >= "A" && ch <= "Z" ? String(ch.charCodeAt(0) - 55) : ch;
    for (const d of v) rem = (rem * 10 + Number(d)) % 97;
  }
  return rem === 1;
}

/** 18 位中国居民身份证号：出生日期合理 + 校验位正确 */
function cnIdOk(id: string): boolean {
  if (!/^\d{17}[\dXx]$/.test(id)) return false;
  const y = Number(id.slice(6, 10));
  const m = Number(id.slice(10, 12));
  const d = Number(id.slice(12, 14));
  if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const w = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const sum = w.reduce((n, k, i) => n + k * Number(id[i]), 0);
  return "10X98765432"[sum % 11] === id[17].toUpperCase();
}

const keepLast4 = (m: string) => `•••• ${m.replace(/[^0-9A-Za-z]/g, "").slice(-4)}`;

/** 13–19 位数字（中间可夹单个空格或连字符）；前后紧挨着数字、小数点、逗号、冒号的不算（金额、时间、版本号） */
const CARDLIKE = /(?<![\d.,:])(?:\d[ -]?){12,18}\d(?![\d.,:])/g;
/** 卡号前面（24 个字符以内）出现这些词才算卡号；否则只认 4-4-4-4 分组的写法 */
const CARD_WORD = /(?:card|卡|visa|master\s?card|amex|american express|unionpay|银联|discover|jcb|カード|카드|credit|debit)/i;
const CARD_GROUPED = /^\d{4}([ -])\d{4}\1\d{4}\1\d{4}(?:\1\d{1,3})?$/;
/** 明确的验证码类标签：4–8 位都遮 */
const OTP_LABEL =
  /(验证码|驗證碼|校验码|校驗碼|动态码|動態碼|认证码|確認コード|認証コード|인증\s?번호|인증\s?코드|\b(?:verification|security|confirmation|one-time|login|sign-?in|authentication|access)\s+(?:pass)?code|\bpasscode)([^\d\n]{0,12})(?<!\d)(\d{4,8})(?!\d)/gi;
/** PIN / 2FA / OTP 只认大写（「Pin 2024 goals to the board」不是验证码） */
const OTP_CAPS = /(\bOTP\b|\bPIN\b|\b2FA\b)([^\d\n]{0,12})(?<!\d)(\d{4,8})(?!\d)/g;
/** 单独一个 code：只遮恰好 6 位，且前面不是 error / exit / zip / promo 这类普通「码」 */
const OTP_CODE =
  /(?<!(?:error|exit|status|zip|postal|area|country|promo|coupon|discount|product|item|order|source|qr|bar|post)[\s-])(\b[Cc]ode\b)([^\d\n]{0,8})(?<!\d)(\d{6})(?!\d)/g;
/** 带标签的个人号码：标签后的那串号码（7 位以上数字，允许 + 空格 连字符 括号；身份证末位可以是 X） */
const LABELED_NUMBER =
  /((?:手机号?码?|电话号?码?|联系电话|聯絡電話|手機號?碼?|電話|携帯(?:電話)?|휴대폰|전화번호|身份证(?:号码?)?|身份證(?:號碼?)?|证件号码?|證件號碼?|护照号码?|護照號碼?|マイナンバー|账号|帳號|帐号|卡号|卡號|银行账户|\b(?:phone(?:\s*(?:no\.?|number))?|tel\.?|mobile|cell(?:phone)?|passport(?:\s*(?:no\.?|number))?|ssn|social security(?:\s*number)?|account\s*(?:no\.?|number|#)|acct\.?(?:\s*(?:no\.?|#))?|routing\s*(?:no\.?|number)))\s*(?:[:：#=]|is)?\s{0,3})(\+?\d[\d ()-]{5,22}\d[Xx]?)(?![A-Za-z0-9])/gi;
/** IBAN：两个字母国家码 + 两位校验 + 11–30 位（允许每 4 位一个空格） */
const IBAN = /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?\b/g;
/** 不带标签的 18 位身份证号（前面是「订单 / order」之类的不算） */
const CN_ID = /(?<![\dA-Za-z])\d{17}[\dXx](?![\dA-Za-z])/g;
const ORDER_WORD = /(?:订单|訂單|单号|單號|运单|快递|物流|order|tracking|invoice|ref|booking|注文)/i;
/** 密码：标签 + 冒号 / 等号 + 一串非空白（「Password is required」这种界面文字不动） */
const PASSWORD = /((?:password|passwd|pwd|密码|密碼|口令|パスワード|비밀번호)\s*[:：=]\s*)([^\s，。,;；]{1,64})/gi;
const SECRET_PREFIX =
  /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{10,}|xox[bap]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{12,}|AIza[0-9A-Za-z_-]{20,})|-----BEGIN [A-Z ]*PRIVATE KEY-----/g;

const hiddenLabel = (lang: string) => (lang.toLowerCase().startsWith("zh") ? "[已隐藏]" : "[hidden]");
const dots = (code: string) => "•".repeat(code.length);
const maskCode = (_m: string, label: string, gap: string, code: string) => `${label}${gap}${dots(code)}`;

export function redactSecrets(text: string, lang = "zh-Hans"): string {
  if (!text) return text;
  const hidden = hiddenLabel(lang);
  return text
    .replace(SECRET_PREFIX, hidden)
    .replace(PASSWORD, (_m, label: string) => `${label}${hidden}`)
    .replace(IBAN, (m) => (ibanOk(m) ? keepLast4(m) : m))
    .replace(LABELED_NUMBER, (m, label: string, num: string) => (num.replace(/\D/g, "").length >= 7 ? `${label}${keepLast4(num)}` : m))
    .replace(CN_ID, (m, offset: number, whole: string) =>
      cnIdOk(m) && !ORDER_WORD.test(whole.slice(Math.max(0, offset - 12), offset)) ? keepLast4(m) : m,
    )
    .replace(CARDLIKE, (m, offset: number, whole: string) => {
      const d = m.replace(/\D/g, "");
      if (d.length < 13 || d.length > 19 || !luhn(d)) return m;
      const before = whole.slice(Math.max(0, offset - 24), offset);
      return CARD_WORD.test(before) || CARD_GROUPED.test(m.trim()) ? `•••• ${d.slice(-4)}` : m;
    })
    .replace(OTP_LABEL, maskCode)
    .replace(OTP_CAPS, maskCode)
    .replace(OTP_CODE, maskCode);
}
