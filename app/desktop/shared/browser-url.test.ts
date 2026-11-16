import { describe, expect, it } from "vitest";
import {
  displayDomain, domainMatches, domainOf, embeddedDomainOf, isSensitiveParam, normalizeDomainRule, originOnly, sanitizeUrl,
  searchQueryOf, stripSearchQuery,
} from "./browser-url.js";

describe("sanitizeUrl", () => {
  it("去掉账号口令、令牌类参数和带令牌的片段，别的参数原样保留", () => {
    expect(sanitizeUrl("https://user:pw@example.com/a?b=1&access_token=xyz&page=2")).toBe("https://example.com/a?b=1&page=2");
    expect(sanitizeUrl("https://app.example/cb?code=abc&state=s1")).toBe("https://app.example/cb");
    expect(sanitizeUrl("https://app.example/#access_token=abc&expires=1")).toBe("https://app.example/");
    expect(sanitizeUrl("https://mail.example/#inbox/123")).toBe("https://mail.example/#inbox/123");
    expect(sanitizeUrl("https://s3.example/f.pdf?X-Amz-Signature=deadbeef&X-Amz-Date=1")).toBe("https://s3.example/f.pdf");
    expect(sanitizeUrl("https://example.com/search?q=a+b")).toBe("https://example.com/search?q=a+b");
  });

  it("参数名按模式删除：含 token / secret / passw / session / auth，以 _key / _sig 结尾，以及邮箱、电话、用户 id", () => {
    expect(sanitizeUrl("https://a.example/reset?reset_password_token=t1&lang=en")).toBe("https://a.example/reset?lang=en");
    expect(sanitizeUrl("https://a.example/x?resetPasswordToken=t&client_secret=s&JSESSIONID=j&oauth_verifier=v&id=4")).toBe("https://a.example/x?id=4");
    expect(sanitizeUrl("https://a.example/x?private_key=k&url_sig=s&sort=asc")).toBe("https://a.example/x?sort=asc");
    expect(sanitizeUrl("https://a.example/u?email=a%40b.example&e-mail=x&phone=1&mobile=2&tel=3&uid=9&tab=all")).toBe("https://a.example/u?tab=all");
    expect(sanitizeUrl("https://cdn.example/v.mp4?Expires=1&Signature=s&Key-Pair-Id=k")).toBe("https://cdn.example/v.mp4?Expires=1");
    expect(sanitizeUrl("https://a.example/#/cb?id_token=abc")).toBe("https://a.example/");
    expect(sanitizeUrl("https://a.example/#section=2")).toBe("https://a.example/#section=2");
  });

  it("isSensitiveParam：大小写不敏感；普通参数不误删", () => {
    for (const name of ["Authorization", "X-Goog-Credential", "api_key", "sessionId", "PASSWORD", "mail"]) expect(isSensitiveParam(name)).toBe(true);
    for (const name of ["q", "page", "id", "lang", "utm_source", "keyword", ""]) expect(isSensitiveParam(name)).toBe(false);
  });

  it("data: / blob: / javascript: 只留协议名；解析不了的返回 null；超长截断", () => {
    expect(sanitizeUrl("data:text/html,<h1>secret</h1>")).toBe("data:");
    expect(sanitizeUrl("blob:https://example.com/123")).toBe("blob:");
    expect(sanitizeUrl("not a url")).toBeNull();
    expect(sanitizeUrl(42)).toBeNull();
    expect(sanitizeUrl(`https://example.com/${"x".repeat(5000)}`)?.length).toBe(2048);
  });

  it("非网页协议只留协议和主机；本地文件只留文件名（不留 Windows 用户名等目录）；没有主机的只留协议名", () => {
    expect(sanitizeUrl("chrome://settings/passwords?search=bank")).toBe("chrome://settings");
    expect(sanitizeUrl("edge://favorites/?id=3")).toBe("edge://favorites");
    expect(sanitizeUrl("chrome-extension://abcdefghijklmnopabcdefghijklmnop/viewer.html?file=https%3A%2F%2Fbank.example%2Fs.pdf"))
      .toBe("chrome-extension://abcdefghijklmnopabcdefghijklmnop");
    expect(sanitizeUrl("file:///C:/Users/alice/Documents/report%20final.pdf")).toBe("file:report%20final.pdf");
    expect(sanitizeUrl("file://fileserver/share/hr/salaries.xlsx")).toBe("file:salaries.xlsx");
    expect(sanitizeUrl("file:///C:/")).toBe("file:");
    expect(sanitizeUrl("file:///C:/Users/alice/")).toBe("file:");
    expect(sanitizeUrl("mailto:someone@example.com")).toBe("mailto:");
    expect(sanitizeUrl("view-source:https://a.example/secret?x=1")).toBe("view-source:");
    expect(sanitizeUrl("about:blank")).toBe("about:blank");
  });
});

