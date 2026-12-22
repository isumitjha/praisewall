// The app's stylesheet and its two scripts, all served by this server: no third-party scripts,
// styles or fonts. Every page works without scripts; the collection page's script only adds
// recording a video in the browser, and the embed's only reports its height to the page around it.

export const STYLE = `:root {
  color-scheme: light dark;
  --bg: #f7f6f2; --fg: #1d1c19; --muted: #66615a; --line: #e2ddd2; --card: #fffefb;
  --accent: #2b5fd9; --accent-fg: #fff; --soft: #ece8de; --ok: #2c7a3f; --warn: #9a5b00; --bad: #a33a32; --star: #c98a00;
  font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #141412; --fg: #ebe8e1; --muted: #a29d92; --line: #2e2c28; --card: #1c1b18;
    --accent: #8fb0ff; --accent-fg: #0f1730; --soft: #27251f; --ok: #7cc98c; --warn: #e3a64a; --bad: #ef8d84; --star: #f2c14e;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); line-height: 1.55; font-size: 15px; }
a { color: var(--accent); }
header.top { border-bottom: 1px solid var(--line); background: var(--card); }
header.top .bar { max-width: 72rem; margin: 0 auto; padding: .6rem 1rem; display: flex; flex-wrap: wrap; align-items: center; gap: .4rem 1.1rem; }
header.top .brand { font-weight: 700; color: var(--fg); text-decoration: none; }
header.top nav { display: flex; gap: .9rem; flex: 1; flex-wrap: wrap; }
header.top nav a { color: var(--muted); text-decoration: none; }
header.top nav a[aria-current] { color: var(--fg); font-weight: 600; }
nav.sub { display: flex; flex-wrap: wrap; gap: .9rem; margin-bottom: 1rem; }
nav.sub a[aria-current] { font-weight: 650; color: var(--fg); }
main { max-width: 72rem; margin: 0 auto; padding: 1.3rem 1rem 3rem; }
main.public { max-width: 44rem; }
main.wide { max-width: 80rem; }
footer { max-width: 72rem; margin: 0 auto; padding: 1rem; color: var(--muted); font-size: .8rem; }
h1 { font-size: 1.55rem; margin: .2rem 0 .5rem; overflow-wrap: anywhere; }
h2 { font-size: 1.1rem; margin: 1.7rem 0 .6rem; }
p { margin: .4rem 0; }
.muted { color: var(--muted); }
.small { font-size: .85rem; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: .9rem 1rem; }
.stack > * + * { margin-top: .8rem; }
.gap { margin-top: .8rem; }
.grid { display: grid; gap: 1rem; grid-template-columns: repeat(auto-fill, minmax(16rem, 1fr)); }
.split { display: grid; gap: 1.4rem; grid-template-columns: minmax(0, 3fr) minmax(16rem, 2fr); align-items: start; }
@media (max-width: 800px) { .split { grid-template-columns: 1fr; } }
.pre { white-space: pre-wrap; overflow-wrap: anywhere; }
form { margin: 0; }
label { display: block; font-size: .86rem; font-weight: 600; margin: .7rem 0 .2rem; }
label.check { display: flex; gap: .5rem; align-items: flex-start; font-weight: 500; }
label.check input { margin-top: .3rem; }
input[type=text], input[type=email], input[type=password], input[type=number], input[type=search], input[type=url], input[type=date], input[type=file], select, textarea {
  width: 100%; font: inherit; color: var(--fg); background: var(--bg); border: 1px solid var(--line); border-radius: 8px; padding: .45rem .55rem;
}
input[type=color] { width: 4rem; height: 2.2rem; padding: 0; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); }
textarea { min-height: 6rem; }
button, .button {
  display: inline-block; font: inherit; font-weight: 600; border: 1px solid var(--accent); background: var(--accent); color: var(--accent-fg);
  border-radius: 9px; padding: .45rem 1rem; cursor: pointer; text-decoration: none; margin-top: .7rem;
}
button.secondary, .button.secondary { background: transparent; color: var(--accent); }
button.danger { background: var(--bad); border-color: var(--bad); color: #fff; }
button.small, .button.small { padding: .15rem .55rem; font-size: .8rem; margin: 0; }
.error { color: var(--bad); font-weight: 600; }
.notice { border-left: 3px solid var(--accent); padding: .45rem .8rem; background: var(--soft); border-radius: 6px; }
.warning { border-left: 3px solid var(--warn); padding: .45rem .8rem; background: var(--soft); border-radius: 6px; }
code, .key { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .88em; overflow-wrap: anywhere; }
.key { display: inline-block; background: var(--soft); border-radius: 6px; padding: .15rem .45rem; user-select: all; }
textarea.code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .8rem; min-height: 9rem; }
.table { overflow-x: auto; border: 1px solid var(--line); border-radius: 10px; background: var(--card); }
table { border-collapse: collapse; width: 100%; font-size: .9rem; }
th, td { text-align: left; padding: .45rem .65rem; border-bottom: 1px solid var(--line); vertical-align: top; }
th { font-size: .76rem; text-transform: uppercase; letter-spacing: .03em; color: var(--muted); }
tr:last-child td { border-bottom: 0; }
.badge { display: inline-block; border-radius: 999px; padding: 0 .5rem; font-size: .74rem; font-weight: 650; border: 1px solid currentColor; white-space: nowrap; }
.s-approved, .s-given { color: var(--ok); }
.s-pending, .s-unconfirmed, .s-none { color: var(--warn); }
.s-rejected, .s-withdrawn { color: var(--bad); }
.tag { display: inline-block; background: var(--soft); border-radius: 6px; padding: 0 .4rem; font-size: .8rem; margin: 0 .2rem .2rem 0; text-decoration: none; color: var(--fg); }
.row { display: flex; flex-wrap: wrap; gap: .6rem; align-items: end; }
.row > * { flex: 1 1 9rem; }
.actions { display: flex; flex-wrap: wrap; gap: .4rem; align-items: center; margin-top: .6rem; }
.inline { display: inline; }
.narrow { max-width: 34rem; }
ul.plain { list-style: none; padding: 0; margin: .3rem 0; }
ul.plain li { padding: .25rem 0; }
.stars { color: var(--star); letter-spacing: .1em; }
.photo { width: 56px; height: 56px; border-radius: 50%; object-fit: cover; }
.logo { max-height: 56px; max-width: 220px; }
video { width: 100%; max-height: 26rem; border-radius: 10px; background: #000; }
.quote { white-space: pre-line; overflow-wrap: anywhere; margin: .5rem 0; }
.who { display: flex; gap: .7rem; align-items: center; }
.tabs { display: flex; flex-wrap: wrap; gap: .3rem; margin: .4rem 0 1rem; }
.tabs a { padding: .25rem .7rem; border-radius: 999px; text-decoration: none; border: 1px solid var(--line); color: var(--fg); }
.tabs a[aria-current] { background: var(--accent); border-color: var(--accent); color: var(--accent-fg); }
/* The collection page: the space's accent colour comes from its own small stylesheet. */
.brand-accent { --accent: var(--space-accent, #2b5fd9); --accent-fg: #fff; }
fieldset.rating { border: 0; padding: 0; margin: .7rem 0 0; }
fieldset.rating legend { font-size: .86rem; font-weight: 600; padding: 0; }
.star-row { display: inline-flex; flex-direction: row-reverse; gap: .15rem; }
.star-row input { position: absolute; opacity: 0; width: 1px; height: 1px; }
.star-row label { margin: 0; font-size: 1.9rem; line-height: 1; color: var(--line); cursor: pointer; font-weight: 400; }
.star-row input:checked ~ label, .star-row label:hover, .star-row label:hover ~ label { color: var(--star); }
.star-row input:focus-visible + label { outline: 2px solid var(--accent); border-radius: 4px; }
.trap, .vh { position: absolute; left: -10000px; width: 1px; height: 1px; overflow: hidden; }
#recorder video { margin-top: .6rem; }
iframe.preview { width: 100%; height: 32rem; border: 1px dashed var(--line); border-radius: 10px; background: transparent; }
`;

