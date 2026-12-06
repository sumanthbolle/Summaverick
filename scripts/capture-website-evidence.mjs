/**
 * Capture the local corporate-site evidence package with installed Chrome.
 * Usage: node scripts/capture-website-evidence.mjs [base-url]
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright-core";

const base = process.argv[2] || "http://127.0.0.1:8787";
const root = resolve("artifacts/website-handover");
const afterDir = join(root, "after");
const recordingDir = join(root, "recordings");
const performanceDir = join(root, "performance");
const rawVideoDir = await mkdtemp(join(tmpdir(), "summaverick-videos-"));

await Promise.all([
  mkdir(afterDir, { recursive: true }),
  mkdir(recordingDir, { recursive: true }),
  mkdir(performanceDir, { recursive: true }),
]);

const browser = await chromium.launch({ channel: "chrome", headless: true });
const results = { base, capturedAt: new Date().toISOString(), viewports: {}, flows: {} };

function observeErrors(page, label) {
  const errors = [];
  page.on("pageerror", (error) => errors.push(`page: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(`console: ${message.text()}`);
  });
  return () => {
    if (errors.length) throw new Error(`${label}: ${errors.join(" | ")}`);
    return errors;
  };
}

async function captureViewport(width, height) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: "dark",
  });
  const page = await context.newPage();
  const assertNoErrors = observeErrors(page, `${width}px screenshot`);
  await page.goto(base, { waitUntil: "networkidle" });
  await page.waitForTimeout(width > 720 ? 1800 : 700);
  const metrics = await page.evaluate(() => ({
    innerWidth: window.innerWidth,
    scrollWidth: document.documentElement.scrollWidth,
    h1Count: document.querySelectorAll("h1").length,
    webglReady: document.querySelector("#brand-canvas")?.classList.contains("is-ready") ?? false,
  }));
  if (metrics.scrollWidth > metrics.innerWidth) {
    throw new Error(`${width}px horizontal overflow: ${metrics.scrollWidth}px`);
  }
  if (metrics.h1Count !== 1) throw new Error(`${width}px expected one h1`);
  await page.screenshot({
    path: join(afterDir, `home-${width}-full.png`),
    fullPage: true,
  });
  results.viewports[width] = metrics;
  assertNoErrors();
  await context.close();
}

async function smoothScroll(page, selector, wait = 1050) {
  await page.locator(selector).evaluate((element) => {
    const top = element.getBoundingClientRect().top + window.scrollY - 52;
    window.scrollTo({ top, behavior: "smooth" });
  });
  await page.waitForTimeout(wait);
}

async function recordDesktop() {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    colorScheme: "dark",
    recordVideo: { dir: rawVideoDir, size: { width: 1440, height: 900 } },
  });
  const page = await context.newPage();
  const assertNoErrors = observeErrors(page, "desktop recording");
  const video = page.video();
  await page.goto(base, { waitUntil: "networkidle" });
  await page.waitForTimeout(1800);
  await smoothScroll(page, "#vision");
  await smoothScroll(page, "#products", 1250);
  await smoothScroll(page, "#enterprise", 1000);
  await page.locator("[data-agent-run]").click();
  await page.waitForTimeout(4500);
  await smoothScroll(page, "#technology", 1400);
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "smooth" }));
  await page.waitForTimeout(1200);
  const motionToggle = page.locator("[data-motion-toggle]");
  if (await motionToggle.isVisible()) {
    await motionToggle.click();
    await page.waitForTimeout(700);
  }
  assertNoErrors();
  await context.close();
  await video?.saveAs(join(recordingDir, "desktop-corporate-flow.webm"));
  results.flows.desktop = "landing, scroll story, Everyday, scenario, architecture, motion control";
}

async function recordMobile() {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    colorScheme: "dark",
    isMobile: true,
    hasTouch: true,
    recordVideo: { dir: rawVideoDir, size: { width: 390, height: 844 } },
  });
  const page = await context.newPage();
  const assertNoErrors = observeErrors(page, "mobile recording");
  const video = page.video();
  await page.goto(base, { waitUntil: "networkidle" });
  await page.waitForTimeout(800);
  await page.locator("#nav-toggle").focus();
  await page.keyboard.press("Enter");
  await page.waitForTimeout(850);
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await page.waitForTimeout(450);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(600);
  await smoothScroll(page, "#products", 1200);
  await smoothScroll(page, "#enterprise", 1100);
  await smoothScroll(page, "#technology", 1300);
  assertNoErrors();
  await context.close();
  await video?.saveAs(join(recordingDir, "mobile-corporate-flow.webm"));
  results.flows.mobile = "keyboard menu, Everyday, enterprise and mobile architecture";
}

async function recordReducedMotion() {
  const context = await browser.newContext({
    viewport: { width: 1024, height: 768 },
    colorScheme: "dark",
    reducedMotion: "reduce",
    recordVideo: { dir: rawVideoDir, size: { width: 1024, height: 768 } },
  });
  const page = await context.newPage();
  const assertNoErrors = observeErrors(page, "reduced-motion recording");
  const video = page.video();
  await page.goto(base, { waitUntil: "networkidle" });
  await page.waitForTimeout(700);
  const state = await page.evaluate(() => ({
    canvasDisplay: getComputedStyle(document.querySelector("#brand-canvas")).display,
    hiddenRevealCount: [...document.querySelectorAll("[data-reveal]")].filter(
      (element) => Number.parseFloat(getComputedStyle(element).opacity) < 1,
    ).length,
  }));
  if (state.canvasDisplay !== "none" || state.hiddenRevealCount !== 0) {
    throw new Error(`reduced-motion fallback failed: ${JSON.stringify(state)}`);
  }
  await page.screenshot({ path: join(afterDir, "reduced-motion-1024.png") });
  await smoothScroll(page, "#products", 700);
  await smoothScroll(page, "#enterprise", 700);
  await smoothScroll(page, "#technology", 700);
  assertNoErrors();
  await context.close();
  await video?.saveAs(join(recordingDir, "reduced-motion-flow.webm"));
  results.flows.reducedMotion = state;
}

async function captureKeyboardFocus() {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    colorScheme: "dark",
  });
  const page = await context.newPage();
  await page.goto(base, { waitUntil: "networkidle" });
  await page.locator("#nav-toggle").focus();
  await page.keyboard.press("Enter");
  await page.waitForTimeout(250);
  await page.screenshot({ path: join(afterDir, "keyboard-menu-focus-390.png") });
  await context.close();
}

async function verifyRoutesAt320() {
  const context = await browser.newContext({
    viewport: { width: 320, height: 800 },
    colorScheme: "dark",
  });
  const page = await context.newPage();
  const routes = [
    "/",
    "/products",
    "/products/everyday",
    "/enterprise",
    "/technology",
    "/company",
    "/contact",
    "/insights",
    "/privacy",
    "/terms",
  ];
  const routeResults = {};
  for (const route of routes) {
    await page.goto(`${base}${route}`, { waitUntil: "networkidle" });
    const state = await page.evaluate(() => ({
      innerWidth: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
      h1Count: document.querySelectorAll("h1").length,
    }));
    if (state.scrollWidth > state.innerWidth || state.h1Count !== 1) {
      throw new Error(`320px route failure ${route}: ${JSON.stringify(state)}`);
    }
    routeResults[route] = state;
  }
  results.routesAt320 = routeResults;
  await context.close();
}

async function verifyFallbacks() {
  const saveDataContext = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    colorScheme: "dark",
  });
  await saveDataContext.addInitScript(() => {
    Object.defineProperty(navigator, "connection", {
      configurable: true,
      value: { saveData: true },
    });
  });
  const saveDataPage = await saveDataContext.newPage();
  await saveDataPage.goto(base, { waitUntil: "networkidle" });
  const saveData = await saveDataPage.evaluate(() => ({
    canvasHidden: document.querySelector("#brand-canvas")?.hasAttribute("hidden"),
    threeLoaded: performance
      .getEntriesByType("resource")
      .some((entry) => entry.name.includes("three.module.min.js")),
    h1Visible: document.querySelector("h1")?.getBoundingClientRect().height > 0,
  }));
  if (!saveData.canvasHidden || saveData.threeLoaded || !saveData.h1Visible) {
    throw new Error(`Save-Data fallback failed: ${JSON.stringify(saveData)}`);
  }
  await saveDataContext.close();

  const lossContext = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    colorScheme: "dark",
  });
  const lossPage = await lossContext.newPage();
  await lossPage.goto(base, { waitUntil: "networkidle" });
  await lossPage.waitForSelector("#brand-canvas.is-ready");
  const extensionAvailable = await lossPage.evaluate(() => {
    const canvas = document.querySelector("#brand-canvas");
    const gl = canvas?.getContext("webgl2");
    const extension = gl?.getExtension("WEBGL_lose_context");
    extension?.loseContext();
    return Boolean(extension);
  });
  await lossPage.waitForTimeout(300);
  const contextLoss = await lossPage.evaluate(() => ({
    canvasHidden: document.querySelector("#brand-canvas")?.hasAttribute("hidden"),
    staticLogoVisible:
      document.querySelector(".brand-stage img")?.getBoundingClientRect().height > 0,
    h1Visible: document.querySelector("h1")?.getBoundingClientRect().height > 0,
  }));
  if (
    !extensionAvailable ||
    !contextLoss.canvasHidden ||
    !contextLoss.staticLogoVisible ||
    !contextLoss.h1Visible
  ) {
    throw new Error(`WebGL-loss fallback failed: ${JSON.stringify(contextLoss)}`);
  }
  await lossContext.close();

  const noScriptContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
    colorScheme: "dark",
    javaScriptEnabled: false,
  });
  const noScriptPage = await noScriptContext.newPage();
  await noScriptPage.goto(base, { waitUntil: "networkidle" });
  await noScriptPage.screenshot({
    path: join(afterDir, "no-javascript-navigation-390.png"),
  });
  const noScript = await noScriptPage.evaluate(() => {
    const navBottom =
      document.querySelector(".corporate-nav")?.getBoundingClientRect().bottom ?? 0;
    const firstContentTop =
      document.querySelector("main .kicker")?.getBoundingClientRect().top ?? 0;
    return {
      h1Visible: document.querySelector("h1")?.getBoundingClientRect().height > 0,
      primaryCtaVisible:
        document.querySelector('.hero-actions a[href="/products"]')?.getBoundingClientRect()
          .height > 0,
      staticLogoVisible:
        document.querySelector(".brand-stage img")?.getBoundingClientRect().height > 0,
      visiblePrimaryNavLinks: [
        ...document.querySelectorAll(".corporate-nav .nav-links a"),
      ].filter((link) => link.getBoundingClientRect().height > 0).length,
      contactCtaVisible:
        document.querySelector(".corporate-nav .nav-cta")?.getBoundingClientRect()
          .height > 0,
      contentClearsNavigation: firstContentTop >= navBottom,
    };
  });
  if (
    !noScript.h1Visible ||
    !noScript.primaryCtaVisible ||
    !noScript.staticLogoVisible ||
    noScript.visiblePrimaryNavLinks < 4 ||
    !noScript.contactCtaVisible ||
    !noScript.contentClearsNavigation
  ) {
    throw new Error(`no-JavaScript fallback failed: ${JSON.stringify(noScript)}`);
  }
  await noScriptContext.close();
  results.fallbacks = { saveData, contextLoss, noScript };
}

try {
  for (const [width, height] of [
    [390, 844],
    [768, 1024],
    [1024, 768],
    [1440, 900],
  ]) {
    await captureViewport(width, height);
  }
  await captureKeyboardFocus();
  await verifyRoutesAt320();
  await verifyFallbacks();
  await recordDesktop();
  await recordMobile();
  await recordReducedMotion();
  await writeFile(
    join(performanceDir, "browser-qa.json"),
    `${JSON.stringify(results, null, 2)}\n`,
  );
} finally {
  await browser.close();
  await rm(rawVideoDir, { recursive: true, force: true });
}

console.log(JSON.stringify(results, null, 2));
