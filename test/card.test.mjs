// Runs the card in Chromium with the demo's fake Home Assistant.
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

const { chromium } = createRequire(import.meta.url)("playwright");
const root = new URL("..", import.meta.url);
let server, browser, page, errors;

before(async () => {
  server = createServer(async (req, res) => {
    const path = new URL(req.url, "http://x").pathname.slice(1);
    if (path === "broken.jpg") return res.writeHead(500).end();
    try {
      const body = await readFile(new URL(path, root));
      res.writeHead(200, { "content-type": path.endsWith(".js") ? "text/javascript" : "text/html" }).end(body);
    } catch { res.writeHead(404).end(); }
  }).listen(0, "127.0.0.1");
  await new Promise((r) => server.on("listening", r));
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); server?.close(); });

beforeEach(async () => {
  await page?.close();
  page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.clock.install();
  await page.goto(`http://127.0.0.1:${server.address().port}/demo/index.html`);
  await page.waitForFunction(() => window.card?._built);
});
const done = () => assert.deepEqual(errors, []);
const js = (f, a) => page.evaluate(f, a);
const text = (id) => js((i) => card.shadowRoot.getElementById(i).textContent, id);
const shown = (id) => js((i) => card.shadowRoot.getElementById(i).classList.contains("show"), id);
const src = (sel) => js((s) => card.shadowRoot.querySelector(s).hasAttribute("src"), sel);
const calls = () => js(() => window.calls);
const focus = (entity) => js((e) => card._focus(card.shadowRoot.querySelector(`#p_${card._mode} [data-e="${e}"]`)), entity);
const setup = (cfg) => js((c) => { card.setConfig(c); card.hass = hass; }, cfg);

test("the remote walks through pages, rooms and full screen", async () => {
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Enter");
  assert.equal(await shown("full"), true);
  await page.keyboard.press("Escape");
  assert.equal(await shown("full"), false);
  await js(() => card._setMode("rooms"));
  assert.equal(await js(() => card._cur.dataset.e), "light.living_room");
  await page.keyboard.press("ArrowRight");
  assert.equal(await js(() => card._cur.dataset.e), "climate.heater");
  await page.keyboard.press("Escape");
  assert.equal(await js(() => card._mode), "cameras");
  done();
});

test("a short press toggles a light once, holding opens its brightness", async () => {
  await js(() => card._setMode("rooms"));
  await focus("light.living_room");
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");           // auto-repeat
  await page.keyboard.up("Enter");
  assert.deepEqual(await calls(), [["light", "toggle", { entity_id: "light.living_room" }]]);
  await page.keyboard.down("Enter");
  await page.clock.runFor(700);
  await page.keyboard.up("Enter");
  assert.equal(await shown("modal"), true);
  assert.match(await text("mbox"), /55%/);
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  assert.match(await text("mbox"), /75%/);
  await page.clock.runFor(800);
  assert.deepEqual((await calls()).slice(1), [["light", "turn_on", { entity_id: "light.living_room", brightness_pct: 75 }]]);
  await page.clock.runFor(5000);
  assert.match(await text("mbox"), /55%/);     // Home Assistant never confirmed it
  done();
});

test("a light that can't dim toggles straight away", async () => {
  await js(() => card._setMode("lights"));
  await focus("light.kitchen");
  await page.keyboard.down("Enter");
  assert.equal((await calls()).length, 1);
  done();
});

test("a forgotten garage door question closes by itself", async () => {
  await js(() => card._setMode("rooms"));
  await focus("cover.garage_door");
  await page.keyboard.press("Enter");
  assert.match(await text("mbox"), /Move the garage door/);
  await page.clock.runFor(121_000);
  assert.equal(await shown("modal"), false);
  await page.keyboard.press("Enter");
  assert.deepEqual(await calls(), []);
  done();
});

test("the garage door isn't toggled when it moved while the question was open", async () => {
  await js(() => card._setMode("rooms"));
  await focus("cover.garage_door");
  await page.keyboard.press("Enter");
  await js(() => change("cover.garage_door", "open"));
  await page.keyboard.press("Enter");
  assert.deepEqual(await calls(), []);
  assert.match(await text("note"), /moved in the meantime/);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  assert.deepEqual(await calls(), [["cover", "toggle", { entity_id: "cover.garage_door" }]]);
  done();
});

test("a refused action says so", async () => {
  await js(() => { hass.callService = async () => { throw new Error("Unauthorized"); }; card._setMode("lights"); });
  await focus("light.kitchen");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => /Unauthorized/.test(card.shadowRoot.getElementById("note").textContent));
  done();
});

test("streams only run while they can be seen", async () => {
  assert.equal(await src("#cam0 img"), true);
  await js(() => card._setMode("rooms"));
  assert.equal(await src("#cam0 img"), false);
  await js(() => card._setMode("cameras"));
  assert.equal(await src("#cam0 img"), true);
  await js(() => { Object.defineProperty(document, "hidden", { value: true, configurable: true }); document.dispatchEvent(new Event("visibilitychange")); });
  assert.equal(await src("#cam0 img"), false);
  done();
});

test("a broken picture says so and is tried again", async () => {
  let asked = 0;
  page.on("request", (r) => { if (r.url().endsWith("/broken.jpg")) asked++; });
  await js(() => change("camera.driveway", "idle", { entity_picture: "/broken.jpg" }));
  await page.waitForFunction(() => card.shadowRoot.querySelector("#cam1 .off").textContent === "No picture");
  assert.equal(await src("#cam1 img"), false);
  const before = asked;
  const again = page.waitForRequest((r) => r.url().endsWith("/broken.jpg"), { timeout: 5000 });
  await page.clock.runFor(5200);
  await again;
  assert.ok(asked > before);
  done();
});

