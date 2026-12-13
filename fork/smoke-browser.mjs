import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

export async function smokeBrowser({ candidate, origin, credential, scratch, known, knownBytes, threadId, htmlBytes }) {
  const require = createRequire(resolve(candidate, "apps/server/package.json"));
  const { chromium } = require("playwright-core");
  const browser = await chromium.launch({ executablePath: process.env.BFWHT_SMOKE_CHROMIUM });
  try {
    const context = await browser.newContext({ acceptDownloads: true, locale: "en-US" });
    const session = await context.request.post(`${origin}/api/auth/browser-session`, {
      headers: { origin }, data: { credential },
    });
    assert.equal(session.status(), 200, "browser session is established");
    const page = await context.newPage();
    const issued = await context.request.get(`${origin}/api/bfwht/workspace-download/issue?project=gallery-project&path=file.html`);
    assert.equal(issued.status(), 200, "browser can issue a workspace download");
    const { relativeUrl } = await issued.json();
    const fixture = `${origin}/__bfwht_download_smoke__`;
    await page.route(fixture, (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Download smoke</title>" }));
    await page.goto(fixture);
    const galleryQuery = new URLSearchParams({ kind: "project", id: "gallery-project", thread: threadId, attachment: known.id });
    await checkDownload(relativeUrl, "file.html", htmlBytes);
    await checkDownload(`/api/bfwht/gallery?${galleryQuery}`, known.name, knownBytes);
    console.log("Chromium download smoke passed: both HTML responses saved byte-for-byte, with no navigation.");
    if (process.env.BFWHT_SMOKE_GALLERY_UI !== "1") return;

    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
    page.on("requestfailed", (request) => errors.push(`${new URL(request.url()).pathname}: ${request.failure()?.errorText}`));
    page.on("response", (response) => {
      const { pathname } = new URL(response.url());
      if (response.status() >= 400 || pathname.startsWith("/api/") || pathname.startsWith("/.well-known/")) {
        errors.push(`${response.status()} ${pathname} ${response.headers()["content-type"] ?? ""}`);
      }
    });
    page.on("websocket", (socket) => {
      const { pathname } = new URL(socket.url());
      errors.push(`WebSocket opened: ${pathname}`);
      socket.on("socketerror", (error) => errors.push(`WebSocket error: ${error}`));
      socket.on("close", () => errors.push(`WebSocket closed: ${pathname}`));
    });
    await page.goto(`${origin}/settings/projects`);
    try {
      await page.getByRole("button", { name: /^Fixture\b/u }).click({ timeout: 45_000 });
      await page.getByRole("textbox", { name: "Project name", exact: true }).waitFor({ timeout: 15_000 });
      await page.locator('a[href="/"] img[src="/bfwht.png"]')
        .first().waitFor({ state: "attached", timeout: 10_000 });
      await page.getByRole("button", { name: "Gallery", exact: true }).click({ timeout: 15_000 });
    } catch (error) {
      const state = await page.evaluate(() => ({
        ready: document.readyState,
        rootChildren: document.getElementById("root")?.childElementCount,
        text: document.body.innerText.slice(0, 1000),
      })).catch(() => null);
      throw new Error(`Missing project gallery on ${new URL(page.url()).pathname}: ${JSON.stringify(state)}\n${errors.slice(0, 20).join("\n")}`, { cause: error });
    }
    await page.getByText("Attachments: 27", { exact: true }).waitFor({ timeout: 15_000 });
    await page.getByText(/^Unavailable: missing-/u).first().waitFor({ timeout: 15_000 });
    await page.getByRole("button", { name: "Next page", exact: true }).click({ timeout: 10_000 });
    await page.getByRole("button", { name: "First page", exact: true }).waitFor({ timeout: 10_000 });
    const knownLink = page.getByRole("link", { name: known.name, exact: true });
    const [media] = await Promise.all([
      page.waitForEvent("download", { timeout: 30_000 }),
      knownLink.click({ timeout: 15_000 }),
    ]).catch((cause) => {
      throw new Error(`Project attachment download failed.\n${errors.slice(-15).join("\n")}`, { cause });
    });
    await media.saveAs(join(scratch, "browser-gallery.html"));
    assert.equal(media.suggestedFilename(), known.name);
    assert.deepEqual(await readFile(join(scratch, "browser-gallery.html")), knownBytes);
    const descriptor = await context.request.get(`${origin}/.well-known/t3/environment`);
    assert.equal(descriptor.status(), 200);
    const { environmentId } = await descriptor.json();
    await page.goto(`${origin}/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`);
    const details = page.getByRole("button", { name: "Toggle thread details panel", exact: true });
    await details.waitFor({ timeout: 30_000 });
    if (await details.getAttribute("aria-pressed") !== "true") await details.click({ timeout: 10_000 });
    await page.getByRole("button", { name: "Gallery", exact: true }).click({ timeout: 15_000 });
    await page.getByText("Attachments: 26", { exact: true }).waitFor({ timeout: 15_000 });
    console.log("Chromium gallery UI smoke passed: project and thread entries, attachment download and pagination.");

    async function checkDownload(path, filename, bytes) {
      assert.equal(new URL(path, origin).origin, origin);
      const [download] = await Promise.all([
        page.waitForEvent("download", { timeout: 10_000 }),
        page.evaluate((href) => {
          const link = document.createElement("a");
          link.href = href;
          link.click();
        }, path),
      ]);
      assert.equal(download.suggestedFilename(), filename);
      assert.deepEqual(await readFile(await download.path()), bytes);
      assert.equal(page.url(), fixture);
    }
  } finally {
    await browser.close();
  }
}
