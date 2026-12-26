// MohabbatTV 2-Button Video Publisher — Cloudflare Worker
// Designed to be effortless on a phone for non-technical users:
//   1. Tap "Choose Video / انتخاب ویدیو" + enter title
//   2. Tap "Publish / انتشار" -> uploads to YouTube (@mohabbattv) AND Cloudflare R2,
//      then triggers the Roku feed sync automatically.

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const COOKIE_NAME = "mtv_session";
const YT_UPLOAD_SCOPE = "https://www.googleapis.com/auth/youtube.upload";

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}

async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function isAuthenticated(request, env) {
  if (!env.UPLOAD_PASSCODE) return false;
  const cookieHeader = request.headers.get("Cookie") || "";
  const match = cookieHeader.match(new RegExp(`(?:^|;\\s*)${COOKIE_NAME}=([^;]+)`));
  if (!match) return false;
  const expected = await hmacHex(env.UPLOAD_PASSCODE, "mohabbattv-admin-v1");
  return timingSafeEqual(match[1], expected);
}

async function getYouTubeConfig(env) {
  const clientId = env.YOUTUBE_CLIENT_ID || (await env.CONFIG.get("yt_client_id")) || "";
  const clientSecret = env.YOUTUBE_CLIENT_SECRET || (await env.CONFIG.get("yt_client_secret")) || "";
  const refreshToken = env.YOUTUBE_REFRESH_TOKEN || (await env.CONFIG.get("yt_refresh_token")) || "";
  return { clientId, clientSecret, refreshToken };
}

async function getYouTubeAccessToken(env) {
  const { clientId, clientSecret, refreshToken } = await getYouTubeConfig(env);
  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error("YouTube is not connected yet. Open /admin to connect your YouTube channel once.");
  }
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(data.error_description || data.error || "Failed to refresh YouTube token");
  }
  return data.access_token;
}

