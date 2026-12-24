// Bolt Server's named Worker only proxies the current manual QA session.
function offline() {
    return new Response("Bolt Server is offline. Start a new Bolt Server workflow run.", {
        status: 503, headers: {"Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8"}
    });
}
export default {
    async fetch(request, env) {
        const expires = Number(env.BOLT_EXPIRES_AT_MS);
        if (!Number.isFinite(expires) || Date.now() >= expires ||
            !env.BOLT_ORIGIN_SECRET || !/^[a-z0-9-]+\.trycloudflare\.com$/.test(env.BOLT_ORIGIN_HOST || "")) {
            return offline();
        }
        // Preserve request method, body, query, Range and WebSocket Upgrade.
        // Never follow redirects with the private origin header.
        const target = new URL(request.url);
        target.protocol = "https:";
        target.host = env.BOLT_ORIGIN_HOST;
        target.port = "";
        const headers = new Headers(request.headers);
        headers.set("X-Bolt-Worker-Secret", env.BOLT_ORIGIN_SECRET);
        headers.delete("Host");
        const upstream = new Request(new Request(target.toString(), request), {headers, redirect: "manual"});
        try {
            const response = await fetch(upstream);
            if (response.status === 530) return offline();
            // Do not buffer or reconstruct media or WebSocket responses.
            return response;
        } catch (_) {
            return offline();
        }
    }
};
