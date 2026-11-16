const msg = (key, ...subs) => chrome.i18n.getMessage(key, subs.map(String)) || key;
const $ = (id) => document.getElementById(id);

for (const el of document.querySelectorAll("[data-i18n]")) el.textContent = msg(el.dataset.i18n);
document.documentElement.lang = chrome.i18n.getUILanguage();

/** Event kinds in the order they are shown, with their message keys */
const KINDS = [
  ["navigation", "kindNavigation"],
  ["tab_updated", "kindTabUpdated"],
  ["tab_activated", "kindTabActivated"],
  ["window_focus", "kindWindowFocus"],
  ["checkpoint", "kindCheckpoint"],
  ["tab_audible", "kindTabAudible"],
  ["window_removed", "kindWindowRemoved"],
  ["download", "kindDownload"],
];

const REASONS = {
  subframe: "skipSubframe",
  prerender: "skipPrerender",
  cached: "skipCached",
  pending_deletion: "skipPendingDeletion",
  background_tab: "skipBackgroundTab",
  unchanged: "skipUnchanged",
  merged: "skipMerged",
  no_tab: "skipNoTab",
  paused: "skipPaused",
  disabled: "skipDisabled",
  app_excluded: "skipAppExcluded",
  revoked: "skipRevoked",
  queue_full: "skipQueueFull",
  expired: "skipExpired",
  off: "skipOff",
  incognito: "skipIncognito",
  too_large: "skipTooLarge",
};

const PAUSE_HINTS = {
  disabled: "popupPausedDisabled",
  app_excluded: "popupPausedAppExcluded",
  paused: "popupPausedNotRecording",
  revoked: "popupPausedRevoked",
};

/** Chrome's native-messaging errors → what the user can do about it */
function errorHint(status) {
  const error = status.lastError ?? "";
  // Disconnected in ScreenMemo's settings: the helper said so before exiting, so Chrome's own "host has exited" / "not found"
  // that follows is not a failure to start or a missing install (the note stays until the next successful connection)
  if (status.hostError?.code === "revoked" && !/forbidden/i.test(error)) return msg("popupHostRevoked");
  if (status.hostError?.fatal) {
    return status.hostError.code === "node_sqlite_missing" ? msg("popupHostRuntimeOld") : msg("popupHostFailed");
  }
  if (/not found|not registered/i.test(error)) return msg("popupHostMissing");
  if (/forbidden/i.test(error)) return msg("popupHostForbidden");
  if (/exited|failed to start|communicating/i.test(error)) return msg("popupHostFailed");
  return "";
}

function privateText(status) {
  if (status.incognitoAllowed === false) return msg("popupPrivateNoAccess");
  return status.policy?.skipIncognito === false ? msg("popupPrivateRecorded") : msg("popupPrivateSkipped");
}

/**
 * Connected and recording, but the app can't tell whether this browser is the one excluded in Capture scope:
 * it keeps only what screenshot protection needs (which tab is in front), no addresses, titles, searches or downloads.
 * Older apps never send this reason.
 */
function guardOnly(status) {
  return Boolean(status.connected && status.policy?.enabled !== false && status.policy?.reason === "guard_only");
}

/** The extension reports "chromium" when it can't tell the brand (Arc, 360, Thorium, …); otherwise another edition of the same brand is excluded */
function guardOnlyHint(status) {
  return msg(!status.browser || status.browser === "chromium" ? "popupGuardOnlyUnknownBrand" : "popupGuardOnlySameBrand");
}

function downloadsText(status) {
  if (guardOnly(status)) return msg("popupDownloadsGuardOnly");
  if (!status.policyKnown) return status.downloadsAllowed ? msg("popupDownloadsAllowed") : "—";
  if (!status.policy?.recordDownloads) return msg("popupDownloadsOff");
  return status.downloadsAllowed ? msg("popupDownloadsOn") : msg("popupDownloadsNeedsPermission");
}

function renderCounts(stats) {
  const body = $("counts");
  body.replaceChildren();
  const skipped = {};
  for (const [key, n] of Object.entries(stats?.skipped ?? {})) {
    const cut = key.indexOf(":");
    const kind = key.slice(0, cut);
    (skipped[kind] ??= []).push([key.slice(cut + 1), n]);
  }
  for (const [kind, label] of KINDS) {
    const row = document.createElement("tr");
    for (const text of [msg(label), String(stats?.sent?.[kind] ?? 0), String(stats?.seen?.[kind] ?? 0)]) {
      const cell = document.createElement("td");
      cell.textContent = text;
      row.append(cell);
    }
    body.append(row);
    const reasons = (skipped[kind] ?? []).sort((a, b) => b[1] - a[1]);
    if (reasons.length > 0) {
      const why = document.createElement("tr");
      const cell = document.createElement("td");
      cell.colSpan = 3;
      cell.className = "why";
      cell.textContent = msg("popupSkipped", reasons.map(([reason, n]) => `${REASONS[reason] ? msg(REASONS[reason]) : reason} ${n}`).join(" · "));
      why.append(cell);
      body.append(why);
    }
  }
  $("since").textContent = stats?.since ? msg("popupCountsSince", new Date(stats.since).toLocaleTimeString()) : "";
}

function render(status) {
  if (!status) return;
  const paused = status.connected && status.policy?.enabled === false;
  const limited = guardOnly(status);
  $("dot").className = `dot ${status.connected ? (paused || limited ? "" : "ok") : status.lastError ? "bad" : ""}`;
  $("state").textContent = status.connected
    ? paused ? msg("popupConnectedPaused") : limited ? msg("popupConnectedGuardOnly") : msg("popupConnected")
    : status.connecting ? msg("popupConnecting") : msg("popupDisconnected");
  const hint = paused
    ? msg(PAUSE_HINTS[status.policy.reason] ?? "popupPaused")
    : limited ? guardOnlyHint(status) : !status.connected ? errorHint(status) : "";
  $("hint").textContent = hint;
  $("hint").hidden = !hint;
  $("browser").textContent = status.browser ? [status.browser, status.browserVersion].filter(Boolean).join(" ") : "—";
  $("sent").textContent = String(status.sent ?? 0);
  $("queued").textContent = String(status.queued ?? 0);
  $("private").textContent = privateText(status);
  $("downloads").textContent = downloadsText(status);
  $("grantDownloads").hidden = limited || !(status.policyKnown && status.policy?.recordDownloads && status.downloadsAllowed === false);
  // Chrome's own message stays as is; the helper's technical detail (if it reported one before exiting) follows it
  const errorText = [status.lastError, status.hostError?.message].filter(Boolean).join(" — ");
  const showError = !status.connected && Boolean(errorText);
  $("error").textContent = errorText;
  $("error").hidden = !showError;
  $("errorLabel").hidden = !showError;
  renderCounts(status.stats);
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

// chrome.permissions.request only works from an extension page, in response to a click
$("grantDownloads").addEventListener("click", async () => {
  try {
    await chrome.permissions.request({ permissions: ["downloads"] });
  } catch {
    // The user dismissed the prompt or the browser refused
  }
  refresh("permissionsChanged");
});

refresh();
setInterval(refresh, 2000);