test("changing the config keeps the pictures", async () => {
  await setup({ cameras: ["camera.front_door"], rooms: [] });
  assert.equal(await src("#cam0 img"), true);
  done();
});

test("person pop-up: one per visit, for each camera", async () => {
  await setup({ cameras: [
    { entity: "camera.front_door", name: "Front door", person: "binary_sensor.a", alert: true },
    { entity: "camera.driveway", name: "Driveway", person: "binary_sensor.b", alert: true }] });
  await js(() => { change("binary_sensor.a", "off"); change("binary_sensor.b", "off"); change("binary_sensor.a", "on"); });
  assert.equal(await text("ttxt"), "Someone at the front door");
  await js(() => change("binary_sensor.b", "on"));                 // the first is still on
  assert.equal(await text("ttxt"), "Someone at the driveway");
  await page.keyboard.press("Escape");
  assert.equal(await shown("toast"), false);
  await js(() => change("binary_sensor.a", "off"));
  await page.clock.runFor(5000);
  await js(() => change("binary_sensor.a", "on"));
  assert.equal(await shown("toast"), false);
  await js(() => change("binary_sensor.a", "off"));
  await page.clock.runFor(61_000);
  await js(() => change("binary_sensor.a", "on"));
  assert.equal(await shown("toast"), true);
  await page.keyboard.press("Enter");
  assert.equal(await text("ftitle"), "Front door");
  done();
});

test("the doorbell button pops up, old presses don't", async () => {
  await setup({ cameras: [{ entity: "camera.front_door", name: "Front door", doorbell: "event.ring" }] });
  await js(() => change("event.ring", "2020-01-01T00:00:00+00:00"));
  await js(() => change("event.ring", "2020-01-02T00:00:00+00:00"));
  assert.equal(await shown("toast"), false);
  await js(() => change("event.ring", new Date().toISOString()));
  assert.equal(await text("ttxt"), "Doorbell: front door");
  assert.equal(await shown("toast"), true);
  done();
});

test("more than three cameras: the rest are in full screen", async () => {
  await setup({ cameras: ["camera.front_door", "camera.driveway", "camera.backyard", { entity: "camera.shed", name: "Shed" }] });
  assert.equal(await js(() => card.shadowRoot.querySelectorAll(".cam").length), 3);
  await js(() => card._openFull(0));
  await page.keyboard.press("ArrowLeft");
  assert.equal(await text("ftitle"), "Shed");
  done();
});

test("typing in an editor is left alone", async () => {
  const kept = await js(() => {
    const press = (el, init = {}) => el.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, composed: true, cancelable: true, ...init }));
    const editor = document.body.appendChild(document.createElement("div")); editor.contentEditable = "true";
    const dialog = document.body.appendChild(document.createElement("ha-dialog")).appendChild(document.createElement("button"));
    return [press(editor), press(dialog), press(document.body, { key: "ArrowLeft", altKey: true }), press(document.body)];
  });
  assert.deepEqual(kept, [true, true, true, false]);
  done();
});

test("sensors: units, and no false 'on'", async () => {
  await setup({ rooms: [{ name: "R", devices: ["sensor.t", "sensor.day", "binary_sensor.door"] }] });
  await js(() => { change("sensor.t", "21.5", { unit_of_measurement: "°C", friendly_name: "Shed <b>temp</b>" }); change("sensor.day", "Monday"); change("binary_sensor.door", "on"); });
  const tiles = await js(() => [...card.shadowRoot.querySelectorAll("#p_rooms .tile")].map((t) => [t.querySelector(".n").textContent, t.querySelector(".s").textContent, t.classList.contains("on")]));
  assert.deepEqual(tiles, [["Shed <b>temp</b>", "21.5 °C", false], ["Day", "Monday", false], ["Door", "On", true]]);
  done();
});

test("text from devices never becomes HTML", async () => {
  const bad = '<img src=x onerror="window.hacked=1">';
  await js((b) => { card._setMode("rooms"); change("climate.heater", b, { current_temperature: b, temperature: 21 }); }, bad);
  await focus("climate.heater");
  await page.keyboard.press("Enter");
  await js((b) => change("weather.forecast_home", b, { temperature: b, temperature_unit: b, wind_speed: 1, wind_speed_unit: b }), bad);
  await page.waitForTimeout(100);
  assert.equal(await js(() => window.hacked), undefined);
  assert.equal(await js(() => card.shadowRoot.querySelectorAll('img[src="x"]').length), 0);
  done();
});

test("mistakes in the config are explained", async () => {
  const say = (c) => js((x) => { try { card.setConfig(x); return "ok"; } catch (e) { return e.message; } }, c);
  assert.match(await say({ rooms: [{ name: "A", devices: [{ name: "x" }] }] }), /rooms, number 1, device 1: entity is missing/);
  assert.match(await say({ cameras: [{ entity: "light.x" }] }), /isn't a camera/);
  assert.match(await say({ cameras: { entity: "camera.x" } }), /must be a list/);
  assert.equal(await say({ rooms: [{ name: "Empty" }], cameras: null, lights: null }), "ok");
  done();
});

test("Add card starts with what is there", async () => {
  const stub = await js(() => card.constructor.getStubConfig(hass));
  assert.equal(stub.cameras.length, 3);
  assert.ok(stub.rooms[0].devices.some((d) => d.entity === "climate.heater"));
  await setup(stub);
  done();
});

test("other entities in the house don't redraw the card", async () => {
  const n = await js(() => { let n = 0; const u = card._update; card._update = function () { n++; return u.call(this); };
    change("sensor.power", "1"); change("sensor.power", "2"); change("light.kitchen", "on"); return n; });
  assert.equal(n, 1);
  assert.equal(await text("ns_lights"), "3 on");
  done();
});
