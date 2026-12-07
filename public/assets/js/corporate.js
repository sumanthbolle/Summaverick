/*
 * Corporate surface progressive enhancement.
 * Every page remains complete without this module: motion, navigation polish,
 * and the sample workflow are enhancements to already-rendered HTML.
 */

import { initStory } from "./story.js";

let started = false;

const reducedMotion = () =>
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

function initYear() {
  document.querySelectorAll("[data-year]").forEach((year) => {
    year.textContent = String(new Date().getFullYear());
  });
}

function initNavigation() {
  const nav = document.querySelector("#nav");
  const toggle = document.querySelector("#nav-toggle");
  const panel = document.querySelector("#nav-panel");
  if (!nav) return;

  let open = false;
  const updateScrolled = () => {
    nav.setAttribute("data-scrolled", String(window.scrollY > 10));
  };
  updateScrolled();
  window.addEventListener("scroll", updateScrolled, { passive: true });

  if (!toggle || !panel) return;
  const focusable = () => [
    ...panel.querySelectorAll("a[href], button:not([disabled])"),
  ];
  const setOpen = (next, restoreFocus = false) => {
    open = next;
    document.body.toggleAttribute("data-nav-open", open);
    toggle.setAttribute("aria-expanded", String(open));
    panel.hidden = !open;
    if (open) focusable()[0]?.focus();
    if (!open && restoreFocus) toggle.focus();
  };

  toggle.addEventListener("click", () => setOpen(!open, open));
  panel.addEventListener("click", (event) => {
    if (event.target.closest("a")) setOpen(false);
  });
  document.addEventListener("keydown", (event) => {
    if (!open) return;
    if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false, true);
      return;
    }
    if (event.key !== "Tab") return;
    const items = focusable();
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });
  window.addEventListener("resize", () => {
    if (open && window.matchMedia("(min-width: 861px)").matches) setOpen(false);
  });
}

/* Pages without hand-placed reveals (the product, enterprise, technology and
 * company pages) get them here: every block after the hero, and the items of
 * each grid one after another, so the pages come in as they are read. */
function tagReveals() {
  if (document.querySelector("[data-reveal]")) return;
  const main = document.querySelector("main");
  if (!main) return;
  const sections = [...main.querySelectorAll(":scope > section")].slice(1);
  for (const section of sections) {
    // Interactive areas (the document workspace) show and hide their own panels: no reveals there.
    if (section.hasAttribute("data-no-reveal")) continue;
    const container = section.querySelector(".container") ?? section;
    for (const block of container.children) {
      const items = [...block.children].filter((c) => c.matches("article, li, details, .card, [class*='card'], [class*='item'], tr"));
      if (items.length >= 2 && block.children.length === items.length) {
        items.forEach((item, n) => {
          item.setAttribute("data-reveal", "");
          item.dataset.revealDelay = String(Math.min(n, 6) * 70);
        });
      } else {
        block.setAttribute("data-reveal", "");
      }
    }
  }
}

function initReveals() {
  if (reducedMotion() || !("IntersectionObserver" in window)) return;
  tagReveals();
  const targets = [...document.querySelectorAll("[data-reveal]")];
  if (!targets.length) return;
  // Below the fold, start faded so nothing shows at full strength and then dips.
  for (const t of targets) if (t.getBoundingClientRect().top > window.innerHeight) t.style.opacity = "0.12";

  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.animate(
          [
            { opacity: 0.12, transform: "translateY(18px)" },
            { opacity: 1, transform: "translateY(0)" },
          ],
          {
            duration: 680,
            delay: Number(entry.target.dataset.revealDelay ?? 0),
            easing: "cubic-bezier(.22,1,.36,1)",
            fill: "both",
          },
        );
        observer.unobserve(entry.target);
      }
    },
    { rootMargin: "0px 0px -8%", threshold: 0.08 },
  );
  targets.forEach((target) => observer.observe(target));
}

function initArchitectureFlow() {
  const shell = document.querySelector(".architecture-shell");
  if (!shell || reducedMotion() || !("IntersectionObserver" in window)) return;
  const nodes = [...shell.querySelectorAll(".architecture-flow li")];
  const observer = new IntersectionObserver(
    ([entry]) => {
      if (!entry?.isIntersecting) return;
      nodes.forEach((node, index) => {
        node.animate(
          [
            { borderColor: "rgba(51,214,255,0.08)", transform: "translateY(8px)" },
            { borderColor: "rgba(51,214,255,0.28)", offset: 0.58 },
            { borderColor: "rgba(255,255,255,0.1)", transform: "translateY(0)" },
          ],
          {
            delay: index * 110,
            duration: 700,
            easing: "cubic-bezier(.22,1,.36,1)",
          },
        );
      });
      observer.disconnect();
    },
    { threshold: 0.3 },
  );
  observer.observe(shell);
}

