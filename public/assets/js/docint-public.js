/*
 * docint-public.js — pages for people outside the firm: the client
 * questionnaire (/document-intelligence/q/<token>) and signing
 * (/document-intelligence/sign/<token>). The token is read from the path and
 * sent only to this origin. Text is written with textContent.
 */
import { buildForm, el } from "./docint-form.js";

const $ = (s) => document.querySelector(s);
const [, , kind, token] = location.pathname.split("/");
const base = `/api/docint/public/${kind === "sign" ? "sign" : "q"}/${encodeURIComponent(token ?? "")}`;

async function call(path = "", opts = {}) {
  const res = await fetch(base + path, { credentials: "same-origin", ...opts });
  const body = (res.headers.get("content-type") || "").includes("json") ? await res.json() : null;
  if (!res.ok) throw new Error(body?.message || "Something went wrong.");
  return body;
}
const say = (t, k = "") => {
  const n = $("[data-pub-notice]");
  n.textContent = t;
  n.dataset.kind = k;
};

async function questionnaire() {
  const v = await call();
  $("[data-pub-title]").textContent = v.title;
  $("[data-pub-intro]").textContent = `${v.firm} needs these details to prepare your documents. You can save and come back until you submit.`;
  if (v.submittedAt) say("Thank you — your details were submitted. You can still correct them below and submit again.");
  const form = buildForm($("[data-pub-form]"), { fields: v.fields, lists: v.lists, values: v.values, onChange: () => ($("[data-pub-submit]").disabled = !form.complete()) });
  $("[data-pub-submit]").disabled = !form.complete();
  const send = async (submit) => {
    try {
      await call("", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ values: form.values, submit }) });
      say(submit ? `Thank you — ${v.firm} has your details.` : "Saved. You can come back to this link later.");
    } catch (e) {
      say(e.message, "error");
    }
  };
  $("[data-pub-save]").onclick = () => send(false);
  $("[data-pub-submit]").onclick = () => send(true);
  $("[data-pub-questionnaire]").hidden = false;
}

async function signing() {
  const v = await call();
  $("[data-pub-title]").textContent = v.title;
  $("[data-pub-intro]").textContent = `${v.firm} has asked you, ${v.signer.name}, to review and sign these documents.`;
  $("[data-pub-docs]").replaceChildren(...v.documents.map((d) => el("li", { class: "docint-row" }, el("span", { class: "docint-file-name", text: d.name }), el("a", { class: "btn btn-ghost", href: `${base}/files/${d.id}`, text: "Download to review" }))));
  $("[data-pub-consent-text]").textContent = v.consent;
  $("[data-pub-name-hint]").textContent = `Type your full name exactly as: ${v.signer.name}`;
  if (v.signedAt) {
    say(`You signed these documents on ${new Date(v.signedAt).toLocaleString()}.`);
    $("[data-pub-signform]").hidden = true;
  }
  $("[data-pub-signform]").onsubmit = async (e) => {
    e.preventDefault();
    try {
      const r = await call("", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ typedName: e.target.typed.value, consent: e.target.consent.checked, documentsSha256: v.packageSha256 }) });
      $("[data-pub-signform]").hidden = true;
      say(`Signed on ${new Date(r.signedAt).toLocaleString()}. ${v.firm} has been told. You can close this page.`);
    } catch (err) {
      say(err.message, "error");
    }
  };
  $("[data-pub-sign]").hidden = false;
}

(kind === "sign" ? signing() : questionnaire()).catch((e) => say(e.message, "error"));
