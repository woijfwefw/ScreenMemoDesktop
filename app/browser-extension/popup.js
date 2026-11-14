const msg = (key) => chrome.i18n.getMessage(key) || key;
const $ = (id) => document.getElementById(id);

for (const el of document.querySelectorAll("[data-i18n]")) el.textContent = msg(el.dataset.i18n);
document.documentElement.lang = chrome.i18n.getUILanguage();

function render(status) {
  if (!status) return;
  const missing = /not found|not registered|forbidden/i.test(status.lastError ?? "");
  $("dot").className = `dot ${status.connected ? "ok" : status.lastError ? "bad" : ""}`;
  $("state").textContent = status.connected ? msg("popupConnected") : status.connecting ? msg("popupConnecting") : msg("popupDisconnected");
  const hint = status.connected && status.policy?.enabled === false ? msg("popupPaused") : !status.connected && missing ? msg("popupHostMissing") : "";
  $("hint").textContent = hint;
  $("hint").hidden = !hint;
  $("browser").textContent = status.browser ?? "—";
  $("sent").textContent = String(status.sent ?? 0);
  $("queued").textContent = String(status.queued ?? 0);
  $("private").textContent = status.policy?.skipIncognito === false ? msg("popupPrivateRecorded") : msg("popupPrivateSkipped");
  const showError = !status.connected && Boolean(status.lastError);
  $("error").textContent = status.lastError ?? "";
  $("error").hidden = !showError;
  $("errorLabel").hidden = !showError;
}

async function refresh(type = "status") {
  try {
    render(await chrome.runtime.sendMessage({ type }));
  } catch {
    render({ connected: false, lastError: null });
  }
}

$("reconnect").addEventListener("click", () => {
  refresh("reconnect");
  setTimeout(refresh, 800);
});
refresh();
setInterval(refresh, 2000);