function initAgentScenarios() {
  document.querySelectorAll("[data-agent-demo]").forEach((demo) => {
    const button = demo.querySelector("[data-agent-run]");
    const status = demo.querySelector("[data-agent-status]");
    const steps = [...demo.querySelectorAll("[data-step]")];
    if (!button || !status || !steps.length) return;

    let timers = [];
    const clear = () => {
      timers.forEach(window.clearTimeout);
      timers = [];
      steps.forEach((step) => step.classList.remove("is-active", "is-complete"));
      button.disabled = false;
      button.textContent = "Play illustrative workflow";
    };
    const finish = () => {
      steps.forEach((step) => {
        step.classList.remove("is-active");
        step.classList.add("is-complete");
      });
      button.disabled = false;
      button.textContent = "Replay illustrative workflow";
      status.textContent =
        "Illustrative workflow complete. No external systems are contacted.";
    };
    const play = () => {
      clear();
      button.disabled = true;
      button.textContent = "Playing sample…";
      status.textContent = "Running a local visual simulation with sample data.";
      if (reducedMotion()) {
        finish();
        return;
      }
      steps.forEach((step, index) => {
        timers.push(
          window.setTimeout(() => {
            steps.forEach((item, itemIndex) => {
              item.classList.toggle("is-active", itemIndex === index);
              item.classList.toggle("is-complete", itemIndex < index);
            });
            status.textContent = `${step.querySelector("strong")?.textContent || "Step"} — sample only.`;
            if (index === steps.length - 1) {
              timers.push(window.setTimeout(finish, 650));
            }
          }, index * 620),
        );
      });
    };
    button.addEventListener("click", play);
  });
}

function supportsWebGL() {
  try {
    const probe = document.createElement("canvas");
    return Boolean(
      window.WebGL2RenderingContext &&
        (probe.getContext("webgl2") || probe.getContext("webgl")),
    );
  } catch {
    return false;
  }
}

function initLazyHero() {
  const canvas = document.querySelector("#brand-canvas");
  const hero = document.querySelector(".corporate-hero");
  const toggle = document.querySelector("[data-motion-toggle]");
  const connection = navigator.connection;
  if (
    !canvas ||
    !hero ||
    reducedMotion() ||
    connection?.saveData ||
    window.innerWidth <= 720 ||
    !supportsWebGL()
  ) {
    canvas?.setAttribute("hidden", "");
    return;
  }

  let loading = false;
  const load = async () => {
    if (loading) return;
    loading = true;
    try {
      const { initHeroScene } = await import("./hero-scene.js");
      initHeroScene(canvas, { hero, toggle });
    } catch (error) {
      canvas.setAttribute("hidden", "");
      console.warn("Decorative hero scene unavailable; static artwork retained.", error);
    }
  };

  if (!("IntersectionObserver" in window)) {
    load();
    return;
  }
  const observer = new IntersectionObserver(
    ([entry]) => {
      if (!entry?.isIntersecting) return;
      observer.disconnect();
      load();
    },
    { rootMargin: "180px" },
  );
  observer.observe(hero);
}

/* Light and dark: the system's choice by default, the nav toggle to override it.
 * The choice is stored under the same key as the rest of the site (sv-theme), and
 * a tiny script in each page head applies it before first paint. */
const THEME_KEY = "sv-theme";

function resolvedTheme() {
  try {
    const stored = localStorage.getItem(THEME_KEY);
    if (stored === "light" || stored === "dark") return stored;
  } catch (e) {}
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function initTheme() {
  const btn = document.querySelector("#theme-toggle");
  if (!btn) return;
  const paint = () => {
    btn.setAttribute("aria-label", resolvedTheme() === "dark" ? "Switch to light appearance" : "Switch to dark appearance");
  };
  btn.addEventListener("click", () => {
    const next = resolvedTheme() === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch (e) {}
    paint();
  });
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", paint);
  paint();
}

export function initCorporateExperience() {
  if (started) return;
  started = true;
  initYear();
  initTheme();
  initNavigation();
  initReveals();
  initArchitectureFlow();
  initAgentScenarios();
  initLazyHero();
  initStory();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initCorporateExperience, {
    once: true,
  });
} else {
  initCorporateExperience();
}
