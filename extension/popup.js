const $ = (id) => document.getElementById(id);

const LABELS = {
  connected: "Connected to MCP server",
  connecting: "Connecting…",
  disconnected: "Waiting for mcp-teams (start your AI client)",
  unauthorized: "Refused by mcp-teams",
};

async function refresh() {
  const s = await chrome.runtime.sendMessage({ type: "popup:status" });
  if (!s) return;
  $("version").textContent = `v${s.version}`;
  $("state").className = `state ${s.state}`;
  $("state").textContent = LABELS[s.state] ?? s.state;
  if (s.lastError && s.state !== "connected") $("state").textContent += ` — ${s.lastError}`;
  // #217: e.g. the native host handed over a new pairing token (never the token itself).
  if (s.notice && s.state === "connected") $("state").textContent += ` — ${s.notice}`;
}

// What the token field showed when the popup opened: Save writes the token only when it differs.
let shownToken = "";

(async () => {
  const { token, tokenFrom, port } = await chrome.storage.local.get(["token", "tokenFrom", "port"]);
  // #217: a token the native host handed over isn't shown (nor written back by Save over a newer one).
  if (token && tokenFrom !== "native") shownToken = $("token").value = token;
  if (tokenFrom === "native") $("token").placeholder = "paired by the native host";
  if (port) $("port").value = port;
  refresh();
  setInterval(refresh, 1500);
})();

$("save").addEventListener("click", async () => {
  const token = $("token").value.trim();
  const port = Number($("port").value) || undefined;
  // Only what the user changed: a token typed in (or cleared) replaces the saved one, the native host's too.
  const items = token === shownToken ? { port } : { token, tokenFrom: "popup", port };
  await chrome.storage.local.set(items);
  if (items.token !== undefined) shownToken = token;
  $("saved").textContent = "Saved";
  setTimeout(() => ($("saved").textContent = ""), 1500);
});
