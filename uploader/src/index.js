// MohabbatTV Roku Video Uploader — Cloudflare Worker
// Password-protected uploader that streams MP4 files into Cloudflare R2
// (`videos/<youtube-id>.mp4`) via R2 multipart uploads, lists hosted videos,
// and triggers the GitHub Actions Roku feed sync automatically.

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const COOKIE_NAME = "mtv_session";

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

async function triggerGitHubSync(env) {
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPO || !env.GITHUB_WORKFLOW) {
    return { triggered: false, reason: "GITHUB_TOKEN not configured" };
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

    if (path === "/" && request.method === "GET") {
      const authed = await isAuthenticated(request, env);
      return new Response(renderHtml(authed, env.R2_PUBLIC_URL || ""), {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }

    if (path === "/api/login" && request.method === "POST") {
      if (!env.UPLOAD_PASSCODE) return json({ error: "Server passcode not configured" }, 500);
      const body = await request.json().catch(() => ({}));
      const pass = String(body.passcode || "");
      if (!timingSafeEqual(pass, env.UPLOAD_PASSCODE)) {
        return json({ error: "Incorrect passcode" }, 401);
      }
      const token = await hmacHex(env.UPLOAD_PASSCODE, "mohabbattv-admin-v1");
      return json(
        { ok: true },
        200,
        {
          "Set-Cookie": `${COOKIE_NAME}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=2592000`,
        }
      );
    }

    if (path === "/api/logout" && request.method === "POST") {
      return json(
        { ok: true },
        200,
        { "Set-Cookie": `${COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0` }
      );
    }

    // All remaining /api/* endpoints require authentication.
    if (path.startsWith("/api/")) {
      if (!(await isAuthenticated(request, env))) {
        return json({ error: "Unauthorized" }, 401);
      }
    }

    // List uploaded MP4s in R2
    if (path === "/api/videos" && request.method === "GET") {
      const listed = await env.VIDEOS.list({ prefix: "videos/", limit: 500 });
      const base = (env.R2_PUBLIC_URL || "").replace(/\/$/, "");
      const videos = listed.objects
        .filter((obj) => obj.key.endsWith(".mp4"))
        .map((obj) => {
          const id = obj.key.slice("videos/".length, -".mp4".length);
          return {
            id,
            size: obj.size,
            uploaded: obj.uploaded,
            url: `${base}/${obj.key}`,
            thumb: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
          };
        })
        .sort((a, b) => new Date(b.uploaded) - new Date(a.uploaded));
      return json({ videos });
    }

    // Delete a video from R2
    if (path.startsWith("/api/videos/") && request.method === "DELETE") {
      const id = path.slice("/api/videos/".length);
      if (!VIDEO_ID_RE.test(id)) return json({ error: "Invalid YouTube video ID" }, 400);
      await env.VIDEOS.delete(`videos/${id}.mp4`);
      const sync = await triggerGitHubSync(env);
      return json({ ok: true, id, sync });
    }

    // Start R2 multipart upload
    if (path === "/api/upload/start" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const id = String(body.videoId || "").trim();
      if (!VIDEO_ID_RE.test(id)) return json({ error: "Invalid 11-character YouTube video ID" }, 400);
      const key = `videos/${id}.mp4`;
      const multipart = await env.VIDEOS.createMultipartUpload(key, {
        httpMetadata: {
          contentType: "video/mp4",
          cacheControl: "public, max-age=31536000, immutable",
        },
      });
      return json({ uploadId: multipart.uploadId, key, videoId: id });
    }

    // Upload one part (chunk)
    if (path === "/api/upload/part" && request.method === "PUT") {
      const videoId = url.searchParams.get("videoId") || "";
      const uploadId = url.searchParams.get("uploadId") || "";
      const partNumber = Number(url.searchParams.get("partNumber") || "0");
      if (!VIDEO_ID_RE.test(videoId) || !uploadId || !Number.isInteger(partNumber) || partNumber < 1) {
        return json({ error: "Invalid upload part parameters" }, 400);
      }
      const key = `videos/${videoId}.mp4`;
      const multipart = env.VIDEOS.resumeMultipartUpload(key, uploadId);
      const uploadedPart = await multipart.uploadPart(partNumber, request.body);
      return json({ partNumber: uploadedPart.partNumber, etag: uploadedPart.etag });
    }

    // Complete R2 multipart upload + trigger GitHub sync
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

    // Abort multipart upload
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

    // Manual sync trigger button
    if (path === "/api/sync" && request.method === "POST") {
      const sync = await triggerGitHubSync(env);
      return json({ ok: sync.triggered, sync });
    }

    return new Response("Not found", { status: 404 });
  },
};

function renderHtml(authed, publicBase) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>MohabbatTV — Roku Video Uploader</title>
  <style>
    :root {
      --bg: #0b0e10;
      --surface: #141a1e;
      --surface-2: #1c2429;
      --border: #2b363d;
      --accent: #4cc9db;
      --accent-dark: #0b0e10;
      --text: #f3f6f8;
      --muted: #9eb0b8;
      --danger: #ef5350;
      --ok: #4caf50;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: radial-gradient(circle at 50% 0%, #12232b 0%, var(--bg) 55%);
      color: var(--text);
      min-height: 100vh;
    }
    .wrap { max-width: 960px; margin: 0 auto; padding: 32px 20px 80px; }
    header {
      display: flex; align-items: center; justify-content: space-between;
      gap: 16px; margin-bottom: 28px; flex-wrap: wrap;
    }
    .brand { display: flex; align-items: center; gap: 14px; }
    .dot {
      width: 44px; height: 44px; border-radius: 50%;
      background: linear-gradient(135deg, var(--accent), #256f7c);
      display: grid; place-items: center; font-weight: 700; color: var(--accent-dark); font-size: 18px;
    }
    h1 { margin: 0; font-size: 22px; font-weight: 700; }
    .sub { margin: 2px 0 0; color: var(--muted); font-size: 13px; }
    .card {
      background: var(--surface); border: 1px solid var(--border);
      border-radius: 16px; padding: 24px; margin-bottom: 24px;
    }
    label { display: block; font-size: 13px; font-weight: 600; color: var(--muted); margin-bottom: 8px; }
    input[type="text"], input[type="password"] {
      width: 100%; padding: 12px 14px; border-radius: 10px;
      border: 1px solid var(--border); background: var(--surface-2);
      color: var(--text); font-size: 15px; outline: none;
    }
    input:focus { border-color: var(--accent); }
    .btn {
      display: inline-flex; align-items: center; justify-content: center; gap: 8px;
      padding: 12px 20px; border-radius: 10px; border: 0; cursor: pointer;
      font-weight: 600; font-size: 14px; transition: opacity .15s, transform .1s;
    }
    .btn:active { transform: scale(0.98); }
    .btn:disabled { opacity: .45; cursor: not-allowed; }
    .btn-primary { background: var(--accent); color: var(--accent-dark); }
    .btn-ghost { background: var(--surface-2); color: var(--text); border: 1px solid var(--border); }
    .btn-danger { background: transparent; color: var(--danger); border: 1px solid rgba(239,83,80,.35); padding: 7px 12px; font-size: 12px; }
    .dropzone {
      border: 2px dashed var(--border); border-radius: 14px; padding: 34px 20px;
      text-align: center; cursor: pointer; transition: border-color .15s, background .15s;
      margin-top: 16px;
    }
    .dropzone.drag { border-color: var(--accent); background: rgba(76,201,219,.08); }
    .dropzone strong { display: block; font-size: 15px; margin-bottom: 6px; }
    .dropzone span { color: var(--muted); font-size: 13px; }
    .preview-row {
      display: flex; align-items: center; gap: 16px; margin-top: 16px;
      padding: 12px; border-radius: 12px; background: var(--surface-2);
    }
    .preview-row img { width: 144px; height: 81px; object-fit: cover; border-radius: 8px; background: #000; }
    .progress-wrap { margin-top: 18px; display: none; }
    .bar-bg { height: 10px; border-radius: 99px; background: var(--surface-2); overflow: hidden; }
    .bar-fill { height: 100%; width: 0%; background: var(--accent); transition: width .15s; }
    .status { margin-top: 10px; font-size: 13px; color: var(--muted); }
    .status.ok { color: var(--ok); }
    .status.err { color: var(--danger); }
    .grid {
      display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
      gap: 16px; margin-top: 16px;
    }
    .item {
      background: var(--surface-2); border: 1px solid var(--border);
      border-radius: 12px; overflow: hidden; display: flex; flex-direction: column;
    }
    .item img { width: 100%; aspect-ratio: 16/9; object-fit: cover; background: #000; }
    .item-body { padding: 12px; display: flex; flex-direction: column; gap: 8px; flex: 1; }
    .item-id { font-family: ui-monospace, monospace; font-size: 13px; color: var(--accent); }
    .item-meta { font-size: 12px; color: var(--muted); }
    .item-actions { display: flex; gap: 8px; margin-top: auto; padding-top: 6px; }
    .item-actions a {
      flex: 1; text-align: center; text-decoration: none; padding: 7px 10px;
      border-radius: 8px; font-size: 12px; font-weight: 600;
      background: rgba(76,201,219,.14); color: var(--accent);
    }
    .row { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; }
    .hidden { display: none !important; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div class="brand">
        <div class="dot">M</div>
        <div>
          <h1>MohabbatTV Roku Uploader</h1>
          <div class="sub">Upload MP4 videos &amp; shorts directly to Cloudflare R2 for in-app Roku playback</div>
        </div>
      </div>
      <div id="headerActions" class="row ${authed ? "" : "hidden"}">
        <button id="syncBtn" class="btn btn-ghost">Sync Roku Feed Now</button>
        <button id="logoutBtn" class="btn btn-ghost">Sign Out</button>
      </div>
    </header>

    <div id="loginCard" class="card ${authed ? "hidden" : ""}" style="max-width:420px;margin:60px auto;">
      <h2 style="margin:0 0 8px;font-size:18px;">Sign In</h2>
      <p class="sub" style="margin-bottom:18px;">Enter your MohabbatTV uploader passcode to manage Roku videos.</p>
      <form id="loginForm">
        <label for="passcode">Passcode</label>
        <input id="passcode" type="password" placeholder="Enter passcode" autocomplete="current-password" required />
        <div style="margin-top:16px;">
          <button type="submit" class="btn btn-primary" style="width:100%;">Unlock Uploader</button>
        </div>
        <div id="loginStatus" class="status"></div>
      </form>
    </div>

    <div id="appArea" class="${authed ? "" : "hidden"}">
      <div class="card">
        <h2 style="margin:0 0 6px;font-size:18px;">1. Upload Video or Short to Roku</h2>
        <p class="sub" style="margin-bottom:18px;">
          Paste the YouTube video or Short link, drop the MP4 file, and click Publish. It uploads to Cloudflare R2 and automatically syncs your Roku app.
        </p>

        <label for="ytInput">YouTube Link or Video ID (Works for Videos, Shorts &amp; Live replays)</label>
        <input id="ytInput" type="text" placeholder="https://www.youtube.com/watch?v=... or https://youtube.com/shorts/..." />

        <div id="ytPreview" class="preview-row hidden">
          <img id="ytThumb" alt="Video thumbnail" />
          <div>
            <div style="font-size:12px;color:var(--muted);">Detected YouTube ID</div>
            <div id="ytIdLabel" class="item-id" style="font-size:16px;margin:2px 0;"></div>
            <div style="font-size:12px;color:var(--muted);">Will save to <code>videos/<span id="ytKeyName"></span>.mp4</code></div>
          </div>
        </div>

        <div id="dropzone" class="dropzone">
          <strong id="fileLabel">Drop MP4 file here, or click to browse</strong>
          <span id="fileMeta">H.264 / AAC MP4 recommended — supports large files via chunked upload</span>
          <input id="fileInput" type="file" accept="video/mp4,.mp4" class="hidden" />
        </div>

        <div class="row" style="margin-top:18px;justify-content:space-between;">
          <div class="sub">Direct CDN: <code>${publicBase}</code></div>
          <button id="uploadBtn" class="btn btn-primary" disabled>Upload to Roku</button>
        </div>

        <div id="progressWrap" class="progress-wrap">
          <div class="bar-bg"><div id="barFill" class="bar-fill"></div></div>
          <div id="uploadStatus" class="status"></div>
        </div>
      </div>

      <div class="card">
        <div class="row" style="justify-content:space-between;">
          <div>
            <h2 style="margin:0;font-size:18px;">2. Videos Live on Roku (<span id="videoCount">0</span>)</h2>
            <div class="sub">Every video below plays natively inside MohabbatTV on Roku</div>
          </div>
          <button id="refreshBtn" class="btn btn-ghost">Refresh List</button>
        </div>
        <div id="videoGrid" class="grid"></div>
      </div>
    </div>
  </div>

  <script>
    const CHUNK_SIZE = 10 * 1024 * 1024; // 10 MB per chunk (Cloudflare R2 minimum part size is 5 MB)
    let selectedFile = null;
    let detectedId = "";

    function extractYouTubeId(raw) {
      const s = (raw || "").trim();
      if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
      const patterns = [
        /[?&]v=([A-Za-z0-9_-]{11})/,
        /youtu\\.be\\/([A-Za-z0-9_-]{11})/,
        /youtube\\.com\\/shorts\\/([A-Za-z0-9_-]{11})/,
        /youtube\\.com\\/live\\/([A-Za-z0-9_-]{11})/,
        /youtube\\.com\\/embed\\/([A-Za-z0-9_-]{11})/,
      ];
      for (const re of patterns) {
        const m = s.match(re);
        if (m) return m[1];
      }
      return "";
    }

    function fmtBytes(n) {
      if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
      if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + " MB";
      return (n / (1024 * 1024 * 1024)).toFixed(2) + " GB";
    }

    function updateReady() {
      document.getElementById("uploadBtn").disabled = !(detectedId && selectedFile);
    }

    document.getElementById("loginForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const status = document.getElementById("loginStatus");
      status.textContent = "Checking...";
      status.className = "status";
      const res = await fetch("/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ passcode: document.getElementById("passcode").value }),
      });
      if (res.ok) {
        location.reload();
      } else {
        const data = await res.json().catch(() => ({}));
        status.textContent = data.error || "Incorrect passcode";
        status.className = "status err";
      }
    });

    document.getElementById("logoutBtn").addEventListener("click", async () => {
      await fetch("/api/logout", { method: "POST" });
      location.reload();
    });

    document.getElementById("syncBtn").addEventListener("click", async () => {
      const btn = document.getElementById("syncBtn");
      btn.disabled = true;
      btn.textContent = "Triggering...";
      const res = await fetch("/api/sync", { method: "POST" });
      const data = await res.json().catch(() => ({}));
      btn.textContent = data.ok ? "Sync Triggered!" : "Sync Unavailable";
      setTimeout(() => { btn.textContent = "Sync Roku Feed Now"; btn.disabled = false; }, 2500);
    });

    const ytInput = document.getElementById("ytInput");
    ytInput.addEventListener("input", () => {
      detectedId = extractYouTubeId(ytInput.value);
      const preview = document.getElementById("ytPreview");
      if (detectedId) {
        document.getElementById("ytThumb").src = "https://i.ytimg.com/vi/" + detectedId + "/mqdefault.jpg";
        document.getElementById("ytIdLabel").textContent = detectedId;
        document.getElementById("ytKeyName").textContent = detectedId;
        preview.classList.remove("hidden");
      } else {
        preview.classList.add("hidden");
      }
      updateReady();
    });

    const dropzone = document.getElementById("dropzone");
    const fileInput = document.getElementById("fileInput");
    dropzone.addEventListener("click", () => fileInput.click());
    dropzone.addEventListener("dragover", (e) => { e.preventDefault(); dropzone.classList.add("drag"); });
    dropzone.addEventListener("dragleave", () => dropzone.classList.remove("drag"));
    dropzone.addEventListener("drop", (e) => {
      e.preventDefault();
      dropzone.classList.remove("drag");
      if (e.dataTransfer.files[0]) pickFile(e.dataTransfer.files[0]);
    });
    fileInput.addEventListener("change", () => { if (fileInput.files[0]) pickFile(fileInput.files[0]); });

    function pickFile(file) {
      selectedFile = file;
      document.getElementById("fileLabel").textContent = file.name;
      document.getElementById("fileMeta").textContent = fmtBytes(file.size) + " — ready to upload";
      updateReady();
    }

    document.getElementById("uploadBtn").addEventListener("click", async () => {
      if (!detectedId || !selectedFile) return;
      const btn = document.getElementById("uploadBtn");
      const wrap = document.getElementById("progressWrap");
      const bar = document.getElementById("barFill");
      const status = document.getElementById("uploadStatus");

      btn.disabled = true;
      wrap.style.display = "block";
      bar.style.width = "2%";
      status.className = "status";
      status.textContent = "Starting upload...";

      let uploadId = "";
      try {
        const startRes = await fetch("/api/upload/start", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ videoId: detectedId }),
        });
        const startData = await startRes.json();
        if (!startRes.ok) throw new Error(startData.error || "Could not start upload");
        uploadId = startData.uploadId;

        const totalParts = Math.ceil(selectedFile.size / CHUNK_SIZE);
        const parts = [];
        for (let i = 0; i < totalParts; i++) {
          const chunk = selectedFile.slice(i * CHUNK_SIZE, Math.min(selectedFile.size, (i + 1) * CHUNK_SIZE));
          status.textContent = \`Uploading part \${i + 1} of \${totalParts} (\${fmtBytes(chunk.size)})...\`;
          const partRes = await fetch(
            \`/api/upload/part?videoId=\${encodeURIComponent(detectedId)}&uploadId=\${encodeURIComponent(uploadId)}&partNumber=\${i + 1}\`,
            { method: "PUT", body: chunk }
          );
          const partData = await partRes.json();
          if (!partRes.ok) throw new Error(partData.error || "Chunk upload failed");
          parts.push({ partNumber: partData.partNumber, etag: partData.etag });
          bar.style.width = Math.round(((i + 1) / totalParts) * 95) + "%";
        }

        status.textContent = "Finalizing & triggering Roku feed sync...";
        const doneRes = await fetch("/api/upload/complete", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ videoId: detectedId, uploadId, parts }),
        });
        const doneData = await doneRes.json();
        if (!doneRes.ok) throw new Error(doneData.error || "Could not complete upload");

        bar.style.width = "100%";
        status.className = "status ok";
        status.textContent = doneData.sync?.triggered
          ? "Uploaded to R2 & Roku feed sync triggered! It will appear on Roku within ~1 minute."
          : "Uploaded to R2! Run the GitHub Sync workflow to publish it to the Roku feed.";

        selectedFile = null;
        fileInput.value = "";
        document.getElementById("fileLabel").textContent = "Drop MP4 file here, or click to browse";
        document.getElementById("fileMeta").textContent = "H.264 / AAC MP4 recommended — supports large files via chunked upload";
        await loadVideos();
      } catch (err) {
        if (uploadId) {
          await fetch("/api/upload/abort", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ videoId: detectedId, uploadId }),
          }).catch(() => {});
        }
        status.className = "status err";
        status.textContent = "Upload failed: " + err.message;
      } finally {
        updateReady();
      }
    });

    async function loadVideos() {
      const grid = document.getElementById("videoGrid");
      const res = await fetch("/api/videos");
      if (!res.ok) return;
      const { videos } = await res.json();
      document.getElementById("videoCount").textContent = videos.length;
      if (videos.length === 0) {
        grid.innerHTML = '<div class="sub" style="grid-column:1/-1;padding:12px 0;">No videos uploaded to R2 yet. Upload your first MP4 above!</div>';
        return;
      }
      grid.innerHTML = videos.map((v) => \`
        <div class="item">
          <img src="\${v.thumb}" alt="\${v.id}" loading="lazy" />
          <div class="item-body">
            <div class="item-id">\${v.id}</div>
            <div class="item-meta">\${fmtBytes(v.size)} · \${new Date(v.uploaded).toLocaleDateString()}</div>
            <div class="item-actions">
              <a href="\${v.url}" target="_blank" rel="noopener">Preview MP4</a>
              <button class="btn btn-danger" onclick="deleteVideo('\${v.id}')">Delete</button>
            </div>
          </div>
        </div>
      \`).join("");
    }

    window.deleteVideo = async function(id) {
      if (!confirm("Remove " + id + " from Roku?")) return;
      await fetch("/api/videos/" + encodeURIComponent(id), { method: "DELETE" });
      await loadVideos();
    };

    document.getElementById("refreshBtn").addEventListener("click", loadVideos);
    if (!document.getElementById("appArea").classList.contains("hidden")) {
      loadVideos();
    }
  </script>
</body>
</html>`;
}
