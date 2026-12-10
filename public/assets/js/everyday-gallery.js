/*
 * Everyday page: the 3D phone gallery. Screens turn one by one, like pages.
 * Without this script the first screen shows in front and the others stand behind it.
 */
const INTERVAL = 3400;

function init(gallery) {
  const phones = [...gallery.querySelectorAll("[data-phone]")];
  const dots = [...gallery.querySelectorAll("[data-dot]")];
  const caption = gallery.querySelector("[data-caption]");
  const n = phones.length;
  if (n < 2) return;

  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  let active = 0;
  let timer = 0;
  let hovered = false;
  let visible = true;

  const show = (index) => {
    active = (index + n) % n;
    phones.forEach((phone, i) => {
      let pos = i - active;
      if (pos > n / 2) pos -= n;
      if (pos < -n / 2) pos += n;
      phone.dataset.pos = String(Math.max(-2, Math.min(2, pos)));
      phone.setAttribute("aria-hidden", String(pos !== 0));
    });
    dots.forEach((dot, i) => dot.setAttribute("aria-current", String(i === active)));
    if (caption) caption.textContent = phones[active].dataset.label || "";
  };

  const stop = () => { clearInterval(timer); timer = 0; };
  const start = () => {
    stop();
    if (reduced.matches || hovered || !visible || document.hidden) return;
    timer = setInterval(() => show(active + 1), INTERVAL);
  };

  phones.forEach((phone, i) => phone.addEventListener("click", () => { show(i); start(); }));
  dots.forEach((dot, i) => dot.addEventListener("click", () => { show(i); start(); }));
  gallery.addEventListener("pointerenter", () => { hovered = true; stop(); });
  gallery.addEventListener("pointerleave", () => { hovered = false; start(); });
  gallery.addEventListener("focusin", () => { hovered = true; stop(); });
  gallery.addEventListener("focusout", () => { hovered = false; start(); });
  document.addEventListener("visibilitychange", start);
  reduced.addEventListener?.("change", start);
  new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; start(); }).observe(gallery);

  gallery.classList.add("is-live");
  show(0);
  start();
}

document.querySelectorAll("[data-ed-gallery]").forEach(init);
