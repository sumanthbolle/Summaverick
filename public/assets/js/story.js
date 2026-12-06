/*
 * story.js — the typed stories under the homepage headline.
 *
 * "Summaverick …" is followed by one short story at a time: typed out letter
 * by letter, held, erased, then the next one in a different spectrum colour.
 * It is decoration (aria-hidden): the headline and lead carry the meaning.
 * With scripting off, under reduced motion, or before this runs, the first
 * story rests in full. Typing pauses while the tab is hidden or the hero is
 * off screen, and stops the moment reduced motion is turned on.
 */
import { $ } from "./lib/dom.js";

// Each story and its colour (a .text-spectrum variant; "" is the default aurora).
let STORIES = [
  { t: "turns a 50-minute lecture into revision notes.", c: "cyan" },
  { t: "answers “what did Ravi promise?” from your meeting.", c: "warm" },
  { t: "keeps your diary on your iPhone, and only there.", c: "emerald" },
  { t: "runs governed agents across your enterprise systems.", c: "" },
  { t: "remembers the reminder you said out loud on Tuesday.", c: "warm" },
  { t: "connects your data without moving it.", c: "cyan" },
];

const TYPE_MS = 34; // per character
const ERASE_MS = 16;
const HOLD_MS = 2400; // a finished story rests this long
const GAP_MS = 380; // between erasing one and typing the next

export function initStory() {
  const el = $("[data-story]");
  if (!el) return;
  const caret = $("[data-story-caret]");
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
  if (reduce.matches) return; // the first story rests in full
  // A page can bring its own stories: data-stories='[{"t":"…","c":"cyan"}, …]'.
  let own = null;
  try { own = el.dataset.stories ? JSON.parse(el.dataset.stories) : null; } catch { own = null; }
  if (Array.isArray(own) && own.length) STORIES = own.filter((s) => s && typeof s.t === "string");

  let i = 0;
  let shown = STORIES[0].t.length; // the page loads with the first story written
  let erasing = false;
  let timer = 0;
  let visible = true;

  const paint = (story) => {
    el.className = "hero-story__text text-spectrum" + (story.c ? " text-spectrum--" + story.c : "");
  };

  const step = () => {
    timer = 0;
    if (!visible || document.hidden || reduce.matches) return;
    const story = STORIES[i];
    if (!erasing) {
      if (shown < story.t.length) {
        shown += 1;
        el.textContent = story.t.slice(0, shown);
        caret?.classList.add("is-typing");
        timer = window.setTimeout(step, TYPE_MS);
      } else {
        caret?.classList.remove("is-typing");
        erasing = true;
        timer = window.setTimeout(step, HOLD_MS);
      }
      return;
    }
    if (shown > 0) {
      shown -= 1;
      el.textContent = story.t.slice(0, shown);
      caret?.classList.add("is-typing");
      timer = window.setTimeout(step, ERASE_MS);
      return;
    }
    erasing = false;
    i = (i + 1) % STORIES.length;
    paint(STORIES[i]);
    timer = window.setTimeout(step, GAP_MS);
  };

  const resume = () => {
    if (!timer && visible && !document.hidden && !reduce.matches) timer = window.setTimeout(step, GAP_MS);
  };

  document.addEventListener("visibilitychange", resume);
  reduce.addEventListener?.("change", () => {
    if (!reduce.matches) return resume();
    window.clearTimeout(timer);
    timer = 0;
    paint(STORIES[0]);
    el.textContent = STORIES[0].t;
    caret?.classList.remove("is-typing");
  });
  if ("IntersectionObserver" in window) {
    new IntersectionObserver((entries) => {
      visible = entries.some((e) => e.isIntersecting);
      resume();
    }).observe(el);
  }

  erasing = true; // start by holding the first story, then move on
  timer = window.setTimeout(step, HOLD_MS);
}
