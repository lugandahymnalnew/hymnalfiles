const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const source = fs.readFileSync("public/js/index-page.js", "utf8");

async function test() {
    const statuses = [];
    const input = { value: "Grace" };
    const results = { before(status) { statuses.push(status); } };
    let start;
    const document = {
        getElementById: id => id === "ind" ? results : input,
        addEventListener: (_, fn) => { start = fn; },
        createElement: () => ({
            setAttribute() {},
            remove() { this.removed = true; },
            append(button) { this.button = button; },
            addEventListener(_, fn) { this.click = fn; }
        })
    };
    const window = {};
    const calls = [];
    let offline = true;
    async function fetch(url) {
        calls.push(url);
        if (offline) throw new TypeError("Load failed");
        const children = url.includes("children");
        const main = [{ number: 2, song: "Grace" }, { number: 3, song: "Peace" }];
        return { ok: true, json: async () => children
            ? [{ number: 1, song: "Joy", href: "/child" }]
            : { data: url === "/lugSongs" ? "Database error" : main } };
    }
    vm.runInNewContext(source, {
        document, window, fetch, setTimeout, clearTimeout, AbortController, console: { warn() {} }
    });
    start();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(statuses.every(status => status.button));
    offline = false;
    await statuses[1].button.click();
    assert.equal(calls.at(-1), "/api/songs/all");
    assert.match(results.innerHTML, /Grace/);
    assert.doesNotMatch(results.innerHTML, /Peace/);
    input.value = "";
    window.serFunction();
    assert.match(results.innerHTML, /Peace/);
    await statuses[0].button.click();
    assert.match(results.innerHTML, /Joy/);
    assert.match(results.innerHTML, /Grace/);
    assert.ok(statuses.every(status => status.removed));
    console.log("Search failure, fallback, filtering and retry checks passed");
}
test().catch(error => { console.error(error); process.exitCode = 1; });
