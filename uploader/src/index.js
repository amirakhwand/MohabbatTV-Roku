// MohabbatTV 2-Button Video Publisher — Cloudflare Worker
// Mobile-first, senior-friendly bilingual (English + Persian) uploader:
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
    throw new Error("YouTube is not connected yet. Open Admin Setup (/admin) to connect @mohabbattv once.");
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

    if (path === "/" && request.method === "GET") {
      const authed = await isAuthenticated(request, env);
      const yt = authed ? await getYouTubeConfig(env) : { refreshToken: "" };
      return new Response(renderMainHtml(authed, Boolean(yt.refreshToken)), {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
      });
    }

    if (path === "/admin" && request.method === "GET") {
      const authed = await isAuthenticated(request, env);
      if (!authed) return Response.redirect(`${origin}/`, 302);
      const yt = await getYouTubeConfig(env);
      return new Response(
        renderAdminHtml(origin, Boolean(yt.clientId && yt.clientSecret), Boolean(yt.refreshToken), url.searchParams.get("msg") || ""),
        { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } }
      );
    }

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
        const msg = tokenData.error_description || tokenData.error || "No refresh token returned. Remove app access in Google Account and reconnect.";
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

    if (path.startsWith("/api/")) {
      if (!(await isAuthenticated(request, env))) return json({ error: "Unauthorized" }, 401);
    }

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

        const sessionId = crypto.randomUUID();
        await env.CONFIG.put(`yt_sess:${sessionId}`, uploadUrl, { expirationTtl: 7200 });
        return json({ sessionId });
      } catch (err) {
        return json({ error: err.message || String(err) }, 500);
      }
    }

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

      if (ytRes.status === 308) return json({ done: false });
      if (ytRes.ok) {
        const data = await ytRes.json().catch(() => ({}));
        await env.CONFIG.delete(`yt_sess:${sessionId}`);
        return json({ done: true, videoId: data.id || "" });
      }
      const errText = await ytRes.text().catch(() => "");
      return json({ error: `YouTube chunk error (${ytRes.status}): ${errText.slice(0, 200)}` }, 502);
    }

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
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
  <meta name="theme-color" content="#0B0E10" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
  <meta name="apple-mobile-web-app-title" content="MohabbatTV" />
  <title>MohabbatTV — Video Publisher</title>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@500;600;700;800&family=Vazirmatn:wght@500;600;700;800&display=swap" rel="stylesheet" />
  <style>
    :root {
      --color-bg: #0b0e10;
      --color-surface: #131a1e;
      --color-surface-elevated: #1a2329;
      --color-border: #2a3740;
      --color-border-strong: #3c4f5c;
      --color-primary: #4cc9db;
      --color-primary-hover: #62d4e4;
      --color-on-primary: #071317;
      --color-success: #34d399;
      --color-success-bg: rgba(52, 211, 153, 0.14);
      --color-danger: #f87171;
      --color-danger-bg: rgba(248, 113, 113, 0.14);
      --color-text: #f8fafc;
      --color-text-secondary: #cbd5e1;
      --color-text-muted: #94a3b8;
      --radius-md: 14px;
      --radius-lg: 20px;
      --radius-xl: 24px;
      --space-1: 8px;
      --space-2: 16px;
      --space-3: 24px;
      --space-4: 32px;
      --font-sans: "Inter", "Vazirmatn", -apple-system, BlinkMacSystemFont, sans-serif;
      --font-fa: "Vazirmatn", "Inter", -apple-system, sans-serif;
      --t-fast: 150ms cubic-bezier(0.2, 0, 0, 1);
      --t-med: 240ms cubic-bezier(0.2, 0, 0, 1);
    }

    *, *::before, *::after { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }

    html, body {
      margin: 0;
      padding: 0;
      min-height: 100dvh;
      background-color: var(--color-bg);
      color: var(--color-text);
      font-family: var(--font-sans);
      font-size: 16px;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
      overflow-x: hidden;
    }

    body {
      background-image: radial-gradient(ellipse 85% 45% at 50% -10%, rgba(76, 201, 219, 0.16), transparent 65%);
      display: flex;
      flex-direction: column;
      align-items: center;
      padding-top: max(var(--space-3), env(safe-area-inset-top));
      padding-left: max(var(--space-2), env(safe-area-inset-left));
      padding-right: max(var(--space-2), env(safe-area-inset-right));
      padding-bottom: calc(116px + env(safe-area-inset-bottom));
    }

    .shell {
      width: 100%;
      max-width: 480px;
    }

    /* Header */
    .brand-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--space-2);
      margin-bottom: var(--space-3);
    }
    .brand-id {
      display: flex;
      align-items: center;
      gap: 14px;
    }
    .brand-mark {
      width: 52px;
      height: 52px;
      border-radius: 50%;
      background: linear-gradient(145deg, rgba(76, 201, 219, 0.22), rgba(76, 201, 219, 0.06));
      border: 2px solid var(--color-primary);
      display: grid;
      place-items: center;
      color: var(--color-primary);
      flex-shrink: 0;
      box-shadow: 0 0 24px rgba(76, 201, 219, 0.18);
    }
    .brand-title {
      margin: 0;
      font-size: 22px;
      font-weight: 800;
      letter-spacing: -0.02em;
      line-height: 1.2;
    }
    .brand-sub {
      margin: 2px 0 0;
      font-family: var(--font-fa);
      font-size: 14px;
      font-weight: 500;
      color: var(--color-text-secondary);
    }
    .icon-btn {
      width: 48px;
      height: 48px;
      border-radius: 14px;
      border: 1px solid var(--color-border);
      background: var(--color-surface);
      color: var(--color-text-secondary);
      display: grid;
      place-items: center;
      cursor: pointer;
      text-decoration: none;
      transition: background var(--t-fast), border-color var(--t-fast), color var(--t-fast);
    }
    .icon-btn:hover { background: var(--color-surface-elevated); border-color: var(--color-border-strong); color: var(--color-text); }
    .icon-btn:focus-visible { outline: 3px solid var(--color-primary); outline-offset: 2px; }

    /* Stepper */
    .stepper {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: var(--space-1);
      margin-bottom: var(--space-2);
    }
    .step-chip {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 10px 14px;
      border-radius: var(--radius-md);
      background: var(--color-surface);
      border: 1px solid var(--color-border);
      color: var(--color-text-muted);
      font-size: 13px;
      font-weight: 600;
      transition: border-color var(--t-med), color var(--t-med), background var(--t-med);
    }
    .step-chip.active {
      border-color: var(--color-primary);
      color: var(--color-text);
      background: rgba(76, 201, 219, 0.08);
    }
    .step-chip.done {
      border-color: rgba(52, 211, 153, 0.5);
      color: var(--color-success);
      background: var(--color-success-bg);
    }
    .step-num {
      width: 24px;
      height: 24px;
      border-radius: 50%;
      background: var(--color-surface-elevated);
      border: 1px solid var(--color-border-strong);
      display: grid;
      place-items: center;
      font-size: 12px;
      font-weight: 800;
      flex-shrink: 0;
    }
    .step-chip.active .step-num { background: var(--color-primary); color: var(--color-on-primary); border-color: var(--color-primary); }
    .step-chip.done .step-num { background: var(--color-success); color: var(--color-on-primary); border-color: var(--color-success); }

    /* Card */
    .card {
      background: var(--color-surface);
      border: 1px solid var(--color-border);
      border-radius: var(--radius-xl);
      padding: var(--space-3);
      box-shadow: 0 18px 40px rgba(0, 0, 0, 0.35);
    }

    /* Alert Banner */
    .banner {
      display: flex;
      align-items: flex-start;
      gap: 12px;
      padding: 14px 16px;
      border-radius: var(--radius-md);
      background: var(--color-danger-bg);
      border: 1px solid rgba(248, 113, 113, 0.4);
      color: var(--color-text);
      font-size: 14px;
      margin-bottom: var(--space-3);
    }
    .banner svg { color: var(--color-danger); flex-shrink: 0; margin-top: 2px; }
    .banner a { color: var(--color-primary); font-weight: 700; text-decoration: underline; }

    /* Choose Video Picker */
    .picker-btn {
      width: 100%;
      min-height: 124px;
      padding: var(--space-3) var(--space-2);
      border-radius: var(--radius-lg);
      border: 2px dashed var(--color-border-strong);
      background: var(--color-surface-elevated);
      color: var(--color-text);
      cursor: pointer;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 10px;
      text-align: center;
      transition: border-color var(--t-fast), background var(--t-fast);
    }
    .picker-btn:hover { border-color: var(--color-primary); background: rgba(76, 201, 219, 0.08); }
    .picker-btn:active { background: rgba(76, 201, 219, 0.14); }
    .picker-btn:focus-visible { outline: 3px solid var(--color-primary); outline-offset: 2px; }
    .picker-btn.has-file {
      min-height: 80px;
      border-style: solid;
      border-color: rgba(52, 211, 153, 0.65);
      background: var(--color-success-bg);
      padding: 14px 16px;
      flex-direction: row;
      justify-content: flex-start;
      text-align: left;
      gap: 14px;
    }
    .picker-icon-ring {
      width: 56px;
      height: 56px;
      border-radius: 16px;
      background: rgba(76, 201, 219, 0.14);
      color: var(--color-primary);
      display: grid;
      place-items: center;
      flex-shrink: 0;
    }
    .picker-btn.has-file .picker-icon-ring {
      width: 48px;
      height: 48px;
      background: rgba(52, 211, 153, 0.2);
      color: var(--color-success);
    }
    .picker-label-en { display: block; font-size: 19px; font-weight: 700; line-height: 1.25; }
    .picker-label-fa { display: block; font-family: var(--font-fa); font-size: 16px; font-weight: 600; color: var(--color-text-secondary); margin-top: 2px; }
    .picker-file-meta { font-size: 13px; color: var(--color-text-secondary); margin-top: 2px; word-break: break-word; }

    /* Local Video Preview */
    .video-preview-wrap {
      margin-top: var(--space-2);
      border-radius: var(--radius-md);
      overflow: hidden;
      background: #000;
      border: 1px solid var(--color-border);
      aspect-ratio: 16 / 9;
      position: relative;
    }
    .video-preview-wrap video {
      width: 100%;
      height: 100%;
      object-fit: contain;
      display: block;
    }

    /* Form Controls */
    .field-group { margin-top: var(--space-3); }
    .field-label {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      gap: var(--space-1);
      margin-bottom: var(--space-1);
      font-size: 15px;
      font-weight: 600;
      color: var(--color-text-secondary);
    }
    .field-label .fa { font-family: var(--font-fa); font-size: 15px; }
    .text-input {
      width: 100%;
      min-height: 58px;
      padding: 14px 16px;
      border-radius: var(--radius-md);
      border: 2px solid var(--color-border);
      background: var(--color-surface-elevated);
      color: var(--color-text);
      font-family: var(--font-fa);
      font-size: 18px;
      font-weight: 500;
      outline: none;
      transition: border-color var(--t-fast), box-shadow var(--t-fast);
    }
    .text-input::placeholder { color: var(--color-text-muted); }
    .text-input:focus {
      border-color: var(--color-primary);
      box-shadow: 0 0 0 3px rgba(76, 201, 219, 0.22);
    }

    /* Segmented Type Toggle */
    .seg-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 12px;
      margin-top: var(--space-2);
    }
    .seg-btn {
      min-height: 64px;
      padding: 10px 14px;
      border-radius: var(--radius-md);
      border: 2px solid var(--color-border);
      background: var(--color-surface-elevated);
      color: var(--color-text-secondary);
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 10px;
      font-weight: 700;
      transition: border-color var(--t-fast), background var(--t-fast), color var(--t-fast);
    }
    .seg-btn:focus-visible { outline: 3px solid var(--color-primary); outline-offset: 2px; }
    .seg-btn.active {
      border-color: var(--color-primary);
      background: rgba(76, 201, 219, 0.14);
      color: var(--color-text);
    }
    .seg-btn.active svg { color: var(--color-primary); }
    .seg-text { display: flex; flex-direction: column; align-items: flex-start; line-height: 1.25; }
    .seg-en { font-size: 16px; }
    .seg-fa { font-family: var(--font-fa); font-size: 14px; font-weight: 600; opacity: 0.9; }

    /* Sticky Bottom Action Bar (Safe-area compliant) */
    .sticky-bar {
      position: fixed;
      left: 0;
      right: 0;
      bottom: 0;
      z-index: 20;
      background: rgba(11, 14, 16, 0.88);
      backdrop-filter: blur(16px);
      -webkit-backdrop-filter: blur(16px);
      border-top: 1px solid var(--color-border);
      padding: 14px max(var(--space-2), env(safe-area-inset-left)) calc(14px + env(safe-area-inset-bottom)) max(var(--space-2), env(safe-area-inset-right));
      display: flex;
      justify-content: center;
    }
    .sticky-inner { width: 100%; max-width: 480px; }

    .cta-btn {
      width: 100%;
      min-height: 64px;
      padding: 12px 20px;
      border-radius: 16px;
      border: 0;
      background: var(--color-primary);
      color: var(--color-on-primary);
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 12px;
      font-weight: 800;
      transition: background var(--t-fast), opacity var(--t-fast);
    }
    .cta-btn:hover:not(:disabled) { background: var(--color-primary-hover); }
    .cta-btn:active:not(:disabled) { opacity: 0.9; }
    .cta-btn:focus-visible { outline: 3px solid var(--color-text); outline-offset: 2px; }
    .cta-btn:disabled {
      background: var(--color-surface-elevated);
      color: var(--color-text-muted);
      border: 1px solid var(--color-border);
      cursor: not-allowed;
    }
    .cta-text { display: flex; flex-direction: column; align-items: flex-start; text-align: left; line-height: 1.25; }
    .cta-en { font-size: 17px; }
    .cta-fa { font-family: var(--font-fa); font-size: 15px; font-weight: 700; opacity: 0.88; }

    /* Progress & Feedback */
    .progress-card {
      margin-top: var(--space-3);
      padding: 18px;
      border-radius: var(--radius-md);
      background: var(--color-surface-elevated);
      border: 1px solid var(--color-border);
    }
    .progress-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 15px;
      font-weight: 700;
      margin-bottom: 10px;
    }
    .progress-track {
      height: 12px;
      border-radius: 999px;
      background: var(--color-bg);
      overflow: hidden;
    }
    .progress-fill {
      height: 100%;
      width: 0%;
      border-radius: 999px;
      background: linear-gradient(90deg, var(--color-primary), #7ee2f0);
      transition: width var(--t-med);
    }
    .progress-sub {
      margin-top: 10px;
      font-family: var(--font-fa);
      font-size: 15px;
      color: var(--color-text-secondary);
    }
    .inline-err {
      margin-top: 12px;
      padding: 12px 14px;
      border-radius: 12px;
      background: var(--color-danger-bg);
      border: 1px solid rgba(248, 113, 113, 0.45);
      color: #fecaca;
      font-size: 15px;
      font-weight: 600;
      line-height: 1.45;
    }

    /* Success State */
    .done-wrap { text-align: center; padding: var(--space-2) 0; }
    .done-icon {
      width: 80px;
      height: 80px;
      border-radius: 50%;
      margin: 0 auto var(--space-2);
      background: var(--color-success-bg);
      border: 2px solid rgba(52, 211, 153, 0.5);
      color: var(--color-success);
      display: grid;
      place-items: center;
    }
    .done-title { margin: 0; font-size: 22px; font-weight: 800; color: var(--color-text); }
    .done-fa { margin: 6px 0 0; font-family: var(--font-fa); font-size: 19px; font-weight: 700; color: var(--color-success); }
    .done-note { margin: 12px 0 var(--space-3); font-size: 15px; color: var(--color-text-secondary); }

    .footer-meta {
      margin-top: var(--space-3);
      display: flex;
      justify-content: center;
      gap: 20px;
      font-size: 14px;
    }
    .footer-meta a {
      color: var(--color-text-muted);
      text-decoration: none;
      padding: 8px 4px;
      min-height: 44px;
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .footer-meta a:hover { color: var(--color-text); }

    .hidden { display: none !important; }

    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after { transition: none !important; animation: none !important; }
    }
  </style>
</head>
<body>
  <main class="shell">
    <header class="brand-header">
      <div class="brand-id">
        <div class="brand-mark" aria-hidden="true">
          <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polygon points="6 3 20 12 6 21 6 3"/></svg>
        </div>
        <div>
          <h1 class="brand-title">MohabbatTV</h1>
          <p class="brand-sub">ارسال ویدیو به یوتیوب و روکو</p>
        </div>
      </div>
      ${authed ? `<a href="/admin" class="icon-btn" aria-label="Admin Setup" title="Admin Setup">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
      </a>` : ""}
    </header>

    <!-- Login View -->
    <section id="loginCard" class="card ${authed ? "hidden" : ""}" aria-label="Sign in">
      <form id="loginForm" novalidate>
        <label class="field-label" for="passcode">
          <span>Passcode</span>
          <span class="fa">رمز ورود</span>
        </label>
        <input id="passcode" class="text-input" type="password" placeholder="Enter passcode" autocomplete="current-password" required />
        <div id="loginErr" class="inline-err hidden" role="alert"></div>
        <button type="submit" class="cta-btn" style="margin-top:20px;">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
          <span class="cta-text">
            <span class="cta-en">Unlock Publisher</span>
            <span class="cta-fa">ورود به بخش ارسال ویدیو</span>
          </span>
        </button>
      </form>
    </section>

    <!-- Main 2-Step Publisher -->
    <div id="publisherArea" class="${authed ? "" : "hidden"}">
      <div class="stepper" aria-label="Upload steps">
        <div id="step1Chip" class="step-chip active">
          <span class="step-num">1</span>
          <span>Choose Video</span>
        </div>
        <div id="step2Chip" class="step-chip">
          <span class="step-num">2</span>
          <span>Publish</span>
        </div>
      </div>

      <section class="card">
        ${!ytConnected ? `<div class="banner" role="status">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
          <div>One-time setup needed: <a href="/admin">Connect @mohabbattv YouTube channel</a></div>
        </div>` : ""}

        <div id="formView">
          <input id="fileInput" type="file" accept="video/*" class="hidden" />
          <button id="chooseBtn" type="button" class="picker-btn">
            <span id="pickerIcon" class="picker-icon-ring" aria-hidden="true">
              <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
            </span>
            <span>
              <span id="chooseEn" class="picker-label-en">Choose Video from Phone</span>
              <span id="chooseFa" class="picker-label-fa">انتخاب ویدیو از گالری گوشی</span>
              <span id="chooseMeta" class="picker-file-meta hidden"></span>
            </span>
          </button>

          <div id="videoPreviewWrap" class="video-preview-wrap hidden">
            <video id="videoPreview" playsinline muted controls preload="metadata"></video>
          </div>

          <div class="field-group">
            <label class="field-label" for="titleInput">
              <span>Video Title</span>
              <span class="fa">عنوان ویدیو</span>
            </label>
            <input id="titleInput" class="text-input" type="text" dir="auto" placeholder="عنوان ویدیو را بنویسید..." />
          </div>

          <div class="field-group">
            <div class="field-label">
              <span>Format</span>
              <span class="fa">نوع ویدیو</span>
            </div>
            <div class="seg-grid" role="group" aria-label="Video format">
              <button id="typeVideo" type="button" class="seg-btn active" aria-pressed="true">
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="4" width="20" height="16" rx="2"/><polygon points="10 9 15 12 10 15 10 9"/></svg>
                <span class="seg-text">
                  <span class="seg-en">Video</span>
                  <span class="seg-fa">ویدیو</span>
                </span>
              </button>
              <button id="typeShort" type="button" class="seg-btn" aria-pressed="false">
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="6" y="2" width="12" height="20" rx="2"/><polygon points="10 9 15 12 10 15 10 9"/></svg>
                <span class="seg-text">
                  <span class="seg-en">Short</span>
                  <span class="seg-fa">کلیپ کوتاه</span>
                </span>
              </button>
            </div>
          </div>

          <div id="progressBox" class="progress-card hidden" aria-live="polite">
            <div class="progress-head">
              <span id="statusTitle">Uploading...</span>
              <span id="statusPct">0%</span>
            </div>
            <div class="progress-track"><div id="barFill" class="progress-fill"></div></div>
            <div id="statusFa" class="progress-sub">در حال ارسال...</div>
          </div>

          <div id="uploadErr" class="inline-err hidden" role="alert"></div>
        </div>

        <div id="doneView" class="done-wrap hidden" aria-live="polite">
          <div class="done-icon" aria-hidden="true">
            <svg width="42" height="42" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
          </div>
          <h2 class="done-title">Published to YouTube &amp; Roku!</h2>
          <p class="done-fa">ویدیو در یوتیوب و روکو منتشر شد</p>
          <p class="done-note">It will appear on your Roku TV automatically in about 1 minute.</p>
          <button id="anotherBtn" type="button" class="cta-btn">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
            <span class="cta-text">
              <span class="cta-en">Upload Another Video</span>
              <span class="cta-fa">ارسال ویدیوی جدید</span>
            </span>
          </button>
        </div>
      </section>

      <div class="footer-meta">
        <a href="#" id="logoutLink">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>
          <span>Sign Out</span>
        </a>
      </div>
    </div>
  </main>

  <!-- Sticky Bottom Publish CTA -->
  <div id="stickyBar" class="sticky-bar ${authed ? "" : "hidden"}">
    <div class="sticky-inner">
      <button id="publishBtn" type="button" class="cta-btn" disabled>
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>
        <span class="cta-text">
          <span class="cta-en">Publish to YouTube &amp; Roku</span>
          <span class="cta-fa">انتشار در یوتیوب و روکو</span>
        </span>
      </button>
    </div>
  </div>

  <script>
    const YT_CHUNK = 8 * 1024 * 1024;
    const R2_CHUNK = 10 * 1024 * 1024;
    let pickedFile = null;
    let previewUrl = "";
    let isShort = false;

    const CHECK_SVG = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
    const UPLOAD_SVG = '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>';

    function fmtSize(b) {
      return b < 1048576 ? (b / 1024).toFixed(0) + " KB" : (b / 1048576).toFixed(1) + " MB";
    }

    function buzz() {
      if (navigator.vibrate) navigator.vibrate(12);
    }

    function updateSteps() {
      const hasTitle = document.getElementById("titleInput").value.trim().length > 0;
      const ready = Boolean(pickedFile && hasTitle);
      document.getElementById("publishBtn").disabled = !ready;

      const s1 = document.getElementById("step1Chip");
      const s2 = document.getElementById("step2Chip");
      if (pickedFile) {
        s1.className = "step-chip done";
        s2.className = ready ? "step-chip active" : "step-chip";
      } else {
        s1.className = "step-chip active";
        s2.className = "step-chip";
      }
    }

    document.getElementById("loginForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const err = document.getElementById("loginErr");
      err.classList.add("hidden");
      const res = await fetch("/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ passcode: document.getElementById("passcode").value }),
      });
      if (res.ok) {
        location.reload();
      } else {
        err.textContent = "Incorrect passcode / رمز اشتباه است";
        err.classList.remove("hidden");
      }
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
      buzz();

      const btn = document.getElementById("chooseBtn");
      btn.classList.add("has-file");
      document.getElementById("pickerIcon").innerHTML = CHECK_SVG;
      document.getElementById("chooseEn").textContent = pickedFile.name;
      document.getElementById("chooseFa").classList.add("hidden");
      const meta = document.getElementById("chooseMeta");
      meta.textContent = fmtSize(pickedFile.size) + " · Tap to change video";
      meta.classList.remove("hidden");

      if (previewUrl) URL.revokeObjectURL(previewUrl);
      previewUrl = URL.createObjectURL(pickedFile);
      const vid = document.getElementById("videoPreview");
      vid.src = previewUrl;
      document.getElementById("videoPreviewWrap").classList.remove("hidden");

      if (!document.getElementById("titleInput").value.trim()) {
        document.getElementById("titleInput").value = pickedFile.name.replace(/\\.[^.]+$/, "");
      }
      document.getElementById("uploadErr").classList.add("hidden");
      updateSteps();
    });

    document.getElementById("titleInput").addEventListener("input", updateSteps);

    document.getElementById("typeVideo").addEventListener("click", () => {
      isShort = false;
      document.getElementById("typeVideo").classList.add("active");
      document.getElementById("typeVideo").setAttribute("aria-pressed", "true");
      document.getElementById("typeShort").classList.remove("active");
      document.getElementById("typeShort").setAttribute("aria-pressed", "false");
    });

    document.getElementById("typeShort").addEventListener("click", () => {
      isShort = true;
      document.getElementById("typeShort").classList.add("active");
      document.getElementById("typeShort").setAttribute("aria-pressed", "true");
      document.getElementById("typeVideo").classList.remove("active");
      document.getElementById("typeVideo").setAttribute("aria-pressed", "false");
    });

    document.getElementById("anotherBtn").addEventListener("click", () => {
      pickedFile = null;
      fileInput.value = "";
      if (previewUrl) { URL.revokeObjectURL(previewUrl); previewUrl = ""; }
      document.getElementById("videoPreview").removeAttribute("src");
      document.getElementById("videoPreviewWrap").classList.add("hidden");
      document.getElementById("titleInput").value = "";
      const btn = document.getElementById("chooseBtn");
      btn.classList.remove("has-file");
      document.getElementById("pickerIcon").innerHTML = UPLOAD_SVG;
      document.getElementById("chooseEn").textContent = "Choose Video from Phone";
      document.getElementById("chooseFa").classList.remove("hidden");
      document.getElementById("chooseMeta").classList.add("hidden");
      document.getElementById("progressBox").classList.add("hidden");
      document.getElementById("uploadErr").classList.add("hidden");
      document.getElementById("doneView").classList.add("hidden");
      document.getElementById("formView").classList.remove("hidden");
      document.getElementById("stickyBar").classList.remove("hidden");
      updateSteps();
    });

    document.getElementById("publishBtn").addEventListener("click", async () => {
      if (!pickedFile) return;
      const title = document.getElementById("titleInput").value.trim();
      if (!title) return;

      const pubBtn = document.getElementById("publishBtn");
      const chooseBtn = document.getElementById("chooseBtn");
      const box = document.getElementById("progressBox");
      const bar = document.getElementById("barFill");
      const stTitle = document.getElementById("statusTitle");
      const stPct = document.getElementById("statusPct");
      const stFa = document.getElementById("statusFa");
      const errBox = document.getElementById("uploadErr");

      pubBtn.disabled = true;
      chooseBtn.disabled = true;
      errBox.classList.add("hidden");
      box.classList.remove("hidden");
      bar.style.width = "4%";
      stTitle.textContent = "Uploading to YouTube...";
      stPct.textContent = "4%";
      stFa.textContent = "در حال ارسال به یوتیوب...";

      let r2UploadId = "";
      let videoId = "";
      try {
        const contentType = pickedFile.type || "video/mp4";

        const ytStartRes = await fetch("/api/youtube/start", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title, isShort, contentType, fileSize: pickedFile.size }),
        });
        const ytStart = await ytStartRes.json();
        if (!ytStartRes.ok) throw new Error(ytStart.error || "Could not start YouTube upload");

        const total = pickedFile.size;
        let offset = 0;
        while (offset < total) {
          const end = Math.min(offset + YT_CHUNK, total) - 1;
          const chunk = pickedFile.slice(offset, end + 1);
          const res = await fetch(
            "/api/youtube/chunk?sessionId=" + encodeURIComponent(ytStart.sessionId) +
            "&start=" + offset + "&end=" + end + "&total=" + total +
            "&contentType=" + encodeURIComponent(contentType),
            { method: "PUT", body: chunk }
          );
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || "YouTube upload failed");
          const pct = Math.max(5, Math.round(((end + 1) / total) * 50));
          bar.style.width = pct + "%";
          stPct.textContent = pct + "%";
          if (data.done && data.videoId) videoId = data.videoId;
          offset = end + 1;
        }
        if (!videoId) throw new Error("YouTube did not return a video ID");

        stTitle.textContent = "Sending to Roku TV...";
        stFa.textContent = "در حال ارسال به روکو...";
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
          const pct = 50 + Math.round(((i + 1) / totalParts) * 45);
          bar.style.width = pct + "%";
          stPct.textContent = pct + "%";
        }

        const doneRes = await fetch("/api/upload/complete", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ videoId, uploadId: r2UploadId, parts }),
        });
        const doneData = await doneRes.json();
        if (!doneRes.ok) throw new Error(doneData.error || "Could not finish Roku upload");

        bar.style.width = "100%";
        stPct.textContent = "100%";
        buzz();
        document.getElementById("step2Chip").className = "step-chip done";
        document.getElementById("formView").classList.add("hidden");
        document.getElementById("stickyBar").classList.add("hidden");
        document.getElementById("doneView").classList.remove("hidden");
      } catch (err) {
        if (r2UploadId && videoId) {
          await fetch("/api/upload/abort", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ videoId, uploadId: r2UploadId }),
          }).catch(() => {});
        }
        box.classList.add("hidden");
        errBox.textContent = err.message;
        errBox.classList.remove("hidden");
      } finally {
        chooseBtn.disabled = false;
        updateSteps();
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
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
  <meta name="theme-color" content="#0B0E10" />
  <title>MohabbatTV — One-Time YouTube Setup</title>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@500;600;700;800&display=swap" rel="stylesheet" />
  <style>
    :root {
      --bg: #0b0e10; --surface: #131a1e; --field: #1a2329; --border: #2a3740;
      --primary: #4cc9db; --on-primary: #071317; --text: #f8fafc; --muted: #cbd5e1;
      --ok: #34d399; --danger: #f87171;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0; font-family: "Inter", -apple-system, sans-serif;
      background: var(--bg); color: var(--text);
      padding: max(24px, env(safe-area-inset-top)) 16px max(32px, env(safe-area-inset-bottom));
      line-height: 1.55;
    }
    .wrap { max-width: 560px; margin: 0 auto; }
    .back { display: inline-flex; align-items: center; gap: 6px; color: var(--primary); text-decoration: none; font-weight: 600; min-height: 44px; margin-bottom: 8px; }
    .card { background: var(--surface); border: 1px solid var(--border); border-radius: 20px; padding: 24px; }
    h1 { margin: 0 0 10px; font-size: 22px; font-weight: 800; }
    p, li { color: var(--muted); font-size: 15px; }
    ol { padding-left: 20px; }
    li { margin-bottom: 8px; }
    label { display: block; font-size: 14px; color: var(--muted); margin: 16px 0 6px; font-weight: 600; }
    input {
      width: 100%; min-height: 52px; padding: 12px 14px; border-radius: 12px;
      border: 2px solid var(--border); background: var(--field); color: var(--text); font-size: 16px; outline: none;
    }
    input:focus { border-color: var(--primary); }
    button {
      width: 100%; min-height: 54px; margin-top: 18px; border-radius: 14px; border: 0;
      background: var(--primary); color: var(--on-primary); font-weight: 700; font-size: 16px; cursor: pointer;
    }
    .btn-secondary { background: var(--field); color: var(--text); border: 1px solid var(--border); margin-top: 10px; }
    code { background: var(--field); padding: 3px 8px; border-radius: 8px; color: var(--primary); word-break: break-all; font-size: 13px; }
    .badge { display: inline-flex; align-items: center; gap: 6px; padding: 6px 12px; border-radius: 999px; font-size: 13px; font-weight: 700; margin-bottom: 14px; }
    .ok { background: rgba(52,211,153,.16); color: var(--ok); }
    .no { background: rgba(248,113,113,.16); color: var(--danger); }
  </style>
</head>
<body>
  <div class="wrap">
    <a class="back" href="/">← Back to 2-Button Publisher</a>
    <div class="card">
      <h1>One-Time YouTube Setup</h1>
      <span class="badge ${isConnected ? "ok" : "no"}">${isConnected ? "Connected to YouTube" : "Not Connected Yet"}</span>
      ${msg ? `<p style="color:#4cc9db;font-weight:600;">${msg}</p>` : ""}
      <ol>
        <li>Open <strong>Google Cloud Console → APIs &amp; Services → Credentials</strong> (in the project with YouTube Data API v3).</li>
        <li>Create <strong>OAuth client ID → Web application</strong>.</li>
        <li>Add this <strong>Authorized redirect URI</strong>:<br/><code>${origin}/oauth/callback</code></li>
        <li>Paste the <strong>Client ID</strong> and <strong>Client Secret</strong> below and click <strong>Save &amp; Connect YouTube</strong>.</li>
      </ol>
      <form id="credsForm">
        <label for="clientId">Google OAuth Client ID</label>
        <input id="clientId" required placeholder="xxxx.apps.googleusercontent.com" />
        <label for="clientSecret">Google OAuth Client Secret</label>
        <input id="clientSecret" type="password" required placeholder="GOCSPX-..." />
        <button type="submit">Save &amp; Connect YouTube</button>
      </form>
      ${hasCreds ? `<button id="reconnectBtn" type="button" class="btn-secondary">Reconnect YouTube Account</button>` : ""}
      <div id="err" style="color:#f87171;margin-top:12px;font-size:14px;font-weight:600;"></div>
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
