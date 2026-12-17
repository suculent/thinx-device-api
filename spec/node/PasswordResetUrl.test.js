"use strict";

// Infra-free unit tests for the AUTH-RESET-ORIGIN redirect URL builder.
// Runs under `node --test` (npm run test:node) — no CouchDB/Redis/server needed.

const { test } = require("node:test");
const assert = require("node:assert");

const { buildPasswordResetRedirectURL } = require("../../lib/thinx/password_reset_url.js");

const RTM = "https://rtm.thinx.cloud";       // app_config.public_url (legacy AngularJS host)
const CONSOLE = "https://console.thinx.cloud"; // app_config.console_url (Vue SPA host)

test("vue origin with console_url set -> Vue hash route on the console host", () => {
  const url = buildPasswordResetRedirectURL({
    app_config: { public_url: RTM, console_url: CONSOLE },
    reset_console: "vue",
    username: "alice",
    reset_key: "KEY",
    owner: "OWN",
  });
  assert.ok(url.startsWith(CONSOLE + "/#/password-reset?"), "must target console_url + hash route: " + url);
  assert.ok(!url.startsWith(RTM), "must NOT target public_url for a vue reset");
  assert.ok(url.includes("reset_key=KEY"));
  assert.ok(url.includes("owner=OWN"));
  assert.ok(url.includes("username=alice"));
});

test("vue origin WITHOUT console_url -> falls back to public_url (single-host deployments)", () => {
  const url = buildPasswordResetRedirectURL({
    app_config: { public_url: RTM },
    reset_console: "vue",
    username: "alice",
    reset_key: "KEY",
    owner: "OWN",
  });
  assert.ok(url.startsWith(RTM + "/#/password-reset?"), "fallback must be public_url + hash route: " + url);
});

test("vue origin with empty-string console_url -> falls back to public_url", () => {
  const url = buildPasswordResetRedirectURL({
    app_config: { public_url: RTM, console_url: "" },
    reset_console: "vue",
    reset_key: "KEY",
    owner: "OWN",
  });
  assert.ok(url.startsWith(RTM + "/#/password-reset?"), url);
});

test("legacy origin -> static /password.html on public_url, ignores console_url", () => {
  const url = buildPasswordResetRedirectURL({
    app_config: { public_url: RTM, console_url: CONSOLE },
    reset_console: "legacy",
    username: "alice",
    reset_key: "KEY",
    owner: "OWN",
  });
  assert.ok(url.startsWith(RTM + "/password.html?"), "legacy must be public_url + /password.html: " + url);
  assert.ok(!url.includes("password-reset"), "legacy must not use the Vue route");
  assert.ok(!url.startsWith(CONSOLE), "legacy must not use console_url");
});

test("missing/undefined reset_console -> legacy default", () => {
  const url = buildPasswordResetRedirectURL({
    app_config: { public_url: RTM, console_url: CONSOLE },
    reset_key: "KEY",
    owner: "OWN",
  });
  assert.ok(url.startsWith(RTM + "/password.html?"), url);
});

test("username is URL-encoded", () => {
  const url = buildPasswordResetRedirectURL({
    app_config: { public_url: RTM, console_url: CONSOLE },
    reset_console: "vue",
    username: "a b+/@c",
    reset_key: "KEY",
    owner: "OWN",
  });
  assert.ok(url.includes("username=a%20b%2B%2F%40c"), "username must be percent-encoded: " + url);
});

test("absent username -> no username param appended", () => {
  const url = buildPasswordResetRedirectURL({
    app_config: { public_url: RTM, console_url: CONSOLE },
    reset_console: "vue",
    reset_key: "KEY",
    owner: "OWN",
  });
  assert.ok(!url.includes("username="), "no username param when username absent: " + url);
});

test("empty-string username -> no username param appended", () => {
  const url = buildPasswordResetRedirectURL({
    app_config: { public_url: RTM, console_url: CONSOLE },
    reset_console: "vue",
    username: "",
    reset_key: "KEY",
    owner: "OWN",
  });
  assert.ok(!url.includes("username="), url);
});
