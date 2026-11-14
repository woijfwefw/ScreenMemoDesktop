/**
 * 秘密信息兜底遮蔽：该遮的一定遮，正常内容（时间、日期、价格、订单号、版本号、普通单词）一个字都不动。
 */
import { describe, expect, it } from "vitest";
import { redactSecrets as r } from "./redact";

describe("redactSecrets：遮掉秘密", () => {
  it("卡号：有卡的字样或按 4-4-4-4 分组时只留后 4 位", () => {
    expect(r("用 Visa 卡 4111 1111 1111 1111 付款")).toBe("用 Visa 卡 •••• 1111 付款");
    expect(r("card number 4111111111111111", "en")).toBe("card number •••• 1111");
    expect(r("4111-1111-1111-1111")).toBe("•••• 1111");
  });

  it("验证码：标签后面的 4–8 位数字", () => {
    expect(r("验证码 482913，5 分钟内有效")).toBe("验证码 ••••••，5 分钟内有效");
    expect(r("Verification code: 4829", "en")).toBe("Verification code: ••••");
    expect(r("your code is 482913", "en")).toBe("your code is ••••••");
    expect(r("PIN 1234", "en")).toBe("PIN ••••");
    expect(r("認証コード 552310")).toBe("認証コード ••••••");
  });

  it("带标签的电话、证件号、账号只留后 4 位", () => {
    expect(r("手机号 13812345678")).toBe("手机号 •••• 5678");
    expect(r("phone: +1 (415) 555-0199", "en")).toBe("phone: •••• 0199");
    expect(r("身份证 110101199003077777")).toBe("身份证 •••• 7777");
    expect(r("account number 000123456789", "en")).toBe("account number •••• 6789");
  });

  it("不带标签的 18 位身份证号（校验位正确）也遮，订单号不算", () => {
    expect(r("110101199003078398 是什么")).toBe("•••• 8398 是什么");
    expect(r("订单 110101199003078398")).toBe("订单 110101199003078398");
  });

  it("IBAN（mod-97 校验通过）", () => {
    expect(r("IBAN DE89370400440532013000", "en")).toBe("IBAN •••• 3000");
    expect(r("DE89 3704 0044 0532 0130 00", "en")).toBe("•••• 3000");
  });

  it("密码和密钥：标签后面那一串换成 [已隐藏] / [hidden]", () => {
    expect(r("password: hunter2!", "en")).toBe("password: [hidden]");
    expect(r("密码：abc123")).toBe("密码：[已隐藏]");
    expect(r("key sk-abcdefgh12345678 copied", "en")).toBe("key [hidden] copied");
    expect(r("ghp_abcdefghij1234567890")).toBe("[已隐藏]");
  });
});

describe("redactSecrets：正常内容不动", () => {
  it.each([
    "14:05–14:20 在改报销表",
    "2026-11-14 截止",
    "合计 ¥12,480.00",
    "升级到 v1.2.3",
    "Port 5173 已被占用",
    "exit code 1",
    "error code 100045",
    "code 20261114",
    "Pin 2024 goals to the board",
    "Password is required",
    "订单号 4111111111111111 已发货",
    "tracking 1Z999AA10123456784",
    "hotel 12345678 nights",
    "淘宝订单 3021547896512345678",
    "第 12 页，共 380 页",
  ])("%s", (text) => {
    expect(r(text, "en")).toBe(text);
  });

  it("空字符串原样返回", () => {
    expect(r("")).toBe("");
  });
});
