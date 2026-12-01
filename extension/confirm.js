const id = new URLSearchParams(location.search).get("id");
const $ = (s) => document.getElementById(s);

function el(tag, text, className) {
  const e = document.createElement(tag);
  if (text != null) e.textContent = text; // always text, never HTML: content is untrusted
  if (className) e.className = className;
  return e;
}

/** The longest message that can be sent (SEND_MAX_CHARS in background.js). */
const SEND_MAX_CHARS = 28_000;

const KIND = { oneOnOne: "Chat", group: "Group chat", meeting: "Meeting chat", channel: "Channel", self: "Notes to self" };

async function load() {
  const res = await chrome.runtime.sendMessage({ type: "confirm:get", id });
  const main = $("main");
  main.textContent = "";
  if (!res || res.error) {
    main.append(el("p", res?.error ?? "This request has expired."));
    $("send").disabled = true;
    return;
  }
  const r = res.request;
  const dl = el("dl");
  const add = (k, v) => v && dl.append(el("dt", k), el("dd", v));
  const who = (r.people ?? []).map((p) => (p.email ? `${p.name} <${p.email}>` : p.name)).join("\n");
  if (r.newChat) {
    add(r.people.length > 1 ? "New group chat" : "New chat", who);
    add("Title", r.newChat.title);
  } else {
    add(KIND[r.conversation.kind] ?? "To", r.conversation.title ?? r.conversation.id);
    if (r.existingChat) add("With", who);
    if (r.conversation.title) add("Id", r.conversation.id);
  }
  add("Subject", r.subject);
  main.append(dl);
  if (r.replyingTo) {
    const who = r.replyingTo.from?.name ? `${r.replyingTo.from.name}: ` : "";
    main.append(el("strong", "In reply to"), el("div", `${who}${(r.replyingTo.text ?? `message ${r.replyingTo.id}`).slice(0, 600)}`, "quote"));
  }
  // A send to others can be edited before it goes out; a note to yourself is shown as written.
  if (r.conversation?.kind === "self") {
    main.append(el("strong", "Message"), el("pre", r.text));
  } else {
    const box = el("textarea");
    box.id = "text";
    box.value = r.text;
    box.maxLength = SEND_MAX_CHARS;
    box.setAttribute("aria-label", "Message");
    const state = el("span", "You can edit the message before sending.", "note");
    const undo = el("button", "Undo edits", "link");
    undo.type = "button";
    undo.hidden = true;
    // A textarea reads CR LF and a lone CR back as LF: that alone isn't an edit.
    const original = r.text.replace(/\r\n?/g, "\n");
    const update = () => {
      if (sending) return;
      const changed = box.value !== original;
      state.textContent = changed ? "Edited: your version will be sent." : "You can edit the message before sending.";
      state.className = changed ? "edited" : "note";
      undo.hidden = !changed;
      $("send").disabled = !box.value.trim();
      $("status").textContent = "";
    };
    undo.addEventListener("click", () => {
      if (sending) return;
      box.value = r.text;
      update();
      box.focus();
    });
    box.addEventListener("input", update);
    const head = el("div", null, "msghead");
    head.append(el("strong", "Message"), state, undo);
    main.append(head, box);
  }
  $("send").disabled = false;
}

/** Set once Send or Don't send was clicked: the text can't change and Send stays off from then on. */
let sending = false;

async function decide(approve) {
  sending = true;
  $("send").disabled = $("cancel").disabled = true;
  const box = $("text");
  if (box) box.readOnly = true;
  $("status").textContent = approve ? "Sending…" : "";
  // The message box's text, when the window has one: what the user chose to send.
  const text = approve ? $("text")?.value : undefined;
  const res = await chrome.runtime.sendMessage({ type: "confirm:decide", id, approve, ...(text === undefined ? {} : { text }) });
  if (res && !res.ok) {
    $("status").textContent = res.error;
    // A refused edit leaves the request waiting: let the user fix it and send again.
    if (res.editRefused) {
      sending = false;
      if (box) box.readOnly = false;
      $("send").disabled = !box?.value.trim();
      $("cancel").disabled = false;
    }
  }
  // On success the background closes this window.
}

$("send").addEventListener("click", () => decide(true));
$("cancel").addEventListener("click", () => decide(false));
load();