/** The collection page's script: records a short video with the browser's own MediaRecorder. */
export const COLLECT_SCRIPT = `"use strict";
(() => {
  const box = document.getElementById("recorder");
  const input = document.getElementById("video");
  const form = document.getElementById("collect");
  if (form) form.addEventListener("submit", () => {
    const b = form.querySelector("button[type=submit]");
    if (b) { b.disabled = true; b.textContent = "Sending…"; }
  });
  if (!box || !input || !window.MediaRecorder || !navigator.mediaDevices || typeof DataTransfer !== "function") return;
  const max = Number(box.dataset.maxSeconds) || 120;
  const live = box.querySelector("video[data-live]");
  const preview = box.querySelector("video[data-preview]");
  const start = box.querySelector("button[data-start]");
  const stop = box.querySelector("button[data-stop]");
  const status = box.querySelector("[data-status]");
  const type = ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm", "video/mp4"].find((t) => MediaRecorder.isTypeSupported(t)) || "";
  let recorder = null;
  let timer = null;
  let url = null;
  box.hidden = false;
  const say = (t) => { status.textContent = t; };
  const finish = () => { if (recorder && recorder.state !== "inactive") recorder.stop(); };
  start.addEventListener("click", async () => {
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } }, audio: true });
    } catch {
      say("The camera or microphone isn't available. You can choose a video file instead.");
      return;
    }
    live.srcObject = stream;
    live.hidden = false;
    preview.hidden = true;
    const chunks = [];
    recorder = new MediaRecorder(stream, type ? { mimeType: type, videoBitsPerSecond: 2500000 } : { videoBitsPerSecond: 2500000 });
    recorder.addEventListener("dataavailable", (e) => { if (e.data.size > 0) chunks.push(e.data); });
    recorder.addEventListener("stop", () => {
      clearInterval(timer);
      for (const t of stream.getTracks()) t.stop();
      live.srcObject = null;
      live.hidden = true;
      const mime = (recorder.mimeType || type || "video/webm").split(";")[0];
      const blob = new Blob(chunks, { type: mime });
      const file = new File([blob], mime === "video/mp4" ? "recording.mp4" : "recording.webm", { type: mime });
      const files = new DataTransfer();
      files.items.add(file);
      input.files = files.files;
      if (url) URL.revokeObjectURL(url);
      url = URL.createObjectURL(blob);
      preview.src = url;
      preview.hidden = false;
      start.hidden = false;
      stop.hidden = true;
      start.textContent = "Record again";
      say("Recorded. It is sent with the form; you can watch it above first.");
    });
    recorder.start(1000);
    start.hidden = true;
    stop.hidden = false;
    let left = max;
    say("Recording: " + left + " seconds left");
    timer = setInterval(() => {
      left -= 1;
      say("Recording: " + left + " seconds left");
      if (left <= 0) finish();
    }, 1000);
  });
  stop.addEventListener("click", finish);
})();
`;

/**
 * The embed's script: tells the page around the iframe how tall the wall is, so it can size the
 * iframe. It posts only to the one origin the server allowed for this embed, never to "*".
 */
export const EMBED_SCRIPT = `"use strict";
(() => {
  const parent = document.body.dataset.parentOrigin;
  if (!parent || window.parent === window) return;
  let last = 0;
  const send = () => {
    const height = Math.ceil(document.documentElement.scrollHeight);
    if (height === last) return;
    last = height;
    window.parent.postMessage({ type: "praisewall:height", height }, parent);
  };
  if (typeof ResizeObserver === "function") new ResizeObserver(send).observe(document.documentElement);
  window.addEventListener("load", send);
  send();
})();
`;
