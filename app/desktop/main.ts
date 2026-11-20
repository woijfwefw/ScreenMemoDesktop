// 薄入口（package.json 的 main）：登录项以 `--background` 拉起时只当一次性启动器——拉起录制引擎就退出，
// 不拿单实例锁、不建窗口；否则照常启动完整应用。
// 分流必须发生在 import 之前：app-main 顶层就有拿单实例锁、注册协议、配置引擎等副作用。
// 这里 await 的动态 import 会让 Electron 推迟 ready：启动器在 ready 之前就做完并 app.exit，连 GPU 进程都不起。
if (process.argv.includes("--background")) {
  const { launchAtLogin } = await import("./login-launch.js");
  await launchAtLogin();
} else {
  await import("./app-main.js");
}

export {};