describe("embeddedDomainOf", () => {
  it("非网页地址里嵌着的网页地址：用来做排除判断", () => {
    expect(embeddedDomainOf("chrome-extension://abcdefghijklmnopabcdefghijklmnop/viewer.html?file=https%3A%2F%2Fwww.bank.example%2Fs.pdf")).toBe("bank.example");
    expect(embeddedDomainOf("chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/https://docs.bank.example/a.pdf")).toBe("docs.bank.example");
    expect(embeddedDomainOf("view-source:https://bank.example/login")).toBe("bank.example");
    expect(embeddedDomainOf("blob:https://bank.example/0b1c")).toBe("bank.example");
  });

  it("网页地址本身、没有嵌入地址的返回 null", () => {
    expect(embeddedDomainOf("https://a.example/?next=https://b.example/")).toBeNull();
    expect(embeddedDomainOf("chrome://settings/")).toBeNull();
    expect(embeddedDomainOf("file:///C:/notes.txt")).toBeNull();
    expect(embeddedDomainOf(null)).toBeNull();
  });
});

describe("domainOf / displayDomain / originOnly", () => {
  it("小写、去掉 www.；浏览器内部页和本地文件没有域名", () => {
    expect(domainOf("https://WWW.Example.COM/path")).toBe("example.com");
    expect(domainOf("http://localhost:3000/")).toBe("localhost");
    expect(domainOf("chrome://settings/")).toBeNull();
    expect(domainOf("chrome://settings")).toBeNull();
    expect(domainOf("file:///C:/notes.txt")).toBeNull();
    expect(domainOf(null)).toBeNull();
  });

  it("国际化域名存 punycode、显示转回 Unicode", () => {
    const domain = domainOf("https://例子.测试/");
    expect(domain).toBe("xn--fsqu00a.xn--0zwm56d");
    expect(displayDomain(domain)).toBe("例子.测试");
  });

  it("只记域名：网页地址只留协议和主机（含端口），非网页地址原样", () => {
    expect(originOnly("https://docs.example/a/b?c=1#d")).toBe("https://docs.example/");
    expect(originOnly("http://localhost:5174/settings")).toBe("http://localhost:5174/");
    expect(originOnly("chrome://settings")).toBe("chrome://settings");
    expect(originOnly(null)).toBeNull();
  });
});

describe("normalizeDomainRule / domainMatches", () => {
  it("用户写网址、*.、大小写、Unicode 都规范成域名；不是域名的丢掉", () => {
    expect(normalizeDomainRule("https://www.Bank.example/login")).toBe("bank.example");
    expect(normalizeDomainRule("*.bank.example")).toBe("bank.example");
    expect(normalizeDomainRule(" Mail.Example.com ")).toBe("mail.example.com");
    expect(normalizeDomainRule("例子.测试")).toBe("xn--fsqu00a.xn--0zwm56d");
    expect(normalizeDomainRule("not-a-domain")).toBeNull();
    expect(normalizeDomainRule("")).toBeNull();
    expect(normalizeDomainRule(3)).toBeNull();
  });

  it("命中规则本身和子域名，不命中只是后缀相同的别的域名", () => {
    const rules = ["bank.example"];
    expect(domainMatches("bank.example", rules)).toBe(true);
    expect(domainMatches("online.bank.example", rules)).toBe(true);
    expect(domainMatches("notbank.example", rules)).toBe(false);
    expect(domainMatches(null, rules)).toBe(false);
    expect(domainMatches("bank.example", [])).toBe(false);
  });
});

