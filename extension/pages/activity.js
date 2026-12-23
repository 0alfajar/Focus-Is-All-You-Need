const $ = (id) => document.getElementById(id);
const periods = [...document.querySelectorAll("[data-period]")];
const modes = [...document.querySelectorAll("[data-mode]")];
const permission = { permissions: ["tabs", "idle"] };
const dayFormat = new Intl.DateTimeFormat(undefined, { weekday: "short" });
const fullDateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "full" });

let activity;
let period = "today";
let mode = "focused";
let busy = false;

function duration(ms, short = false) {
  if (ms === 0) return "0m";
  if (ms < 1000) return "<1s";
  if (ms < 60_000) return short ? "<1m" : `${Math.floor(ms / 1000)}s`;
  const minutes = Math.floor(ms / 60_000);
  const hours = Math.floor(minutes / 60);
  if (!hours) return `${minutes}m`;
  const remainder = minutes % 60;
  if (!remainder) return `${hours}h`;
  return short ? `${hours}h${remainder}m` : `${hours}h ${remainder}m`;
}

function updateReport() {
  const includePlayback = mode === "playback";
  const days = activity.days.map(({ date, sites, playback }) => {
    const focused = Object.values(sites).reduce((sum, time) => sum + time, 0);
    const timeBySite = new Map(Object.entries(sites));
    if (includePlayback) {
      for (const [site, time] of Object.entries(playback.sites)) {
        timeBySite.set(site, (timeBySite.get(site) ?? 0) + time);
      }
    }
    return {
      date: new Date(`${date}T12:00:00`),
      sites: timeBySite,
      total: focused + (includePlayback ? playback.additionalMs : 0),
      hasData: focused > 0 || playback.additionalMs > 0,
    };
  });
  const hasData = days.some((day) => day.hasData);
  $("report").hidden = !(activity.hasPermission || hasData);
  $("clearData").disabled = !hasData || busy;
  for (const button of modes) button.setAttribute("aria-pressed", String(button.dataset.mode === mode));

  const max = Math.max(1, ...days.map((day) => day.total));
  $("days").replaceChildren(...days.map(({ date, total }, i) => {
    const today = i === days.length - 1;
    const row = document.createElement("li");
    const value = document.createElement("span");
    const bar = document.createElement("span");
    const label = document.createElement("span");
    row.classList.toggle("today", today);
    row.setAttribute("aria-label", `${fullDateFormat.format(date)}, ${duration(total)}`);
    value.className = "barValue num";
    value.textContent = duration(total, true);
    value.title = duration(total);
    bar.className = "bar";
    bar.style.setProperty("--share", `${(total / max) * 100}%`);
    label.className = "day";
    label.textContent = today ? "Today" : dayFormat.format(date);
    row.append(value, bar, label);
    return row;
  }));

  const siteTotals = new Map();
  const selectedDays = period === "today" ? days.slice(-1) : days;
  for (const day of selectedDays) {
    for (const [site, time] of day.sites) {
      siteTotals.set(site, (siteTotals.get(site) ?? 0) + time);
    }
  }
  const sites = [...siteTotals].sort(([a, aTime], [b, bTime]) => bTime - aTime || a.localeCompare(b));
  const total = selectedDays.reduce((sum, day) => sum + day.total, 0);
  const range = period === "today" ? "today" : "in the last 7 days";
  $("totalLabel").textContent = includePlayback
    ? `Time ${range} with background playback`
    : `Focused browsing ${range}`;
  $("overlapNote").hidden = !(includePlayback && total);
  $("empty").textContent = includePlayback && !activity.playbackEnabled
    ? "No activity for this period. Turn on background playback to start recording it."
    : "No browsing activity recorded for this period.";
  $("total").textContent = duration(total);
  $("empty").hidden = total !== 0;

  $("sites").replaceChildren(...sites.map(([site, time]) => {
    const row = document.createElement("li");
    const hostname = document.createElement("span");
    const amount = document.createElement("span");
    const track = document.createElement("span");
    const bar = document.createElement("span");
    hostname.className = "siteName";
    hostname.textContent = site;
    amount.className = "num";
    amount.textContent = duration(time);
    track.className = "track";
    track.setAttribute("aria-hidden", "true");
    bar.style.setProperty("--share", `${(time / sites[0][1]) * 100}%`);
    track.append(bar);
    row.append(hostname, amount, track);
    return row;
  }));
}

function render() {
  if (!activity) return;
  const { enabled, hasPermission } = activity;
  $("tracking").hidden = false;
  $("trackingStatus").textContent = enabled ? "Tracking is on" : hasPermission ? "Tracking is paused" : "Tracking is off";
  $("trackingHelp").textContent = hasPermission
    ? "Focused browsing counts time on the selected tab while the browser is focused and your device is active."
    : "Allow tab and idle access to measure how much time you spend on each site.";
  $("toggleTracking").textContent = enabled ? "Pause tracking" : hasPermission ? "Resume tracking" : "Enable tracking";
  $("toggleTracking").disabled = busy;
  $("playbackSetting").hidden = !hasPermission;
  $("trackPlayback").checked = activity.playbackEnabled;
  $("trackPlayback").disabled = busy;
  updateReport();
}

async function request(message) {
  const result = await send(message);
  if (!result || result.error) throw new Error(result?.error ?? "Browsing activity is unavailable");
  activity = result;
}

async function run(action) {
  if (busy) return;
  busy = true;
  $("error").hidden = true;
  $("toggleTracking").disabled = true;
  $("clearData").disabled = true;
  $("trackPlayback").disabled = true;
  try {
    await action();
  } catch {
    $("error").textContent = "Couldn’t update browsing activity. Try again.";
    $("error").hidden = false;
  } finally {
    busy = false;
    render();
  }
}

$("toggleTracking").addEventListener("click", () => run(async () => {
  const enabled = !activity.enabled;
  if (enabled && !activity.hasPermission && !await chrome.permissions.request(permission)) {
    $("error").textContent = "Tracking is off. You can enable it whenever you’re ready.";
    $("error").hidden = false;
    return;
  }
  await request({ type: "setBrowsingTracking", enabled });
}));

$("trackPlayback").addEventListener("change", () => run(async () => {
  const enabled = $("trackPlayback").checked;
  await request({ type: "setBrowsingPlayback", enabled });
  if (activity.playbackEnabled) mode = "playback";
}));

for (const button of modes) {
  button.addEventListener("click", () => {
    mode = button.dataset.mode;
    updateReport();
  });
}

for (const button of periods) {
  button.addEventListener("click", () => {
    period = button.dataset.period;
    for (const option of periods) option.setAttribute("aria-pressed", String(option === button));
    updateReport();
  });
}

const dialog = $("clearDialog");
$("clearData").addEventListener("click", () => {
  dialog.returnValue = "";
  dialog.showModal();
});
dialog.addEventListener("close", () => {
  if (dialog.returnValue === "clear") run(() => request({ type: "clearBrowsingActivity" }));
});

function load() {
  return run(() => request({ type: "getBrowsingActivity" }));
}
chrome.permissions.onRemoved.addListener(({ permissions }) => {
  if (permissions?.some((name) => permission.permissions.includes(name))) load();
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) load();
});

load();