async function triggerGitHubSync(env) {
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPO || !env.GITHUB_WORKFLOW) {
    return { triggered: false };
  }
  try {
    const res = await fetch(
      `https://api.github.com/repos/${env.GITHUB_REPO}/actions/workflows/${env.GITHUB_WORKFLOW}/dispatches`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.GITHUB_TOKEN}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "mohabbattv-uploader",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ref: "main" }),
      }
    );
    return { triggered: res.ok, status: res.status };
  } catch (err) {
    return { triggered: false, error: String(err) };
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const origin = url.origin;

    // Main simple 2-button mobile page
    if (path === "/" && request.method === "GET") {
      const authed = await isAuthenticated(request, env);
      const yt = authed ? await getYouTubeConfig(env) : { refreshToken: "" };
      return new Response(renderMainHtml(authed, Boolean(yt.refreshToken)), {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
      });
    }

    // One-time admin page for connecting the YouTube channel
    if (path === "/admin" && request.method === "GET") {
      const authed = await isAuthenticated(request, env);
      if (!authed) return Response.redirect(`${origin}/`, 302);
      const yt = await getYouTubeConfig(env);
      return new Response(
        renderAdminHtml(origin, Boolean(yt.clientId && yt.clientSecret), Boolean(yt.refreshToken), url.searchParams.get("msg") || ""),
        { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } }
      );
    }

    // Google OAuth callback (stores permanent refresh token in private KV)
    if (path === "/oauth/callback" && request.method === "GET") {
      const authed = await isAuthenticated(request, env);
      if (!authed) return Response.redirect(`${origin}/`, 302);
      const code = url.searchParams.get("code");
      const err = url.searchParams.get("error");
      if (err || !code) {
        return Response.redirect(`${origin}/admin?msg=${encodeURIComponent("YouTube sign-in cancelled: " + (err || "no code"))}`, 302);
      }
      const { clientId, clientSecret } = await getYouTubeConfig(env);
      const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: `${origin}/oauth/callback`,
          grant_type: "authorization_code",
        }),
      });
      const tokenData = await tokenRes.json().catch(() => ({}));
      if (!tokenRes.ok || !tokenData.refresh_token) {
        const msg = tokenData.error_description || tokenData.error || "No refresh token returned (try removing app access in Google Account and reconnecting)";
        return Response.redirect(`${origin}/admin?msg=${encodeURIComponent(msg)}`, 302);
      }
      await env.CONFIG.put("yt_refresh_token", tokenData.refresh_token);
      return Response.redirect(`${origin}/admin?msg=${encodeURIComponent("YouTube connected successfully!")}`, 302);
    }

    if (path === "/api/login" && request.method === "POST") {
      if (!env.UPLOAD_PASSCODE) return json({ error: "Server passcode not configured" }, 500);
      const body = await request.json().catch(() => ({}));
      if (!timingSafeEqual(String(body.passcode || ""), env.UPLOAD_PASSCODE)) {
        return json({ error: "Incorrect passcode / رمز اشتباه است" }, 401);
      }
      const token = await hmacHex(env.UPLOAD_PASSCODE, "mohabbattv-admin-v1");
      return json({ ok: true }, 200, {
        "Set-Cookie": `${COOKIE_NAME}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=31536000`,
      });
    }

    if (path === "/api/logout" && request.method === "POST") {
      return json({ ok: true }, 200, {
        "Set-Cookie": `${COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`,
      });
    }

    // All remaining /api/* routes require login
    if (path.startsWith("/api/")) {
      if (!(await isAuthenticated(request, env))) return json({ error: "Unauthorized" }, 401);
    }

    // Admin: save Google OAuth Client ID & Secret and return OAuth URL
    if (path === "/api/admin/youtube-creds" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const clientId = String(body.clientId || "").trim();
      const clientSecret = String(body.clientSecret || "").trim();
      if (!clientId || !clientSecret) return json({ error: "Both Client ID and Client Secret are required" }, 400);
      await env.CONFIG.put("yt_client_id", clientId);
      await env.CONFIG.put("yt_client_secret", clientSecret);
      const authUrl =
        "https://accounts.google.com/o/oauth2/v2/auth?" +
        new URLSearchParams({
          client_id: clientId,
          redirect_uri: `${origin}/oauth/callback`,
          response_type: "code",
          scope: YT_UPLOAD_SCOPE,
          access_type: "offline",
          prompt: "consent",
        }).toString();
      return json({ ok: true, authUrl });
    }

    if (path === "/api/admin/youtube-auth-url" && request.method === "GET") {
      const { clientId } = await getYouTubeConfig(env);
      if (!clientId) return json({ error: "Save Client ID and Client Secret first" }, 400);
      const authUrl =
        "https://accounts.google.com/o/oauth2/v2/auth?" +
        new URLSearchParams({
          client_id: clientId,
          redirect_uri: `${origin}/oauth/callback`,
          response_type: "code",
          scope: YT_UPLOAD_SCOPE,
          access_type: "offline",
          prompt: "consent",
        }).toString();
      return json({ authUrl });
    }

    // Step 1 of Publish: start YouTube Resumable Upload session
    if (path === "/api/youtube/start" && request.method === "POST") {
      try {
        const body = await request.json().catch(() => ({}));
        const title = String(body.title || "").trim() || "MohabbatTV";
        const isShort = Boolean(body.isShort);
        const contentType = String(body.contentType || "video/mp4");
        const fileSize = Number(body.fileSize || 0);
        if (!fileSize || fileSize < 1) return json({ error: "Empty video file" }, 400);

        const accessToken = await getYouTubeAccessToken(env);
        const finalTitle = isShort && !title.toLowerCase().includes("#shorts") ? `${title} #shorts` : title;
        const meta = {
          snippet: {
            title: finalTitle.slice(0, 100),
            description: isShort ? "#shorts" : "",
            categoryId: "22",
          },
          status: {
            privacyStatus: "public",
            selfDeclaredMadeForKids: false,
          },
        };

        const initRes = await fetch(
          "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status",
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${accessToken}`,
              "Content-Type": "application/json; charset=UTF-8",
              "X-Upload-Content-Length": String(fileSize),
              "X-Upload-Content-Type": contentType,
            },
            body: JSON.stringify(meta),
          }
        );

        const uploadUrl = initRes.headers.get("Location");
        if (!initRes.ok || !uploadUrl) {
          const errText = await initRes.text().catch(() => "");
          return json({ error: `YouTube upload init failed (${initRes.status}): ${errText.slice(0, 200)}` }, 502);
        }

        // Store the temporary resumable session URL in KV under a short session key
        const sessionId = crypto.randomUUID();
        await env.CONFIG.put(`yt_sess:${sessionId}`, uploadUrl, { expirationTtl: 7200 });
        return json({ sessionId });
      } catch (err) {
        return json({ error: err.message || String(err) }, 500);
      }
    }

    // Step 2 of Publish: proxy one chunk (multiple of 256 KB, e.g. 8 MB) to YouTube
    if (path === "/api/youtube/chunk" && request.method === "PUT") {
      const sessionId = url.searchParams.get("sessionId") || "";
      const start = Number(url.searchParams.get("start") || "-1");
      const end = Number(url.searchParams.get("end") || "-1");
      const total = Number(url.searchParams.get("total") || "0");
      const contentType = url.searchParams.get("contentType") || "video/mp4";

      if (!sessionId || start < 0 || end < start || total <= 0) {
        return json({ error: "Invalid YouTube chunk parameters" }, 400);
      }
      const uploadUrl = await env.CONFIG.get(`yt_sess:${sessionId}`);
      if (!uploadUrl) return json({ error: "Upload session expired" }, 410);

      const ytRes = await fetch(uploadUrl, {
        method: "PUT",
        headers: {
          "Content-Type": contentType,
          "Content-Length": String(end - start + 1),
          "Content-Range": `bytes ${start}-${end}/${total}`,
        },
        body: request.body,
      });

      // 308 Resume Incomplete means chunk succeeded and more chunks follow
      if (ytRes.status === 308) {
        return json({ done: false });
      }
      if (ytRes.ok) {
        const data = await ytRes.json().catch(() => ({}));
        await env.CONFIG.delete(`yt_sess:${sessionId}`);
        return json({ done: true, videoId: data.id || "" });
      }
      const errText = await ytRes.text().catch(() => "");
      return json({ error: `YouTube chunk error (${ytRes.status}): ${errText.slice(0, 200)}` }, 502);
    }

    // Step 3 of Publish: R2 multipart upload (videos/<videoId>.mp4)
    if (path === "/api/upload/start" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const id = String(body.videoId || "").trim();
      if (!VIDEO_ID_RE.test(id)) return json({ error: "Invalid YouTube video ID" }, 400);
      const key = `videos/${id}.mp4`;
      const multipart = await env.VIDEOS.createMultipartUpload(key, {
        httpMetadata: {
          contentType: "video/mp4",
          cacheControl: "public, max-age=31536000, immutable",
        },
      });
      return json({ uploadId: multipart.uploadId, key, videoId: id });
    }

    if (path === "/api/upload/part" && request.method === "PUT") {
      const videoId = url.searchParams.get("videoId") || "";
      const uploadId = url.searchParams.get("uploadId") || "";
      const partNumber = Number(url.searchParams.get("partNumber") || "0");
      if (!VIDEO_ID_RE.test(videoId) || !uploadId || !Number.isInteger(partNumber) || partNumber < 1) {
        return json({ error: "Invalid upload part parameters" }, 400);
      }
      const multipart = env.VIDEOS.resumeMultipartUpload(`videos/${videoId}.mp4`, uploadId);
      const uploadedPart = await multipart.uploadPart(partNumber, request.body);
      return json({ partNumber: uploadedPart.partNumber, etag: uploadedPart.etag });
    }

    if (path === "/api/upload/complete" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const id = String(body.videoId || "").trim();
      const uploadId = String(body.uploadId || "");
      const parts = Array.isArray(body.parts) ? body.parts : [];
      if (!VIDEO_ID_RE.test(id) || !uploadId || parts.length === 0) {
        return json({ error: "Invalid completion payload" }, 400);
      }
      const key = `videos/${id}.mp4`;
      const multipart = env.VIDEOS.resumeMultipartUpload(key, uploadId);
      await multipart.complete(parts);
      const sync = await triggerGitHubSync(env);
      const base = (env.R2_PUBLIC_URL || "").replace(/\/$/, "");
      return json({ ok: true, videoId: id, url: `${base}/${key}`, sync });
    }

    if (path === "/api/upload/abort" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const id = String(body.videoId || "").trim();
      const uploadId = String(body.uploadId || "");
      if (VIDEO_ID_RE.test(id) && uploadId) {
        const multipart = env.VIDEOS.resumeMultipartUpload(`videos/${id}.mp4`, uploadId);
        await multipart.abort().catch(() => {});
      }
      return json({ ok: true });
    }

    return new Response("Not found", { status: 404 });
  },
};

function renderMainHtml(authed, ytConnected) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1" />
  <title>MohabbatTV</title>
  <style>
    :root {
      --bg: #0b0e10;
      --card: #151c20;
      --field: #1e272d;
      --border: #314048;
      --accent: #4cc9db;
      --green: #38c172;
      --danger: #ef5350;
      --text: #ffffff;
      --muted: #b3c2c9;
    }
    * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      min-height: 100dvh;
      display: flex;
      justify-content: center;
      padding: 20px 16px 40px;
    }
    .app { width: 100%; max-width: 480px; }
    .top {
      text-align: center;
      margin-bottom: 24px;
    }
    .logo {
      width: 64px; height: 64px; border-radius: 50%; margin: 0 auto 12px;
      background: linear-gradient(135deg, var(--accent), #256f7c);
      color: #0b0e10; font-size: 28px; font-weight: 800;
      display: grid; place-items: center;
    }
    h1 { margin: 0; font-size: 26px; }
    .sub { margin: 6px 0 0; font-size: 16px; color: var(--muted); }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 20px;
      padding: 22px;
    }
    .big-btn {
      width: 100%;
      min-height: 68px;
      border-radius: 16px;
      border: 0;
      font-size: 20px;
      font-weight: 700;
      cursor: pointer;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 4px;
      padding: 14px 18px;
      transition: transform .1s, opacity .15s;
    }
    .big-btn:active { transform: scale(0.98); }
    .big-btn:disabled { opacity: 0.4; cursor: not-allowed; }
    .btn-choose {
      background: var(--field);
      color: var(--text);
      border: 2px dashed var(--accent);
    }
    .btn-choose.picked {
      border-style: solid;
      border-color: var(--green);
      background: rgba(56, 193, 114, 0.12);
    }
    .btn-publish {
      background: var(--accent);
      color: #0b0e10;
      margin-top: 20px;
    }
    .fa { font-size: 16px; font-weight: 600; opacity: 0.9; }
    .field-wrap { margin-top: 20px; }
    label {
      display: flex; justify-content: space-between;
      font-size: 16px; font-weight: 600; color: var(--muted); margin-bottom: 8px;
    }
    input[type="text"], input[type="password"] {
      width: 100%;
      min-height: 58px;
      padding: 14px 16px;
      border-radius: 14px;
      border: 2px solid var(--border);
      background: var(--field);
      color: var(--text);
      font-size: 19px;
      outline: none;
    }
    input:focus { border-color: var(--accent); }
    .toggle-row {
      display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-top: 16px;
    }
    .pill {
      min-height: 54px; border-radius: 14px; border: 2px solid var(--border);
      background: var(--field); color: var(--muted); font-size: 16px; font-weight: 700;
      cursor: pointer; display: flex; flex-direction: column; align-items: center; justify-content: center;
    }
    .pill.active {
      border-color: var(--accent); background: rgba(76, 201, 219, 0.16); color: var(--text);
    }
    .progress-box {
      margin-top: 22px; text-align: center;
    }
    .bar-bg {
      height: 16px; border-radius: 99px; background: var(--field); overflow: hidden;
    }
    .bar-fill {
      height: 100%; width: 0%; background: var(--accent); transition: width .2s;
    }
    .msg {
      margin-top: 12px; font-size: 18px; font-weight: 600; color: var(--text); line-height: 1.5;
    }
    .msg.err { color: var(--danger); }
    .msg.ok { color: var(--green); }
    .done-box { text-align: center; padding: 12px 0; }
    .check {
      width: 76px; height: 76px; border-radius: 50%; margin: 0 auto 14px;
      background: rgba(56, 193, 114, 0.18); color: var(--green);
      font-size: 42px; display: grid; place-items: center;
    }
    .warn-banner {
      background: rgba(239, 83, 80, 0.14); border: 1px solid rgba(239, 83, 80, 0.4);
      border-radius: 14px; padding: 14px; margin-bottom: 18px; font-size: 15px; line-height: 1.5;
    }
    .warn-banner a { color: var(--accent); font-weight: 700; }
    .footer-links {
      text-align: center; margin-top: 24px; font-size: 13px; color: var(--muted);
    }
    .footer-links a { color: var(--muted); margin: 0 10px; }
    .hidden { display: none !important; }
  </style>
</head>
<body>
  <div class="app">
    <div class="top">
      <div class="logo">M</div>
      <h1>MohabbatTV</h1>
      <div class="sub">ارسال ویدیو به یوتیوب و روکو</div>
    </div>

    <!-- Login Screen -->
    <div id="loginCard" class="card ${authed ? "hidden" : ""}">
      <form id="loginForm">
        <label for="passcode"><span>Passcode</span><span>رمز ورود</span></label>
        <input id="passcode" type="password" placeholder="••••••••" autocomplete="current-password" required />
        <button type="submit" class="big-btn btn-publish">
          <span>Enter</span>
          <span class="fa">ورود</span>
        </button>
        <div id="loginErr" class="msg err"></div>
      </form>
    </div>

    <!-- Main 2-Button Uploader -->
    <div id="uploadCard" class="card ${authed ? "" : "hidden"}">
      ${!ytConnected ? `<div class="warn-banner">Setup needed once: <a href="/admin">Connect @mohabbattv YouTube channel →</a></div>` : ""}

      <div id="formView">
        <!-- BUTTON 1: Choose Video -->
        <input id="fileInput" type="file" accept="video/*" class="hidden" />
        <button id="chooseBtn" type="button" class="big-btn btn-choose">
          <span id="chooseEn">1. Choose Video</span>
          <span id="chooseFa" class="fa">۱. انتخاب ویدیو از گوشی</span>
        </button>

        <!-- Title -->
        <div class="field-wrap">
          <label for="titleInput"><span>Video Title</span><span>عنوان ویدیو</span></label>
          <input id="titleInput" type="text" dir="auto" placeholder="عنوان ویدیو را بنویسید..." />
        </div>

        <!-- Video vs Short -->
        <div class="toggle-row">
          <button id="typeVideo" type="button" class="pill active">
            <span>Video</span><span class="fa">ویدیو</span>
          </button>
          <button id="typeShort" type="button" class="pill">
            <span>Short</span><span class="fa">کلیپ کوتاه</span>
          </button>
        </div>

        <!-- BUTTON 2: Publish -->
        <button id="publishBtn" type="button" class="big-btn btn-publish" disabled>
          <span>2. Publish to YouTube &amp; Roku</span>
          <span class="fa">۲. انتشار در یوتیوب و روکو</span>
        </button>

        <div id="progressBox" class="progress-box hidden">
          <div class="bar-bg"><div id="barFill" class="bar-fill"></div></div>
          <div id="statusMsg" class="msg"></div>
        </div>
      </div>

      <!-- Success View -->
      <div id="doneView" class="done-box hidden">
        <div class="check">✓</div>
        <div class="msg ok">Published to YouTube &amp; Roku!<br/>ویدیو در یوتیوب و روکو منتشر شد!</div>
        <p class="sub" style="margin-top:10px;">It will appear on Roku automatically in about 1 minute.</p>
        <button id="anotherBtn" type="button" class="big-btn btn-publish">
          <span>Upload Another Video</span>
          <span class="fa">ارسال ویدیوی جدید</span>
        </button>
      </div>
    </div>

    <div class="footer-links ${authed ? "" : "hidden"}">
      <a href="/admin">Admin Setup</a>
      <a href="#" id="logoutLink">Sign Out</a>
    </div>
  </div>

  <script>
    const YT_CHUNK = 8 * 1024 * 1024; // 8 MB (multiple of 256 KB required by YouTube)
    const R2_CHUNK = 10 * 1024 * 1024; // 10 MB (R2 requires >= 5 MB per part)
    let pickedFile = null;
    let isShort = false;

    function fmtSize(b) {
      return b < 1048576 ? (b / 1024).toFixed(0) + " KB" : (b / 1048576).toFixed(1) + " MB";
    }

    function refreshBtn() {
      const hasTitle = document.getElementById("titleInput").value.trim().length > 0;
      document.getElementById("publishBtn").disabled = !(pickedFile && hasTitle);
    }

    document.getElementById("loginForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const err = document.getElementById("loginErr");
      err.textContent = "";
      const res = await fetch("/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ passcode: document.getElementById("passcode").value }),
      });
      if (res.ok) location.reload();
      else err.textContent = "Incorrect passcode / رمز اشتباه است";
    });

    const logoutLink = document.getElementById("logoutLink");
    if (logoutLink) {
      logoutLink.addEventListener("click", async (e) => {
        e.preventDefault();
        await fetch("/api/logout", { method: "POST" });
        location.reload();
      });
    }

    const fileInput = document.getElementById("fileInput");
    document.getElementById("chooseBtn").addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", () => {
      if (!fileInput.files[0]) return;
      pickedFile = fileInput.files[0];
      const btn = document.getElementById("chooseBtn");
      btn.classList.add("picked");
      document.getElementById("chooseEn").textContent = "✓ " + pickedFile.name;
      document.getElementById("chooseFa").textContent = fmtSize(pickedFile.size) + " — آماده انتشار";
      if (!document.getElementById("titleInput").value.trim()) {
        document.getElementById("titleInput").value = pickedFile.name.replace(/\\.[^.]+$/, "");
      }
      refreshBtn();
    });

    document.getElementById("titleInput").addEventListener("input", refreshBtn);

    document.getElementById("typeVideo").addEventListener("click", () => {
      isShort = false;
      document.getElementById("typeVideo").classList.add("active");
      document.getElementById("typeShort").classList.remove("active");
    });
    document.getElementById("typeShort").addEventListener("click", () => {
      isShort = true;
      document.getElementById("typeShort").classList.add("active");
      document.getElementById("typeVideo").classList.remove("active");
    });

    document.getElementById("anotherBtn").addEventListener("click", () => {
      pickedFile = null;
      fileInput.value = "";
      document.getElementById("titleInput").value = "";
      const btn = document.getElementById("chooseBtn");
      btn.classList.remove("picked");
      document.getElementById("chooseEn").textContent = "1. Choose Video";
      document.getElementById("chooseFa").textContent = "۱. انتخاب ویدیو از گوشی";
      document.getElementById("progressBox").classList.add("hidden");
      document.getElementById("doneView").classList.add("hidden");
      document.getElementById("formView").classList.remove("hidden");
      refreshBtn();
    });

    document.getElementById("publishBtn").addEventListener("click", async () => {
      if (!pickedFile) return;
      const title = document.getElementById("titleInput").value.trim();
      if (!title) return;

      const pubBtn = document.getElementById("publishBtn");
      const chooseBtn = document.getElementById("chooseBtn");
      const box = document.getElementById("progressBox");
      const bar = document.getElementById("barFill");
      const msg = document.getElementById("statusMsg");

      pubBtn.disabled = true;
      chooseBtn.disabled = true;
      box.classList.remove("hidden");
      bar.style.width = "3%";
      msg.className = "msg";
      msg.textContent = "Uploading to YouTube... / در حال ارسال به یوتیوب...";

      let r2UploadId = "";
      let videoId = "";
      try {
        const contentType = pickedFile.type || "video/mp4";

        // 1. Start YouTube resumable upload
        const ytStartRes = await fetch("/api/youtube/start", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title, isShort, contentType, fileSize: pickedFile.size }),
        });
        const ytStart = await ytStartRes.json();
        if (!ytStartRes.ok) throw new Error(ytStart.error || "Could not start YouTube upload");

        // 2. Upload chunks to YouTube (0% -> 50%)
        const total = pickedFile.size;
        let offset = 0;
        while (offset < total) {
          const end = Math.min(offset + YT_CHUNK, total) - 1;
          const chunk = pickedFile.slice(offset, end + 1);
          const pct = Math.round(((end + 1) / total) * 50);
          msg.textContent = "Uploading to YouTube (" + pct * 2 + "%)... / ارسال به یوتیوب";
          const res = await fetch(
            "/api/youtube/chunk?sessionId=" + encodeURIComponent(ytStart.sessionId) +
            "&start=" + offset + "&end=" + end + "&total=" + total +
            "&contentType=" + encodeURIComponent(contentType),
            { method: "PUT", body: chunk }
          );
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || "YouTube upload failed");
          bar.style.width = pct + "%";
          if (data.done && data.videoId) videoId = data.videoId;
          offset = end + 1;
        }
        if (!videoId) throw new Error("YouTube did not return a video ID");

        // 3. Upload same file to Cloudflare R2 for Roku (50% -> 100%)
        msg.textContent = "Sending to Roku... / در حال ارسال به روکو...";
        const r2StartRes = await fetch("/api/upload/start", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ videoId }),
        });
        const r2Start = await r2StartRes.json();
        if (!r2StartRes.ok) throw new Error(r2Start.error || "Could not start Roku upload");
        r2UploadId = r2Start.uploadId;

        const totalParts = Math.ceil(total / R2_CHUNK);
        const parts = [];
        for (let i = 0; i < totalParts; i++) {
          const chunk = pickedFile.slice(i * R2_CHUNK, Math.min(total, (i + 1) * R2_CHUNK));
          const pr = await fetch(
            "/api/upload/part?videoId=" + encodeURIComponent(videoId) +
            "&uploadId=" + encodeURIComponent(r2UploadId) + "&partNumber=" + (i + 1),
            { method: "PUT", body: chunk }
          );
          const pd = await pr.json();
          if (!pr.ok) throw new Error(pd.error || "Roku upload failed");
          parts.push({ partNumber: pd.partNumber, etag: pd.etag });
          bar.style.width = (50 + Math.round(((i + 1) / totalParts) * 45)) + "%";
        }

        const doneRes = await fetch("/api/upload/complete", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ videoId, uploadId: r2UploadId, parts }),
        });
        const doneData = await doneRes.json();
        if (!doneRes.ok) throw new Error(doneData.error || "Could not finish Roku upload");

        bar.style.width = "100%";
        document.getElementById("formView").classList.add("hidden");
        document.getElementById("doneView").classList.remove("hidden");
      } catch (err) {
        if (r2UploadId && videoId) {
          await fetch("/api/upload/abort", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ videoId, uploadId: r2UploadId }),
          }).catch(() => {});
        }
        msg.className = "msg err";
        msg.textContent = "Error: " + err.message;
      } finally {
        chooseBtn.disabled = false;
        refreshBtn();
      }
    });
  </script>
</body>
</html>`;
}

function renderAdminHtml(origin, hasCreds, isConnected, msg) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>MohabbatTV — One-Time YouTube Setup</title>
  <style>
    body { margin: 0; font-family: -apple-system, sans-serif; background: #0b0e10; color: #fff; padding: 32px 16px; }
    .wrap { max-width: 560px; margin: 0 auto; }
    .card { background: #151c20; border: 1px solid #314048; border-radius: 16px; padding: 24px; margin-bottom: 18px; }
    h1 { margin: 0 0 8px; font-size: 22px; }
    p, li { color: #b3c2c9; font-size: 14px; line-height: 1.6; }
    label { display: block; font-size: 13px; color: #b3c2c9; margin: 14px 0 6px; font-weight: 600; }
    input { width: 100%; padding: 12px; border-radius: 10px; border: 1px solid #314048; background: #1e272d; color: #fff; font-size: 14px; box-sizing: border-box; }
    button, a.btn { display: inline-block; margin-top: 16px; padding: 12px 18px; border-radius: 10px; border: 0; background: #4cc9db; color: #0b0e10; font-weight: 700; font-size: 15px; cursor: pointer; text-decoration: none; }
    code { background: #1e272d; padding: 2px 6px; border-radius: 6px; color: #4cc9db; word-break: break-all; }
    .badge { display: inline-block; padding: 4px 10px; border-radius: 99px; font-size: 12px; font-weight: 700; margin-bottom: 12px; }
    .ok { background: rgba(56,193,114,.2); color: #38c172; }
    .no { background: rgba(239,83,80,.2); color: #ef5350; }
  </style>
</head>
<body>
  <div class="wrap">
    <p><a href="/" style="color:#4cc9db;">← Back to 2-Button Uploader</a></p>
    <div class="card">
      <h1>One-Time YouTube Setup</h1>
      <span class="badge ${isConnected ? "ok" : "no"}">${isConnected ? "✓ YouTube Connected" : "Not Connected Yet"}</span>
      ${msg ? `<p style="color:#4cc9db;font-weight:600;">${msg}</p>` : ""}
      <ol>
        <li>Open <strong>Google Cloud Console → APIs &amp; Services → Credentials</strong> (in the same project where YouTube Data API v3 is enabled).</li>
        <li>Click <strong>Create Credentials → OAuth client ID → Web application</strong>.</li>
        <li>Under <strong>Authorized redirect URIs</strong>, add:<br/><code>${origin}/oauth/callback</code></li>
        <li>Paste the <strong>Client ID</strong> and <strong>Client Secret</strong> below and click <strong>Save &amp; Connect YouTube</strong>.</li>
      </ol>
      <form id="credsForm">
        <label>Google OAuth Client ID</label>
        <input id="clientId" required placeholder="xxxx.apps.googleusercontent.com" />
        <label>Google OAuth Client Secret</label>
        <input id="clientSecret" type="password" required placeholder="GOCSPX-..." />
        <button type="submit">Save &amp; Connect YouTube</button>
      </form>
      ${hasCreds ? `<div style="margin-top:12px;"><button id="reconnectBtn" style="background:#1e272d;color:#fff;border:1px solid #314048;">Reconnect YouTube Account</button></div>` : ""}
      <div id="err" style="color:#ef5350;margin-top:10px;font-size:14px;"></div>
    </div>
  </div>
  <script>
    document.getElementById("credsForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const res = await fetch("/api/admin/youtube-creds", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId: document.getElementById("clientId").value,
          clientSecret: document.getElementById("clientSecret").value,
        }),
      });
      const data = await res.json();
      if (res.ok && data.authUrl) location.href = data.authUrl;
      else document.getElementById("err").textContent = data.error || "Failed";
    });
    const rb = document.getElementById("reconnectBtn");
    if (rb) rb.addEventListener("click", async () => {
      const res = await fetch("/api/admin/youtube-auth-url");
      const data = await res.json();
      if (res.ok && data.authUrl) location.href = data.authUrl;
    });
  </script>
</body>
</html>`;
}