describe("searchQueryOf / stripSearchQuery", () => {
  it("各地区常用的搜索引擎和站内搜索", () => {
    expect(searchQueryOf("https://www.google.co.jp/search?q=%E6%9D%B1%E4%BA%AC&hl=ja")).toEqual({ engine: "google", query: "東京" });
    expect(searchQueryOf("https://www.bing.com/search?q=rust+lifetimes")).toEqual({ engine: "bing", query: "rust lifetimes" });
    expect(searchQueryOf("https://www.baidu.com/s?wd=%E5%A4%A9%E6%B0%94")).toEqual({ engine: "baidu", query: "天气" });
    expect(searchQueryOf("https://yandex.ru/search/?text=погода")).toEqual({ engine: "yandex", query: "погода" });
    expect(searchQueryOf("https://search.naver.com/search.naver?query=날씨")).toEqual({ engine: "naver", query: "날씨" });
    expect(searchQueryOf("https://duckduckgo.com/?q=privacy")).toEqual({ engine: "duckduckgo", query: "privacy" });
    expect(searchQueryOf("https://www.youtube.com/results?search_query=lofi")).toEqual({ engine: "youtube", query: "lofi" });
    expect(searchQueryOf("https://github.com/search?q=sqlite+wal&type=code")).toEqual({ engine: "github", query: "sqlite wal" });
  });

  it("不是搜索页、没有搜索词的返回 null", () => {
    expect(searchQueryOf("https://www.google.com/maps?q=paris")).toBeNull();
    expect(searchQueryOf("https://www.bing.com/search?q=")).toBeNull();
    expect(searchQueryOf("https://example.com/search?q=x")).toBeNull();
    expect(searchQueryOf("chrome://history/?q=x")).toBeNull();
    expect(searchQueryOf(null)).toBeNull();
  });

  it("不记搜索词时删掉搜索词参数（包括引擎带的原始输入 / 上一次搜索），别的参数和别的网站不动", () => {
    expect(stripSearchQuery("https://www.google.com/search?q=sqlite+wal&oq=sqlite&hl=en")).toBe("https://www.google.com/search?hl=en");
    expect(stripSearchQuery("https://www.baidu.com/s?wd=%E5%A4%A9%E6%B0%94&bs=x&ie=utf-8")).toBe("https://www.baidu.com/s?ie=utf-8");
    expect(stripSearchQuery("https://github.com/search?q=sqlite&type=code")).toBe("https://github.com/search?type=code");
    expect(stripSearchQuery("https://www.google.com/maps?q=paris")).toBe("https://www.google.com/maps?q=paris");
    expect(stripSearchQuery("https://example.com/search?q=x")).toBe("https://example.com/search?q=x");
    expect(stripSearchQuery(null)).toBeNull();
    expect(searchQueryOf(stripSearchQuery("https://www.bing.com/search?q=a&pq=a"))).toBeNull();
  });

  it("Google 结果页只留不含输入内容的参数：gs_lp 这类把搜索词编码在里面的参数、片段都去掉", () => {
    // gs_lp 是 base64 的 protobuf，解码后就是 "divorce lawyer near me"
    const google = "https://www.google.com/search?q=divorce+lawyer+near+me&source=hp&ei=abc&iflsig=x&oq=divorce+law"
      + "&gs_lp=Egdnd3Mtd2l6IhZkaXZvcmNlIGxhd3llciBuZWFyIG1l&sclient=gws-wiz&gs_ssp=eJzj4tVP1zc0TEsqTi6vKj&si=AKbGX_x&kgmid=/m/0x&hl=en&tbm=isch#imgrc=abc";
    expect(stripSearchQuery(google)).toBe("https://www.google.com/search?hl=en&tbm=isch");
    expect(stripSearchQuery("https://www.google.de/search?q=a&udm=2&start=10&sca_esv=1&stick=H4sI")).toBe("https://www.google.de/search?udm=2&start=10");
  });

  it("图片、视频、新闻搜索也是搜索：认得出搜索词，关掉时同样去掉", () => {
    const cases: [string, string, string, string][] = [
      ["https://www.bing.com/images/search?q=hiv+test+clinic&qpvt=hiv+test+clinic&form=HDRSC3&first=1", "bing", "hiv test clinic",
        "https://www.bing.com/images/search?form=HDRSC3&first=1"],
      ["https://www.bing.com/videos/search?q=a+b&FORM=HDRSC4", "bing", "a b", "https://www.bing.com/videos/search?FORM=HDRSC4"],
      ["https://www.bing.com/news/search?q=x&qft=interval", "bing", "x", "https://www.bing.com/news/search?qft=interval"],
      ["https://www.bing.com/shop?q=shoes&FORM=SHOPTB", "bing", "shoes", "https://www.bing.com/shop?FORM=SHOPTB"],
      ["https://image.baidu.com/search/index?tn=baiduimage&ie=utf-8&word=%E7%8C%AB", "baidu", "猫", "https://image.baidu.com/search/index?tn=baiduimage&ie=utf-8"],
      ["https://yandex.ru/images/search?text=cats&from=tabbar", "yandex", "cats", "https://yandex.ru/images/search?from=tabbar"],
      ["https://yandex.com/video/search?text=cats", "yandex", "cats", "https://yandex.com/video/search"],
      ["https://images.search.yahoo.com/search/images?p=cats&fr=yfp", "yahoo", "cats", "https://images.search.yahoo.com/search/images?fr=yfp"],
      ["https://uk.search.yahoo.com/search?p=cats&fr=yfp", "yahoo", "cats", "https://uk.search.yahoo.com/search?fr=yfp"],
      ["https://search.yahoo.co.jp/image/search?p=%E7%8C%AB&ei=UTF-8", "yahoo", "猫", "https://search.yahoo.co.jp/image/search?ei=UTF-8"],
      ["https://www.ecosia.org/images?q=cats", "ecosia", "cats", "https://www.ecosia.org/images"],
      ["https://search.brave.com/videos?q=cats&source=web", "brave", "cats", "https://search.brave.com/videos?source=web"],
      ["https://kagi.com/images?q=cats", "kagi", "cats", "https://kagi.com/images"],
      ["https://pic.sogou.com/pics?query=%E7%8C%AB&w=05009900", "sogou", "猫", "https://pic.sogou.com/pics?w=05009900"],
      ["https://image.so.com/i?q=%E7%8C%AB&src=srp", "so360", "猫", "https://image.so.com/i?src=srp"],
    ];
    for (const [url, engine, query, stripped] of cases) {
      expect(searchQueryOf(url)).toEqual({ engine, query });
      expect(stripSearchQuery(url)).toBe(stripped);
      expect(searchQueryOf(stripSearchQuery(url))).toBeNull();
    }
    // 同一网站的别的页面不动
    expect(stripSearchQuery("https://www.bing.com/maps?q=paris")).toBe("https://www.bing.com/maps?q=paris");
    expect(stripSearchQuery("https://image.baidu.com/user/fav?word=x")).toBe("https://image.baidu.com/user/fav?word=x");
  });

  it("值和搜索词一模一样的别的参数也去掉（引擎另带的一份）", () => {
    expect(stripSearchQuery("https://www.youtube.com/results?search_query=lofi+beats&sp=x&copy=lofi%20beats"))
      .toBe("https://www.youtube.com/results?sp=x");
  });

  it("Bing 视频点开结果后的播放页也是搜索页：q、qpvt 去掉，视频 id 这类参数留着", () => {
    const url = "https://www.bing.com/videos/riverview/relatedvideo?q=hiv+test+clinic&qpvt=hiv+test+clinic&mid=8A1B2C&FORM=VRDGAR";
    expect(searchQueryOf(url)).toEqual({ engine: "bing", query: "hiv test clinic" });
    expect(stripSearchQuery(url)).toBe("https://www.bing.com/videos/riverview/relatedvideo?mid=8A1B2C&FORM=VRDGAR");
    expect(searchQueryOf(stripSearchQuery(url))).toBeNull();
  });

  it("百度网页搜索只留不含输入内容的参数：prefixsug（敲到一半的输入，还多编码了一层）、rsv_* 一族都去掉", () => {
    const url = "https://www.baidu.com/s?ie=utf-8&f=3&rsv_bp=1&tn=baidu&wd=hiv%20test%20clinic&oq=hiv%2520te&rsv_pq=d2f1a0&rsv_t=8a1bXYZ"
      + "&rqlang=cn&rsv_enter=1&rsv_dl=ts_0&rsv_sug3=7&rsv_sug1=5&rsv_sug7=100&rsv_sug2=1&rsv_btype=i&prefixsug=hiv%2520te&rsp=0&inputT=1830&rsv_sug4=2460";
    expect(searchQueryOf(url)).toEqual({ engine: "baidu", query: "hiv test clinic" });
    expect(stripSearchQuery(url)).toBe("https://www.baidu.com/s?ie=utf-8&f=3&tn=baidu&rqlang=cn");
    // 手机版用 word
    expect(stripSearchQuery("https://m.baidu.com/s?word=%E5%A4%A9%E6%B0%94&sa=ts_1&prefixsug=%E5%A4%A9&pn=10")).toBe("https://m.baidu.com/s?pn=10");
    // 百度图片的 prefixsug
    expect(stripSearchQuery("https://image.baidu.com/search/index?tn=baiduimage&word=hiv+test&prefixsug=hiv%2520te"))
      .toBe("https://image.baidu.com/search/index?tn=baiduimage");
  });

  it("Naver 的 acq（选自动补全之前敲进去的内容）去掉，别的参数留着", () => {
    const url = "https://search.naver.com/search.naver?where=nexearch&sm=top_sug.pre&fbm=0&acr=1&acq=hiv+te&qdt=0&ie=utf8&query=hiv+test+clinic";
    expect(stripSearchQuery(url)).toBe("https://search.naver.com/search.naver?where=nexearch&sm=top_sug.pre&fbm=0&acr=1&qdt=0&ie=utf8");
  });

  it("Amazon 的 sprefix（选联想词之前敲到一半的输入，后面带着「,aps,耗时」）去掉，crid、ref 这类参数留着", () => {
    const url = "https://www.amazon.com/s?k=hiv+test+kit&crid=2Q3RZ8W1ABCD&sprefix=hiv+te%2Caps%2C312&ref=nb_sb_ss_ts-doa-p_1_6";
    expect(searchQueryOf(url)).toEqual({ engine: "amazon", query: "hiv test kit" });
    expect(stripSearchQuery(url)).toBe("https://www.amazon.com/s?crid=2Q3RZ8W1ABCD&ref=nb_sb_ss_ts-doa-p_1_6");
    const jp = `https://www.amazon.co.jp/s?k=${encodeURIComponent("妊娠検査薬")}&crid=1AB2&sprefix=${encodeURIComponent("妊娠,aps,200")}&ref=nb_sb_ss_ts-doa-p_1_2`;
    expect(searchQueryOf(jp)).toEqual({ engine: "amazon", query: "妊娠検査薬" });
    expect(stripSearchQuery(jp)).toBe("https://www.amazon.co.jp/s?crid=1AB2&ref=nb_sb_ss_ts-doa-p_1_2");
  });

  it("没列出来的参数，值是「敲到一半的输入,引擎自己加的后缀」也认得出、去掉", () => {
    expect(stripSearchQuery("https://search.brave.com/search?q=hiv+test+kit&source=web&typed=hiv+te%2Cweb%2C120"))
      .toBe("https://search.brave.com/search?source=web");
    // 逗号前面那段和搜索词对不上的不动
    expect(stripSearchQuery("https://www.ecosia.org/search?q=hiv+test&method=index&tts=st_asaf%2Cweb"))
      .toBe("https://www.ecosia.org/search?method=index&tts=st_asaf%2Cweb");
  });

  it("没列出来的参数，值是敲到一半的搜索词、或者把整个搜索词包在里面，也去掉；不相干的参数不动", () => {
    expect(stripSearchQuery("https://search.brave.com/search?q=hiv+test+clinic&source=web&typed=HIV+te"))
      .toBe("https://search.brave.com/search?source=web");
    expect(stripSearchQuery("https://duckduckgo.com/?q=hiv+test&t=h_&prev=hiv+test+clinic+near+me&ia=web"))
      .toBe("https://duckduckgo.com/?t=h_&ia=web");
    // 值多编码了一层
    expect(stripSearchQuery("https://www.ecosia.org/search?q=hiv+test&typed=hiv%2520t&method=index"))
      .toBe("https://www.ecosia.org/search?method=index");
    // 一个字的搜索词不拿来比「包含」（不然什么参数都删了）
    expect(stripSearchQuery("https://www.bing.com/news/search?q=x&qft=interval&form=NWRFSH"))
      .toBe("https://www.bing.com/news/search?qft=interval&form=NWRFSH");
  });

  it("「原始输入」「上一次搜索」这类参数（oq、pq、oquery、acq、prefixsug、sprefix）在所有搜索页上都按名字删：输入法里敲到一半的假名、打错的字不是搜索词的开头", () => {
    // Yahoo! JAPAN：oq 是转换前的读音（痔のち），不是「痔の治療」的开头
    const yahoo = `https://search.yahoo.co.jp/search?p=${encodeURIComponent("痔の治療")}&aq=-1&oq=${encodeURIComponent("痔のち")}&ei=UTF-8`;
    expect(searchQueryOf(yahoo)).toEqual({ engine: "yahoo", query: "痔の治療" });
    expect(stripSearchQuery(yahoo)).toBe("https://search.yahoo.co.jp/search?aq=-1&ei=UTF-8");
    // 打错的字
    expect(stripSearchQuery("https://search.yahoo.com/search?p=diabetes+diet&oq=diabtes&fr=yfp"))
      .toBe("https://search.yahoo.com/search?fr=yfp");
    expect(stripSearchQuery("https://www.ecosia.org/search?q=hiv+test&oq=hvi&method=index")).toBe("https://www.ecosia.org/search?method=index");
    expect(stripSearchQuery("https://duckduckgo.com/?q=divorce+custody&pq=divroce&t=h_")).toBe("https://duckduckgo.com/?t=h_");
    // 别的网站、同一网站的别的页面不动
    expect(stripSearchQuery("https://example.com/search?q=x&oq=y")).toBe("https://example.com/search?q=x&oq=y");
  });

  it("站内搜索的别的写法：Amazon 老式 /s/ref=…?field-keywords=、Wikipedia 的 Special:Search（含各语言的页名）、Reddit 版块内搜索、DuckDuckGo lite", () => {
    const cases: [string, string, string, string][] = [
      ["https://www.amazon.com/s/ref=nb_sb_noss?url=search-alias%3Daps&field-keywords=hiv+test+kit", "amazon", "hiv test kit",
        "https://www.amazon.com/s/ref=nb_sb_noss?url=search-alias%3Daps"],
      ["https://www.amazon.de/s?field-keywords=schwangerschaftstest&ref=x", "amazon", "schwangerschaftstest", "https://www.amazon.de/s?ref=x"],
      ["https://en.wikipedia.org/wiki/Special:Search?search=bipolar+disorder&go=Go&ns0=1", "wikipedia", "bipolar disorder",
        "https://en.wikipedia.org/wiki/Special:Search?go=Go&ns0=1"],
      [`https://de.wikipedia.org/wiki/Spezial:Suche?search=${encodeURIComponent("Depression Therapie")}&fulltext=1`, "wikipedia", "Depression Therapie",
        "https://de.wikipedia.org/wiki/Spezial:Suche?fulltext=1"],
      [`https://ja.m.wikipedia.org/wiki/${encodeURIComponent("特別:検索")}?search=${encodeURIComponent("うつ病")}`, "wikipedia", "うつ病",
        `https://ja.m.wikipedia.org/wiki/${encodeURIComponent("特別:検索")}`],
      ["https://www.reddit.com/r/legaladvice/search/?q=divorce+custody&restrict_sr=1", "reddit", "divorce custody",
        "https://www.reddit.com/r/legaladvice/search/?restrict_sr=1"],
      ["https://old.reddit.com/r/AskDocs/search?q=chest+pain&restrict_sr=on", "reddit", "chest pain", "https://old.reddit.com/r/AskDocs/search?restrict_sr=on"],
      ["https://lite.duckduckgo.com/lite/?q=divorce+lawyer&kl=us-en", "duckduckgo", "divorce lawyer", "https://lite.duckduckgo.com/lite/?kl=us-en"],
      ["https://html.duckduckgo.com/html/?q=divorce+lawyer", "duckduckgo", "divorce lawyer", "https://html.duckduckgo.com/html/"],
    ];
    for (const [url, engine, query, stripped] of cases) {
      expect(searchQueryOf(url)).toEqual({ engine, query });
      expect(stripSearchQuery(url)).toBe(stripped);
      expect(searchQueryOf(stripSearchQuery(url))).toBeNull();
    }
    // 普通条目、版块首页、帖子不是搜索页，原样
    expect(searchQueryOf("https://en.wikipedia.org/wiki/Bipolar_disorder")).toBeNull();
    expect(stripSearchQuery("https://en.wikipedia.org/wiki/Bipolar_disorder?oldid=1")).toBe("https://en.wikipedia.org/wiki/Bipolar_disorder?oldid=1");
    expect(stripSearchQuery("https://www.reddit.com/r/legaladvice/comments/abc/x/?q=1")).toBe("https://www.reddit.com/r/legaladvice/comments/abc/x/?q=1");
    expect(stripSearchQuery("https://www.amazon.com/dp/B000?k=1")).toBe("https://www.amazon.com/dp/B000?k=1");
  });
});

