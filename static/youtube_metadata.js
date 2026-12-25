(function () {
  "use strict";
  const SCOPE = "https://www.googleapis.com/auth/youtube.readonly";
  const CLIENT_RE = /^[0-9]+-[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/;
  const VIDEO_RE = /^[A-Za-z0-9_-]{11}$/;
  function videoId(value) {
    const text = String(value).trim();
    if (VIDEO_RE.test(text)) return text;
    let u;
    try { u = new URL(text); } catch { return null; }
    if (u.protocol !== "https:" || u.username || u.password || u.port) return null;
    let id = "";
    if (["youtu.be", "www.youtu.be"].includes(u.hostname)) {
      id = u.pathname.split("/").filter(Boolean).length === 1 ? u.pathname.slice(1) : "";
    } else if (["youtube.com", "www.youtube.com", "m.youtube.com"].includes(u.hostname)) {
      if (u.pathname === "/watch") id = u.searchParams.get("v");
      else {
        const parts = u.pathname.split("/").filter(Boolean);
        if (parts.length === 2 && ["shorts", "live", "embed"].includes(parts[0])) id = parts[1];
      }
    }
    return VIDEO_RE.test(id || "") ? id : null;
  }
  function videoDetailsRequest(id, token) {
    if (!VIDEO_RE.test(id) || !token) throw new Error("Invalid request");
    const url = new URL("https://youtube.googleapis.com/youtube/v3/videos");
    url.search = new URLSearchParams({part:"snippet,contentDetails",id,fields:"items(id,snippet(title,channelTitle),contentDetails(duration))"}).toString();
    return {url:url.toString(),options:{method:"GET",headers:{Authorization:"Bearer " + token},credentials:"omit",cache:"no-store",redirect:"error",referrerPolicy:"no-referrer"}};
  }
  function init(doc, getOAuth, fetcher) {
    const el = id => doc.getElementById(id);
    let accessToken = "", expiresAt = 0, generation = 0, pending = false, timer = null;
    const message = value => { el("status").textContent = value; };
    const clearDetails = () => {
      el("details").hidden = true;
      for (const id of ["title","channel","duration"]) el(id).textContent = "";
      el("original").removeAttribute("href");
    };
    function controls() {
      const connected = !!accessToken && Date.now() < expiresAt;
      el("connect").disabled = pending || connected;
      el("client-id").disabled = pending || connected;
      el("fetch").disabled = pending || !connected;
      el("disconnect").disabled = !pending && !connected;
    }
    function reset(status) {
      generation++; accessToken = ""; expiresAt = 0; pending = false;
      clearTimeout(timer); clearDetails(); controls(); message(status);
    }
    el("connect").addEventListener("click", () => {
      const clientId = el("client-id").value.trim();
      if (!CLIENT_RE.test(clientId)) { message("Enter a valid Google OAuth web client ID, not a secret."); return; }
      const oauth = getOAuth();
      if (!oauth) { message("Google Identity Services is unavailable. Reload and try again."); return; }
      const current = ++generation;
      pending = true; controls(); message("Waiting for Google consent...");
      try {
        const client = oauth.initTokenClient({
          client_id: clientId, scope: SCOPE, include_granted_scopes:false,
          callback: response => {
            if (generation !== current) return;
            const lifetime = Number(response.expires_in);
            if (response.error || !response.access_token || !oauth.hasGrantedAllScopes(response,SCOPE) ||
                !Number.isFinite(lifetime) || lifetime <= 0) { reset("Read-only authorization was not granted."); return; }
            accessToken = response.access_token;
            expiresAt = Date.now() + lifetime * 1000;
            pending = false; controls(); message("Connected. Fetch video details.");
            timer = setTimeout(() => reset("Authorization expired. Connect again."), Math.min(lifetime * 1000, 2147483647));
          },
          error_callback: () => { if (generation === current) reset("Google consent did not complete."); }
        });
        client.requestAccessToken({prompt:"consent"});
      } catch { reset("Could not start Google authorization."); }
    });
    el("disconnect").addEventListener("click", () => reset("Disconnected from this page."));
    el("details-form").addEventListener("submit", async event => {
      event.preventDefault(); clearDetails();
      if (!accessToken || Date.now() >= expiresAt) { reset("Connect Google first."); return; }
      const id = videoId(el("video-url").value);
      if (!id) { message("Enter a valid single YouTube video URL or ID."); return; }
      const current = ++generation;
      pending = true; controls(); message("Fetching video details...");
      try {
        const request = videoDetailsRequest(id, accessToken);
        const response = await fetcher(request.url,request.options);
        if (current !== generation) return;
        if (response.status === 401) { reset("Authorization expired or was revoked. Connect again."); return; }
        if (!response.ok) { message("YouTube API refused this request. Check project/API access."); return; }
        const data = await response.json();
        if (current !== generation) return;
        const item = data.items && data.items[0];
        if (!item || item.id !== id) { message("Video details are unavailable to this account."); return; }
        el("title").textContent = item.snippet?.title || "Video";
        el("channel").textContent = item.snippet?.channelTitle || "";
        el("duration").textContent = item.contentDetails?.duration || "";
        el("original").href = "https://www.youtube.com/watch?v=" + id;
        el("details").hidden = false;
        message("Details loaded. YouTube Data API does not offer a download URL.");
      } catch { if (current === generation) message("YouTube API request failed."); }
      finally { if (current === generation) { pending = false; controls(); } }
    });
    controls();
    return {reset};
  }
  if (typeof module !== "undefined" && module.exports) module.exports = {videoId,videoDetailsRequest,init,SCOPE};
  if (typeof document !== "undefined") {
    const session = init(document, () => window.google?.accounts?.oauth2, window.fetch.bind(window));
    window.addEventListener("pagehide", () => session.reset("Disconnected from this page."));
  }
})();