// AUTH-RESET-ORIGIN — pure, infra-free builder for the password-reset redirect URL.
//
// The reset email links to the API (`/api/user/password/reset`); that GET handler
// validates the one-shot reset_key and 302-redirects the browser to a console page
// to actually set the new password. WHICH console it must land on depends on the
// console that initiated the reset, recorded as `reset_console` at init time
// (Owner.resetUserWithKey):
//
//   - "vue"  -> the Vue console SPA, a hash-mode app served on its OWN origin
//              (app_config.console_url, e.g. https://console.thinx.cloud). Its reset
//              page is the client-side hash route `/#/password-reset`. The legacy
//              host does NOT serve this route — it renders AngularJS — so a vue-origin
//              reset MUST target console_url, not public_url. Falls back to public_url
//              when console_url is unset (single-host / legacy-only deployments).
//   - else   -> the legacy AngularJS host (app_config.public_url, e.g.
//              https://rtm.thinx.cloud), which serves the static `/password.html`.
//
// `username` (the account's login identifier, not the email) is carried through as a
// query param so the Vue reset page can render a hidden autocomplete="username" field:
// without it a password manager cannot map the newly chosen password to the login.
// It is URL-encoded and only appended when present. The reset_key already travels in
// this URL, and Traefik's access log drops query strings (RequestPath/RequestLine), so
// the username is not written to edge logs.

function buildPasswordResetRedirectURL(opts) {
  const o = opts || {};
  const app_config = o.app_config || {};
  const is_vue = (o.reset_console === "vue");

  const reset_path = is_vue ? "/#/password-reset" : "/password.html";

  const console_url = app_config.console_url;
  const reset_host = (is_vue && typeof console_url === "string" && console_url.length > 0)
    ? console_url
    : app_config.public_url;

  let url = reset_host + reset_path + "?reset_key=" + o.reset_key + "&owner=" + o.owner;

  if (typeof o.username === "string" && o.username.length > 0) {
    url += "&username=" + encodeURIComponent(o.username);
  }

  return url;
}

module.exports = { buildPasswordResetRedirectURL };