describe("个人标识参数（data#6）", () => {
  it("参数名里带 mail / phone 的、OAuth 的 login_hint 都删：SSO 登录页、退订链接里的邮箱不进库", () => {
    expect(sanitizeUrl("https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=abc&login_hint=alice%40contoso.com"))
      .toBe("https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=abc");
    expect(sanitizeUrl("https://example.com/unsubscribe?emailAddress=alice%40example.com&list=7")).toBe("https://example.com/unsubscribe?list=7");
    expect(sanitizeUrl("https://example.com/welcome?user_email=alice%40example.com")).toBe("https://example.com/welcome");
    expect(sanitizeUrl("https://example.com/verify?phoneNumber=%2B15551234567&step=2")).toBe("https://example.com/verify?step=2");
    for (const name of ["login_hint", "emailAddress", "user_email", "EMAIL_ADDR", "phone_number", "mailbox"]) expect(isSensitiveParam(name)).toBe(true);
  });

  it("参数名认不出、但值是邮箱地址的也删（编码过的也认得出）；片段里带邮箱的整个片段不要", () => {
    expect(sanitizeUrl("https://example.com/invite?to=bob%40example.org&role=viewer")).toBe("https://example.com/invite?role=viewer");
    expect(sanitizeUrl("https://example.com/r?u=carol@example.co.uk&x=1")).toBe("https://example.com/r?x=1");
    expect(sanitizeUrl("https://app.example/#/signup?who=dave%40example.com")).toBe("https://app.example/");
    // 不是邮箱的 @ 不动：社交账号、版本号
    expect(sanitizeUrl("https://example.com/p?ref=@alice&v=pkg@1.2.3")).toBe("https://example.com/p?ref=@alice&v=pkg@1.2.3");
    expect(sanitizeUrl("https://example.com/p#@alice")).toBe("https://example.com/p#@alice");
  });

  it("跳转参数里嵌着的登录地址：整个再编码过一次的 login_hint 邮箱（%2540）也认得出，ReturnUrl 整个删掉", () => {
    // IdentityServer / Duende 登录页：授权请求整个编码进 ReturnUrl，login_hint=alice%40contoso.com 变成 %2540
    expect(sanitizeUrl("https://idp.example.com/Account/Login?ReturnUrl=%2Fconnect%2Fauthorize%2Fcallback%3Fclient_id%3Dweb%26login_hint%3Dalice%2540contoso.com"))
      .toBe("https://idp.example.com/Account/Login");
    // 嵌着的地址里是个人标识的参数名（login_hint 是手机号、账号时值里没有 @）
    expect(sanitizeUrl("https://idp.example.com/Account/Login?ReturnUrl=%2Fconnect%2Fauthorize%3Fclient_id%3Dweb%26login_hint%3D%252B14155550123&lang=en"))
      .toBe("https://idp.example.com/Account/Login?lang=en");
    // 参数名不敏感、值编码了两层、三层的邮箱
    expect(sanitizeUrl("https://example.com/login?next=%2Finvite%3Fto%3Dbob%2540example.org&lang=en")).toBe("https://example.com/login?lang=en");
    expect(sanitizeUrl("https://example.com/login?next=%252Finvite%253Fto%253Dbob%252540example.org&lang=en")).toBe("https://example.com/login?lang=en");
    // 值里有坏掉的 % 序列（50%off），别处照样解开
    expect(sanitizeUrl("https://example.com/r?msg=50%25off%20for%20bob%2540example.com&x=1")).toBe("https://example.com/r?x=1");
    // 片段里编码了两层的邮箱、参数
    expect(sanitizeUrl("https://app.example/#/verify?addr=alice%2540example.com")).toBe("https://app.example/");
    expect(sanitizeUrl("https://app.example/#/cb%3Fid_token%3Dabc")).toBe("https://app.example/");
  });

  it("嵌着的地址里只有普通参数的不动：登录后回到哪一页、外链跳转", () => {
    expect(sanitizeUrl("https://example.com/login?next=%2Fdashboard%3Ftab%3Dsettings")).toBe("https://example.com/login?next=%2Fdashboard%3Ftab%3Dsettings");
    expect(sanitizeUrl("https://l.example/out?url=https%3A%2F%2Fshop.example%2Fsearch%3Fq%3Dshoes%26page%3D2"))
      .toBe("https://l.example/out?url=https%3A%2F%2Fshop.example%2Fsearch%3Fq%3Dshoes%26page%3D2");
    expect(sanitizeUrl("https://example.com/a?ref=%2540alice&v=pkg%25401.2.3")).toBe("https://example.com/a?ref=%2540alice&v=pkg%25401.2.3");
    expect(sanitizeUrl("https://example.com/a#/p%3Fpage%3D2")).toBe("https://example.com/a#/p%3Fpage%3D2");
  });

  it("手机号参数按片段认：mobileNumber、mobileNo、mobile_number、userMobile、telNo、tel_no、contactTel 都删", () => {
    expect(sanitizeUrl("https://example.cn/register?mobileNumber=13800138000&step=2")).toBe("https://example.cn/register?step=2");
    expect(sanitizeUrl("https://example.in/otp?mobileNo=9876543210&resend=1")).toBe("https://example.in/otp?resend=1");
    expect(sanitizeUrl("https://example.com/verify?mobile_number=%2B14155550123")).toBe("https://example.com/verify");
    expect(sanitizeUrl("https://example.com/v?userMobile=13800138000&telNo=02112345678&tel_no=1&contactTel=2&TELNO=3&lang=zh"))
      .toBe("https://example.com/v?lang=zh");
    for (const name of ["mobileNumber", "mobileNo", "mobile_number", "userMobile", "telNo", "tel_no", "tel-number", "contactTel", "TELNO", "tel", "mobile"]) {
      expect(isSensitiveParam(name)).toBe(true);
    }
    // 别的语言的写法：西班牙语、葡萄牙语、德语、汉语拼音
    for (const name of ["telefono", "numeroTelefone", "Telefonnummer", "celular", "numeroMovil", "telnr", "shouji"]) expect(isSensitiveParam(name)).toBe(true);
  });

  it("名字里只是碰巧带着 tel 的不删：hotel、telemetry、intel、hotelId", () => {
    expect(sanitizeUrl("https://example.com/book?hotel=grand&hotelId=5&telemetry=off&intel=1")).toBe("https://example.com/book?hotel=grand&hotelId=5&telemetry=off&intel=1");
    for (const name of ["hotel", "hotelId", "hotel_name", "telemetry", "intel", "satellite", "teleport", "automovil"]) expect(isSensitiveParam(name)).toBe(false);
  });
});
