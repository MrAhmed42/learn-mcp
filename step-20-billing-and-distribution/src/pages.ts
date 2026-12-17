const CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "connect-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

function htmlResponse(html: string): Response {
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": CSP,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const SHARED_STYLE = `
  :root { color-scheme: light dark; font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f6f7f9; color: #111827; padding: 24px; }
  main { width: min(420px, 100%); background: #ffffff; border: 1px solid #e5e7eb; border-radius: 16px; padding: 28px; box-shadow: 0 12px 32px rgba(15, 23, 42, 0.08); }
  h1 { margin: 0 0 6px; font-size: 1.5rem; }
  p { margin: 0 0 20px; color: #4b5563; line-height: 1.5; }
  label { display: block; font-weight: 600; margin: 14px 0 6px; font-size: 0.9rem; }
  input { width: 100%; padding: 11px 12px; border: 1px solid #d1d5db; border-radius: 9px; font: inherit; background: #ffffff; color: #111827; }
  input:focus { outline: 3px solid #bfdbfe; border-color: #2563eb; }
  .actions { display: flex; gap: 10px; margin-top: 20px; }
  button { flex: 1; padding: 11px 14px; border-radius: 9px; border: 1px solid transparent; font: inherit; font-weight: 600; cursor: pointer; }
  button.primary { background: #2563eb; color: #ffffff; }
  button.secondary { background: #ffffff; color: #111827; border-color: #d1d5db; }
  button.danger { background: #ffffff; color: #b91c1c; border-color: #fecaca; }
  button:disabled { opacity: 0.55; cursor: not-allowed; }
  .tabs { display: flex; gap: 8px; margin-bottom: 16px; }
  .tabs button { background: #f3f4f6; color: #374151; border-color: transparent; }
  .tabs button[aria-selected="true"] { background: #111827; color: #ffffff; }
  .error { color: #b91c1c; background: #fef2f2; border: 1px solid #fecaca; border-radius: 8px; padding: 10px 12px; margin-top: 16px; font-size: 0.9rem; }
  .scope-list { margin: 8px 0 0; padding-left: 20px; color: #374151; }
  .client { font-weight: 700; }
  @media (prefers-color-scheme: dark) {
    body { background: #0b1220; color: #e5e7eb; }
    main { background: #111827; border-color: #1f2937; }
    p, .scope-list { color: #9ca3af; }
    input { background: #0f172a; color: #e5e7eb; border-color: #334155; }
    .tabs button { background: #1f2937; color: #d1d5db; }
    .tabs button[aria-selected="true"] { background: #e5e7eb; color: #111827; }
    button.secondary { background: #111827; color: #e5e7eb; border-color: #334155; }
    button.danger { background: #111827; border-color: #7f1d1d; }
  }
`;

export function loginPage(): Response {
  return htmlResponse(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Sign in | Stockroom MCP</title>
  <style>${SHARED_STYLE}</style>
</head>
<body>
  <main>
    <h1>Sign in to Stockroom</h1>
    <p>Use your account to connect Claude or ChatGPT to your company's notes. A first sign-in creates a personal company where you are the admin.</p>
    <div class="tabs" role="tablist">
      <button type="button" id="signin-tab" role="tab" aria-selected="true">Sign in</button>
      <button type="button" id="signup-tab" role="tab" aria-selected="false">Create account</button>
    </div>
    <form id="auth-form">
      <label for="name" id="name-label" hidden>Name</label>
      <input id="name" name="name" autocomplete="name" hidden>
      <label for="email">Email</label>
      <input id="email" name="email" type="email" autocomplete="email" required>
      <label for="password">Password</label>
      <input id="password" name="password" type="password" autocomplete="current-password" minlength="8" required>
      <div class="actions">
        <button type="submit" class="primary" id="submit-button">Sign in</button>
      </div>
    </form>
    <div id="error" class="error" role="alert" hidden></div>
  </main>
  <script>
    (() => {
      const form = document.getElementById("auth-form");
      const nameInput = document.getElementById("name");
      const nameLabel = document.getElementById("name-label");
      const emailInput = document.getElementById("email");
      const passwordInput = document.getElementById("password");
      const submitButton = document.getElementById("submit-button");
      const errorBox = document.getElementById("error");
      const signinTab = document.getElementById("signin-tab");
      const signupTab = document.getElementById("signup-tab");
      let mode = "sign-in";
      const oauthQuery = window.location.search.replace(/^\\?/, "");

      function setMode(nextMode) {
        mode = nextMode;
        const isSignUp = mode === "sign-up";
        signinTab.setAttribute("aria-selected", String(!isSignUp));
        signupTab.setAttribute("aria-selected", String(isSignUp));
        nameInput.hidden = !isSignUp;
        nameLabel.hidden = !isSignUp;
        nameInput.required = isSignUp;
        passwordInput.autocomplete = isSignUp ? "new-password" : "current-password";
        submitButton.textContent = isSignUp ? "Create account" : "Sign in";
        errorBox.hidden = true;
      }

      function showError(message) {
        errorBox.textContent = message;
        errorBox.hidden = false;
      }

      signinTab.addEventListener("click", () => setMode("sign-in"));
      signupTab.addEventListener("click", () => setMode("sign-up"));

      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        errorBox.hidden = true;
        submitButton.disabled = true;
        const body = {
          email: emailInput.value.trim(),
          password: passwordInput.value,
        };
        if (oauthQuery) body.oauth_query = oauthQuery;
        let endpoint = "/api/auth/sign-in/email";
        if (mode === "sign-up") {
          endpoint = "/api/auth/sign-up/email";
          body.name = nameInput.value.trim();
        }
        try {
          const response = await fetch(endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify(body),
          });
          if (response.redirected) {
            window.location.href = response.url;
            return;
          }
          const data = await response.json().catch(() => ({}));
          if (!response.ok) {
            showError(data.message || data.error?.message || "Could not sign in. Check your details and try again.");
            return;
          }
          if (data.url) {
            window.location.href = data.url;
            return;
          }
          submitButton.textContent = "Signed in";
          showError("Signed in. You can close this window and return to your AI client.");
        } catch {
          showError("Could not reach the sign-in service. Check your connection and try again.");
        } finally {
          submitButton.disabled = false;
        }
      });
    })();
  </script>
</body>
</html>`);
}

export function consentPage(url: URL): Response {
  const clientId = url.searchParams.get("client_id") ?? "Unknown client";
  const scope = url.searchParams.get("scope") ?? "";
  const scopes = scope.split(/\s+/).filter(Boolean);
  const scopeItems = scopes.length
    ? scopes.map((item) => `<li>${escapeHtml(item)}</li>`).join("")
    : "<li>Basic access to your Stockroom notes</li>";

  return htmlResponse(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Authorize connection | Stockroom MCP</title>
  <style>${SHARED_STYLE}</style>
</head>
<body>
  <main>
    <h1>Authorize access</h1>
    <p><span class="client" id="client-name">${escapeHtml(clientId)}</span> wants to connect to your Stockroom notes.</p>
    <p>It is asking for these scopes:</p>
    <ul class="scope-list">${scopeItems}</ul>
    <div class="actions">
      <button type="button" class="primary" id="approve-button">Approve</button>
      <button type="button" class="danger" id="deny-button">Deny</button>
    </div>
    <div id="error" class="error" role="alert" hidden></div>
  </main>
  <script>
    (() => {
      const oauthQuery = window.location.search.replace(/^\\?/, "");
      const clientId = new URLSearchParams(window.location.search).get("client_id") || "";
      const approveButton = document.getElementById("approve-button");
      const denyButton = document.getElementById("deny-button");
      const errorBox = document.getElementById("error");

      function showError(message) {
        errorBox.textContent = message;
        errorBox.hidden = false;
      }

      fetch("/api/auth/oauth2/public-client-prelogin", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ client_id: clientId, oauth_query: oauthQuery }),
      })
        .then((response) => (response.ok ? response.json() : null))
        .then((data) => {
          if (data && (data.client_name || data.name)) {
            document.getElementById("client-name").textContent = data.client_name || data.name;
          }
        })
        .catch(() => {});

      async function decide(accept) {
        errorBox.hidden = true;
        approveButton.disabled = true;
        denyButton.disabled = true;
        try {
          const response = await fetch("/api/auth/oauth2/consent", {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify({ accept, oauth_query: oauthQuery }),
          });
          const data = await response.json().catch(() => ({}));
          if (!response.ok) {
            showError(data.message || data.error?.message || "Could not save your choice. Try again.");
            return;
          }
          if (data.redirect && data.url) {
            window.location.href = data.url;
            return;
          }
          showError("Could not continue the sign-in flow. Return to your AI client and try again.");
        } catch {
          showError("Could not reach the authorization service. Check your connection and try again.");
        } finally {
          approveButton.disabled = false;
          denyButton.disabled = false;
        }
      }

      approveButton.addEventListener("click", () => decide(true));
      denyButton.addEventListener("click", () => decide(false));
    })();
  </script>
</body>
</html>`);
}

export function homePage(): Response {
  return htmlResponse(`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Stockroom MCP</title><style>${SHARED_STYLE}</style></head>
<body><main><h1>Stockroom MCP server</h1><p>This endpoint protects the Stockroom notes MCP server. Add <code>/mcp</code> as a remote MCP server in Claude or ChatGPT and sign in when prompted.</p></main></body>
</html>`);
}
