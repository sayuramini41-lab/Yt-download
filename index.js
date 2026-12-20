const axios = require("axios");
const fs = require("fs/promises");
const fsc = require("fs");
const path = require("path");
const { createHash } = require("crypto");

/* ================= helpers ================= */
function get_id(url) {
	const s = String(url || "").trim();
	if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
	const m = s.match(/(?:youtu\.be\/|youtube\.com\/(?:shorts\/|watch\?v=|embed\/|v\/)|youtube\.com\/.*[?&]v=)([a-zA-Z0-9_-]{11})/);
	return m ? m[1] : null;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const UA = "Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36";
const isHttp = (u) => typeof u === "string" && /^https?:\/\//i.test(u);
const withTimeout = (p, ms, name) =>
	Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(name + " timeout")), ms))]);
const cleanTitle = (t) => String(t || "").replace(/[\\/:*?\"<>|\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 150);
const safeName = (s) => String(s).replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 100);

const audio = ["mp3", "m4a", "aac", "opus", "ogg", "wav", "flac"];
const video = [144, 240, 360, 480, 720, 1080, 1440];

/* ================= ENGINE 1: SaveNow (y2down.cc) ================= */
const SN = "https://p.savenow.to";
const SN_KEY = "dfcb6d76f2f6a9894gjkege8a4ab232222";
const SN_H = { "User-Agent": UA, Accept: "application/json", Referer: "https://y2down.cc/", Origin: "https://y2down.cc" };
let snToken = null;

function solvePow(salt, difficulty) {
	const prefix = "0".repeat(Number(difficulty));
	for (let n = 0; ; n++) if (createHash("sha256").update(`${salt}:${n}`).digest("hex").startsWith(prefix)) return n;
}
async function snGetToken() {
	if (snToken && snToken.exp - 30000 > Date.now()) return snToken.token;
	const ch = (await axios.get(SN + "/api/pow/challenge", { headers: SN_H, timeout: 15000 })).data;
	if (!ch?.salt) throw new Error("PoW challenge failed");
	const nonce = solvePow(ch.salt, ch.difficulty);
	const v = (await axios.post(SN + "/api/pow/verify",
		{ salt: ch.salt, difficulty: ch.difficulty, expires_at: ch.expires_at, signature: ch.signature, nonce },
		{ headers: { ...SN_H, "Content-Type": "application/json" }, timeout: 15000 })).data;
	if (!v?.success || !v.token) throw new Error("PoW verify failed");
	let exp = Number(v.expires_at) || 0;
	if (exp && exp < 1e12) exp *= 1000;
	snToken = { token: v.token, exp: exp || Date.now() + 300000 };
	return v.token;
}
async function engineSaveNow(id, fmt) {
	try {
		const headers = { ...SN_H, Authorization: "Bearer " + (await snGetToken()) };
		const s = (await axios.get(SN + "/api/v2/download", {
			params: { format: String(fmt), url: "https://www.youtube.com/watch?v=" + id, apikey: SN_KEY },
			headers, timeout: 30000
		})).data;
		if (!s?.success || !s.progress_url) throw new Error(s?.message || "start refused");
		for (let i = 0; i < 120; i++) {
			const p = (await axios.get(s.progress_url, { headers, timeout: 15000 })).data || {};
			const url = p.download_url || p.url || p.downloadUrl || p.file_url || p.file || p.link;
			if (url) return { url, title: s.title || p.title };
			const t = String(p.text || "").toLowerCase();
			if (t === "error" || p.success === 1) throw new Error(p.message || p.text || "convert failed");
			await sleep(700);
		}
		throw new Error("timeout");
	} catch (e) {
		if (e.response && [401, 403].includes(e.response.status)) snToken = null;
		throw e;
	}
}

/* ================= ENGINE 2: ytmp3.mobi (ymcdn) ================= */
async function engineYtmp3Mobi(id, fmt, isVideo) {
	const headers = { "User-Agent": UA, Origin: "https://id.ytmp3.mobi", Referer: "https://id.ytmp3.mobi/" };
	const init = (await axios.get(`https://a.ymcdn.org/api/v1/init?p=y&23=1llum1n471&_=${Math.random()}`, { headers, timeout: 12000 })).data;
	if (Number(init?.error) > 0 || !init?.convertURL) throw new Error("init error " + (init?.error ?? ""));
	const f = isVideo ? "mp4" : "mp3";
	let url = `${init.convertURL}&v=${id}&f=${f}&_=${Math.random()}`, cj, hops = 0;
	for (;;) {
		cj = (await axios.get(url, { headers, timeout: 15000 })).data;
		if (Number(cj?.redirect) > 0 && cj?.redirectURL) {
			if (++hops > 5) throw new Error("too many redirects");
			url = `${cj.redirectURL}&v=${id}&f=${f}&_=${Math.random()}`;
			continue;
		}
		break;
	}
	if (Number(cj?.error) > 0) throw new Error("convert error " + cj.error);
	if (!cj?.downloadURL) throw new Error("empty link");
	if (cj.progressURL) {
		let progress = 0, n = 0;
		while (progress < 3 && n < 60) {
			await sleep(1000); n++;
			const pj = (await axios.get(cj.progressURL, { headers, timeout: 10000 })).data;
			progress = Number(pj?.progress) || 0;
			if (Number(pj?.error) > 0) throw new Error("progress error " + pj.error);
		}
		if (progress < 3) throw new Error("convert too slow");
	}
	return { url: cj.downloadURL, title: cj.title };
}

/* ================= ENGINE 3: api-cloud.my.id ================= */
async function engineApiCloud(id, fmt, isVideo) {
	const BASE = "https://api-cloud.my.id";
	const yt = "https://www.youtube.com/watch?v=" + id;
	for (let i = 0; i < 5; i++) {
		const params = isVideo ? { url: yt, quality: String(fmt) } : { url: yt };
		const r = (await axios.get(`${BASE}/downloader/${isVideo ? "ytmp4" : "ytmp3"}`, { params, timeout: 40000, headers: { "User-Agent": UA } })).data;
		if (!r?.status) throw new Error(r?.error || r?.message || "API refused");
		const res = r.result || {};
		if (res.pending) { await sleep(3000); continue; }
		const p = res.proxyUrl || res.mp3Url || res.mp4Url || res.download_url || res.url;
		if (!p) throw new Error("empty link");
		return { url: isHttp(p) ? p : BASE + p, title: res.title };
	}
	throw new Error("still pending");
}

/* ================= ENGINE 4: Azbry / Nexray / Cobalt ================= */
function findLink(d, depth = 0) {
	if (!d || depth > 6) return null;
	if (typeof d === "string") return isHttp(d) && /\.(mp3|m4a|aac|ogg|opus|wav|mp4|webm)(\?|#|$)/i.test(d) ? d : null;
	if (Array.isArray(d)) { for (const x of d) { const f = findLink(x, depth + 1); if (f) return f; } return null; }
	if (typeof d !== "object") return null;
	for (const k of ["download", "download_url", "downloadUrl", "audioUrl", "videoUrl", "url", "link", "mp3", "mp4"]) {
		const v = d[k];
		if (isHttp(v)) return v;
		if (v) { const f = findLink(v, depth + 1); if (f) return f; }
	}
	for (const v of Object.values(d)) { const f = findLink(v, depth + 1); if (f) return f; }
	return null;
}
async function engineAzbry(id, fmt, isVideo) {
	if (isVideo) throw new Error("audio only");
	const r = (await axios.get("https://api.azbry.com/api/download/ytplay2",
		{ params: { q: "https://www.youtube.com/watch?v=" + id }, timeout: 60000, headers: { "User-Agent": UA } })).data;
	if (r?.status === false) throw new Error(r.message || "API failed");
	const link = findLink(r);
	if (!link) throw new Error("no link");
	return { url: link, title: r?.result?.title || r?.title };
}
async function engineNexray(id, fmt, isVideo) {
	const yt = "https://www.youtube.com/watch?v=" + id;
	const path_ = isVideo ? "ytmp4" : "ytplay";
	const params = isVideo ? { url: yt, resolution: String(fmt) } : { q: yt };
	const r = (await axios.get("https://api.nexray.eu.cc/downloader/" + path_,
		{ params, timeout: 35000, headers: { Accept: "application/json", "User-Agent": UA } })).data;
	const link = r?.result?.download_url || r?.result?.url || findLink(r?.result);
	if (!r?.status || !link) throw new Error("not available");
	return { url: link, title: r?.result?.title };
}
async function engineCobalt(id, fmt, isVideo) {
	const yt = "https://www.youtube.com/watch?v=" + id;
	const body = isVideo
		? { url: yt, downloadMode: "auto", videoQuality: String(fmt), youtubeVideoCodec: "h264" }
		: { url: yt, downloadMode: "audio", audioFormat: "mp3" };
	for (const api of ["https://api.cobalt.tools/", "https://co.wuk.sh/api/json"]) {
		try {
			const res = await axios.post(api, body, {
				headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": UA }, timeout: 15000
			});
			if (res.data?.url) return { url: res.data.url, title: res.data.filename && res.data.filename.replace(/\.[^.]+$/, "") };
		} catch (_) {}
	}
	throw new Error("all cobalt instances down");
}

/* ================= ENGINE: yttowav.net (audio only) ================= */
async function engineYttowav(id, fmt, isVideo) {
	if (isVideo) throw new Error("audio only");
	const target = "https://www.youtube.com/watch?v=" + id;
	const ext = ["wav", "mp3", "flac", "m4a", "ogg"].includes(fmt) ? fmt : "mp3";
	let data = null, lastErr = null;
	for (let a = 0; a < 2; a++) {
		try {
			data = (await axios.get("https://yttowav.net/convert.php", {
				params: { url: target, format: ext },
				headers: { referer: "https://yttowav.net/id/", "user-agent": UA },
				timeout: a === 0 ? 8000 : 20000
			})).data;
			lastErr = null; break;
		} catch (e) { lastErr = e; }
	}
	if (lastErr) throw lastErr;
	if (!data?.success || !data?.job_id) throw new Error(data?.message || data?.error || "convert start failed");
	const title = data.video_info?.title || id;
	let statusUrl = `https://api.yttowav.net/api/wait/${encodeURIComponent(data.job_id)}`, switched = false;
	const h = { origin: "https://yttowav.net", referer: "https://yttowav.net/", "user-agent": UA };
	for (let i = 0; i < 40; i++) {
		const r = await axios.get(statusUrl, { headers: h, timeout: 20000, validateStatus: () => true });
		if (r.status === 404 && !switched) { statusUrl = statusUrl.replace("/api/wait/", "/api/status/"); switched = true; continue; }
		if (r.status >= 400) throw new Error("status HTTP " + r.status);
		const p = r.data || {};
		if (p.error || p.status === "error" || p.status === "failed") throw new Error(p.message || p.error || "convert failed");
		const dl = p.download_url || p.url;
		if (dl && (p.status === "done" || p.status === "completed" || p.success === true)) {
			let u = dl.startsWith("http") ? dl : "https://api.yttowav.net" + dl;
			// ASCII-safe title only (emoji, "/" and Sinhala letters triggered the site's firewall)
			const asciiTitle = String(title).replace(/[^A-Za-z0-9 ._-]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
			if (asciiTitle && !u.includes("title=")) u += (u.includes("?") ? "&" : "?") + "title=" + encodeURIComponent(asciiTitle);
			return { url: u, title };
		}
		await sleep(800);
	}
	throw new Error("timeout");
}

/* ================= ENGINE: snapyt.app (mp3 + mp4) ================= */
const SY_AJAX = "https://www.snapyt.app/wp-admin/admin-ajax.php";
const SY_H = {
	"content-type": "application/x-www-form-urlencoded; charset=UTF-8",
	origin: "https://www.snapyt.app", referer: "https://www.snapyt.app/", "user-agent": UA
};
let syNonce = { v: null, t: 0 };
async function syGetNonce(force) {
	if (!force && syNonce.v && Date.now() - syNonce.t < 240000) return syNonce.v;
	const j = (await axios.post(SY_AJAX, "action=vd_fresh_nonce", { headers: SY_H, timeout: 10000 })).data;
	if (!j?.success || !j?.data?.nonce) throw new Error("nonce failed");
	syNonce = { v: j.data.nonce, t: Date.now() };
	return syNonce.v;
}
async function syProcess(url, force) {
	const nonce = await syGetNonce(force);
	return (await axios.post(SY_AJAX,
		new URLSearchParams({ action: "process_video_url", video_url: url, security: nonce }).toString(),
		{ headers: SY_H, timeout: 15000 })).data;
}
const htmlAttr = (tag, name) => { const m = tag.match(new RegExp(`${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, "i")); return m ? (m[2] ?? m[3] ?? "").replace(/&amp;/g, "&") : ""; };
async function engineSnapyt(id, fmt, isVideo) {
	const target = "https://www.youtube.com/watch?v=" + id;
	let pj = await syProcess(target, false);
	if (!pj?.success || !pj?.data?.redirect) pj = await syProcess(target, true);
	if (!pj?.success || !pj?.data?.redirect) throw new Error(typeof pj?.data === "string" ? pj.data : "process failed");
	const html = (await axios.get(pj.data.redirect, { headers: { referer: "https://www.snapyt.app/", "user-agent": UA }, timeout: 15000 })).data;
	const title = (String(html).match(/property=["']og:title["'][^>]*content=["']([^"']*)/i) || [])[1] || id;
	const formats = [];
	for (const m of String(html).matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/gi)) {
		const url = htmlAttr(m[1], "data-url"), force = htmlAttr(m[1], "data-force");
		if (!url && !force) continue;
		formats.push({ label: m[2].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim(), kind: htmlAttr(m[1], "data-kind"), url: url || force });
	}
	if (!formats.length) throw new Error("no formats");
	let pick;
	if (isVideo) {
		const withAudio = formats.filter((f) => f.kind === "video+audio");
		pick = withAudio.find((f) => f.label.includes(`${fmt}p`)) || withAudio[0] || formats[0];
	} else {
		pick = formats.find((f) => /audio/i.test(f.kind) && /m4a|mp3/i.test(f.label)) || formats.find((f) => /audio/i.test(f.kind) && f.kind !== "video+audio");
		if (!pick) throw new Error("no audio format");
	}
	return { url: pick.url, title };
}

/* ================= ENGINE: SaveNow (loader.to ක්‍රමය, token නැතිව) ================= */
async function engineSaveNowLoader(id, fmt) {
	const h = { accept: "*/*", "cache-control": "no-cache", referer: "https://en.loader.to/", "user-agent": UA };
	try { h.Authorization = "Bearer " + (await snGetToken()); } catch (_) {}
	const get = async (url, params) => {
		const r = await axios.get(url, { params, headers: h, timeout: 30000, validateStatus: () => true });
		if (typeof r.data !== "object") throw new Error("bad response HTTP " + r.status);
		if (r.status >= 400) throw new Error(r.data.error || "HTTP " + r.status);
		return r.data;
	};
	const init = await get(SN + "/api/v2/download", { format: String(fmt), url: "https://www.youtube.com/watch?v=" + id, apikey: SN_KEY, add_info: "1" });
	if (!init.success) throw new Error(init.error || "start failed");
	const title = init.info?.title || id;
	if (init.download_url || init.url) return { url: init.download_url || init.url, title };
	if (!init.id) throw new Error("no id");
	for (let i = 0; i < 60; i++) {
		const p = await get(SN + "/api/progress", { id: init.id, _: Date.now() });
		if (p.download_url || p.url) return { url: p.download_url || p.url, title };
		if (p.error || /fail|error|gagal/i.test(p.text || "")) throw new Error(p.text || p.error || "failed");
		await sleep(800);
	}
	throw new Error("timeout");
}

/* ================= ENGINE: ytultra (දෙවෙනි කෝඩ් එකෙන් එකතු කළා) ================= */
const YU_API = "https://api.ytultra.com/ikool/youtube/download";
const YU_UA = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Mobile Safari/537.36";
const YU_H = {
	"User-Agent": YU_UA,
	"sec-ch-ua-platform": '"Android"',
	"sec-ch-ua": '"Google Chrome";v="155", "Chromium";v="155", "Not(A:Brand";v="24"',
	"sec-ch-ua-mobile": "?1",
	"Content-Type": "application/json",
	Accept: "*/*",
	Origin: "https://www.ytultra.com",
	"Sec-Fetch-Site": "same-site",
	"Sec-Fetch-Mode": "cors",
	"Sec-Fetch-Dest": "empty",
	Referer: "https://www.ytultra.com/",
	"Accept-Encoding": "gzip, deflate",
	"Accept-Language": "id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7"
};

async function ytultraResolve(videoUrl, deadline) {
	// "Additional video processing is required. Please wait" => server still preparing; retry until ready
	const end = deadline || Date.now() + 40000;
	let lastMsg = "unknown";
	for (let i = 0; i < 12; i++) {
		const { data, status } = await axios.post(YU_API, { url: videoUrl }, {
			headers: YU_H, timeout: 20000, validateStatus: (s) => s < 500
		});
		if (status === 200 && data && data.code === "0000" && data.data?.medias?.length) return data.data;
		lastMsg = data?.msg || (status !== 200 ? "status " + status : "no medias in response");
		const waiting = /process|wait|later|try again|busy/i.test(lastMsg);
		if (!waiting || Date.now() + 3500 > end) break;
		await sleep(3000);
	}
	throw new Error("api fail: " + lastMsg);
}
function ytultraParse(m) {
	const f = m.format || "";
	const resMatch = f.match(/(\d{3,4})p/);
	const extMatch = f.match(/\.(mp4|webm|m4a|weba|mp3)/);
	const isAudio = /\.(m4a|weba|mp3)/.test(extMatch?.[0] || "");
	const itag = Number((String(m.url || "").match(/[?&]itag=(\d+)/) || [])[1]) || null;
	const MUXED_ITAGS = [18, 22, 37, 59, 78, 43, 44, 45, 46]; // video + audio in one file
	const videoOnlyLabel = /video\s*only|no\s*audio|without\s*audio|mute/i.test(f);
	const muxedLabel = /with\s*audio|\+\s*audio|video\s*\+\s*audio/i.test(f);
	return {
		muxed: !isAudio && !videoOnlyLabel && (muxedLabel || MUXED_ITAGS.includes(itag) || m.audioQuality != null || m.hasAudio === true),
		itag,
		resolution: resMatch ? parseInt(resMatch[1], 10) : null,
		ext: extMatch ? extMatch[1] : null,
		audio: isAudio,
		size: m.fileSize || null,
		label: f,
		url: m.url
	};
}
function ytultraPick(medias, isVideo, quality) {
	const parsed = medias.map(ytultraParse).filter((p) => isHttp(p.url));
	if (!isVideo) {
		const a = parsed.filter((p) => p.audio);
		if (!a.length) throw new Error("no audio format");
		// mp3/m4a වලට මුල් තැන, ඊට පස්සේ ලොකුම size එක
		a.sort((x, y) => (/mp3|m4a/.test(y.ext) - /mp3|m4a/.test(x.ext)) || ((y.size || 0) - (x.size || 0)));
		return a[0];
	}
	let v = parsed.filter((p) => !p.audio && p.resolution);
	if (!v.length) throw new Error("no video format");
	// සද්දය තියෙන (muxed) ඒවා විතරක් තෝරන්න; නැත්නම් විතරයි video-only වලට වැටෙන්නේ
	const muxed = v.filter((p) => p.muxed);
	if (muxed.length) v = muxed;
	else { const mp4 = v.filter((p) => p.ext === "mp4"); if (mp4.length) v = mp4; }
	const target = quality ? parseInt(quality, 10) : 360;
	let best = v[0], bestD = Infinity;
	for (const c of v) {
		const d = Math.abs(c.resolution - target) + (c.ext === "mp4" ? 0 : 0.5);
		if (d < bestD) { best = c; bestD = d; }
	}
	return best;
}
async function engineYtUltra(id, fmt, isVideo, ctx) {
	const data = await ytultraResolve("https://www.youtube.com/watch?v=" + id, ctx?.deadline);
	const t = ytultraPick(data.medias, isVideo, isVideo ? fmt : null);
	let audioUrl;
	if (isVideo && !t.muxed) {
		const a = data.medias.map(ytultraParse).filter((p) => p.audio && isHttp(p.url));
		a.sort((x, y) => (/m4a/.test(y.ext) - /m4a/.test(x.ext)) || ((y.size || 0) - (x.size || 0)));
		audioUrl = a[0]?.url;
	}
	return { url: t.url, title: data.title || data.name || id, ext: t.ext, videoOnly: isVideo && !t.muxed, audioUrl };
}

/* ================= ENGINES: Piped + Invidious (public instances; ported from Sayura-downloader) ================= */
const PIPED_INSTANCES = [
	"https://pipedapi.kavin.rocks", "https://pipedapi.leptons.xyz", "https://piped-api.privacy.com.de",
	"https://pipedapi.adminforge.de", "https://api.piped.yt", "https://pipedapi.drgns.space",
	"https://pipedapi.owo.si", "https://pipedapi.ducks.party", "https://piped-api.codespace.cz",
	"https://pipedapi.reallyaweso.me", "https://api.piped.private.coffee", "https://pipedapi.darkness.services"
];
const INVIDIOUS_INSTANCES = [
	"https://inv.nadeko.net", "https://invidious.nerdvpn.de", "https://yt.chocolatemoo53.com",
	"https://invidious.tiekoetter.com", "https://yewtu.be", "https://invidious.privacydev.net"
];
const YT_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const envList = (name, base) => {
	const custom = String(process.env[name] || "").split(",").map((x) => x.trim().replace(/\/+$/, "")).filter(Boolean);
	return [...custom, ...base.filter((x) => !custom.includes(x))];
};
const isHttps = (u) => typeof u === "string" && u.startsWith("https://");
const heightOf = (label) => { const m = String(label || "").match(/(\d{3,4})p/); return m ? Number(m[1]) : 0; };
const closest = (list, target) => list.slice().sort((a, b) => Math.abs(a.h - target) - Math.abs(b.h - target) || b.h - a.h)[0];

// first instance that succeeds wins (all tried in parallel)
function firstOk(tasks) {
	return new Promise((resolve, reject) => {
		let left = tasks.length, lastErr = new Error("no instances");
		if (!left) return reject(lastErr);
		for (const t of tasks) t().then(resolve, (e) => { lastErr = e; if (--left === 0) reject(lastErr); });
	});
}
async function getJson(url, timeout = 8000) {
	const r = await axios.get(url, { headers: { "User-Agent": YT_UA, Accept: "application/json" }, timeout, maxContentLength: 4 * 1024 * 1024 });
	const d = r.data;
	if (!d || typeof d !== "object" || d.error) throw new Error(d?.error ? String(d.error).slice(0, 60) : "bad json");
	return d;
}

async function enginePiped(id, fmt, isVideo) {
	return firstOk(envList("PIPED_INSTANCES", PIPED_INSTANCES).map((base) => async () => {
		const d = await getJson(`${base}/streams/${id}`);
		if (!isVideo) {
			const a = (d.audioStreams || []).filter((x) => isHttps(x.url))
				.sort((x, y) => (/mp4|m4a/i.test(y.format || y.mimeType || "") - /mp4|m4a/i.test(x.format || x.mimeType || "")) || ((y.bitrate || 0) - (x.bitrate || 0)));
			if (!a.length) throw new Error("no audio");
			const ext = /webm|opus/i.test((a[0].format || "") + (a[0].mimeType || "")) ? "webm" : "m4a";
			return { url: a[0].url, title: d.title, ext };
		}
		// videoOnly === false  => video + audio in one file
		const v = (d.videoStreams || []).filter((x) => isHttps(x.url) && x.videoOnly === false)
			.map((x) => ({ ...x, h: heightOf(x.quality), webm: /webm/i.test(x.format || x.mimeType || "") }));
		if (!v.length) throw new Error("no muxed streams");
		const mp4 = v.filter((x) => !x.webm);
		const best = closest(mp4.length ? mp4 : v, Number(fmt) || 360);
		return { url: best.url, title: d.title, ext: best.webm ? "webm" : "mp4" };
	}));
}

async function engineInvidious(id, fmt, isVideo) {
	return firstOk(envList("INVIDIOUS_INSTANCES", INVIDIOUS_INSTANCES).map((base) => async () => {
		const d = await getJson(`${base}/api/v1/videos/${id}?local=true`);
		if (!isVideo) {
			const a = (d.adaptiveFormats || []).filter((x) => isHttps(x.url) && String(x.type || "").startsWith("audio/"))
				.sort((x, y) => (/mp4/i.test(y.type) - /mp4/i.test(x.type)) || (Number(y.bitrate || 0) - Number(x.bitrate || 0)));
			if (!a.length) throw new Error("no audio");
			return { url: a[0].url, title: d.title, ext: /webm|opus/i.test(a[0].type) ? "webm" : "m4a" };
		}
		// formatStreams are progressive (audio + video together)
		const v = (d.formatStreams || []).filter((x) => isHttps(x.url))
			.map((x) => ({ ...x, h: heightOf(x.qualityLabel || x.resolution), webm: /webm/i.test(x.container || x.type || "") }));
		if (!v.length) throw new Error("no progressive streams");
		const mp4 = v.filter((x) => !x.webm);
		const best = closest(mp4.length ? mp4 : v, Number(fmt) || 360);
		return { url: best.url, title: d.title, ext: best.webm ? "webm" : "mp4" };
	}));
}

/* ================= fallback chain ================= */
// 1 මැරුනොත් 2, 2 මැරුනොත් 3 ... එහෙමම ඉස්සරහට
// ytultra වේගවත් නිසා ඉස්සරහට ගේන්න ඕන නම් මේ ලිස්ට් එකේ තැන මාරු කරන්න
// Audio: පරණ පිළිවෙලමයි (mp3 දැනටමත් වැඩ)
const ENGINES_AUDIO = [
	["ytultra",         engineYtUltra,       35000],
	["SaveNow",         engineSaveNow,       40000],
	["yttowav",         engineYttowav,       45000],
	["snapyt",          engineSnapyt,        40000],
	["SaveNow-loader",  engineSaveNowLoader, 45000],
	["ytmp3.mobi",      engineYtmp3Mobi,     60000],
	["API Cloud",       engineApiCloud,      60000],
	["Azbry",           engineAzbry,         60000],
	["Nexray",          engineNexray,        40000],
	["Cobalt",          engineCobalt,        30000],
	["Piped",           enginePiped,         20000],
	["Invidious",       engineInvidious,     20000],
];
// Video: සද්දය (audio) සහිත mp4 දෙන සයිට් විතරයි. ytultra (video-only) අයින් කළා.
const ENGINES_VIDEO = [
	["Piped",           enginePiped,         20000],
	["Invidious",       engineInvidious,     20000],
	["SaveNow",         engineSaveNow,       40000],
	["snapyt",          engineSnapyt,        30000],
	["SaveNow-loader",  engineSaveNowLoader, 40000],
	["ytmp3.mobi",      engineYtmp3Mobi,     40000],
	["API Cloud",       engineApiCloud,      40000],
	["Nexray",          engineNexray,        30000],
	["Cobalt",          engineCobalt,        20000],
];
// Vercel function timeout එකට කලින් නවතින්න (vercel.json maxDuration 60 ට වඩා අඩු)
const BUDGET_MS = Number(process.env.YT_BUDGET_MS) || 52000;

const CACHE = new Map();
async function run(id, fmt, isVideo, skip = []) {
	const key = `${id}|${fmt}|${isVideo}|${skip.join(",")}`;
	const hit = CACHE.get(key);
	if (hit && Date.now() - hit.t < 300000) return hit.v;
	const out = isVideo ? await runVideo(id, fmt) : await run0(id, fmt, isVideo, skip);
	if (out.ok) { if (CACHE.size > 200) CACHE.delete(CACHE.keys().next().value); CACHE.set(key, { t: Date.now(), v: out }); }
	return out;
}
// Video: සද්දය (audio) සහිත mp4 දෙන සයිට් ඔක්කොම එකවර check කරනවා.
// ඒවායින් එකක් හරි ආවොත් ඒක ගන්නවා. ඔක්කොම fail නම් විතරයි ytultra (video-only) එක දෙන්නේ.
const FALLBACK_GRACE_MS = 12000; // video-only එකක් ලැබුණාට පස්සේ අනිත් ඒවාට දෙන අමතර කාලය
function runVideo(id, fmt) {
	const deadline = Date.now() + BUDGET_MS;
	const reasons = [];
	return new Promise((resolve) => {
		let pending = ENGINES_VIDEO.length, done = false, fallback = null, graceTimer = null;
		const finish = (out) => { if (done) return; done = true; clearTimeout(graceTimer); resolve(out); };
		const settle = () => { if (--pending === 0) finish(fallback ? { ...fallback, reasons } : { ok: false, reasons }); };
		for (const [name, fn, ms] of ENGINES_VIDEO) {
			withTimeout(fn(id, fmt, true, { deadline }), Math.min(ms, BUDGET_MS), name).then((r) => {
				if (!isHttp(r?.url)) throw new Error("empty url");
				const out = { ok: true, engine: name, url: r.url, title: r.title || id, ext: r.ext, videoOnly: !!r.videoOnly, audioUrl: r.audioUrl };
				if (!out.videoOnly) return finish(out); // සද්දය තියෙන එක - හොඳම
				reasons.push(`${name}: video-only (waiting for a version with sound)`);
				if (!fallback) { fallback = out; graceTimer = setTimeout(() => finish({ ...fallback, reasons }), FALLBACK_GRACE_MS); }
			}).catch((e) => {
				const why = e?.response?.status ? "HTTP " + e.response.status : e?.message || String(e);
				console.log(`[yt] ${name} failed: ${why}`);
				reasons.push(`${name}: ${String(why).slice(0, 80)}`);
			}).finally(settle);
		}
	});
}
async function run0(id, fmt, isVideo, skip = []) {
	const reasons = [];
	const deadline = Date.now() + BUDGET_MS;
	let fallback = null; // video-only (no sound) result, used only if nothing better is found
	for (const [name, fn, ms] of (isVideo ? ENGINES_VIDEO : ENGINES_AUDIO)) {
		if (skip.includes(name)) continue;
		const left = deadline - Date.now();
		if (left < 2500) { reasons.push(`${name}: skipped (time budget)`); continue; }
		try {
			const r = await withTimeout(fn(id, fmt, isVideo, { deadline }), Math.min(ms, left), name);
			if (!isHttp(r?.url)) throw new Error("empty url");
			const out = { ok: true, engine: name, url: r.url, title: r.title || id, ext: r.ext, videoOnly: !!r.videoOnly, audioUrl: r.audioUrl };
			if (out.videoOnly) { fallback = fallback || out; reasons.push(`${name}: video-only, trying others for a version with sound`); continue; }
			return out;
		} catch (e) {
			const why = e?.response?.status ? "HTTP " + e.response.status : e?.message || String(e);
			console.log(`[yt] ${name} failed: ${why}`);
			reasons.push(`${name}: ${String(why).slice(0, 80)}`);
		}
	}
	return fallback ? { ...fallback, reasons } : { ok: false, reasons };
}

/* ================= public ================= */
async function ytmp3(link, format = "mp3", skip = []) {
	const id = get_id(link);
	if (!id) return { status: false, message: "Link එක වැරදියි!" };
	const f = audio.includes(String(format).toLowerCase()) ? String(format).toLowerCase() : "mp3";
	const r = await run(id, f, false, skip);
	if (!r.ok) return { status: false, message: "සේරම server fail වුණා", reasons: r.reasons };
	const ext = r.ext || f;
	return { status: true, engine: r.engine, id, title: r.title, quality: f, availableQuality: audio, url: r.url, filename: `${cleanTitle(r.title) || id}.${ext}` };
}

async function ytmp4(link, quality = 360) {
	const id = get_id(link);
	if (!id) return { status: false, message: "Link එක වැරදියි!" };
	const q = video.includes(Number(quality)) ? Number(quality) : 360;
	const r = await run(id, q, true);
	if (!r.ok) return { status: false, message: "සේරම server fail වුණා", reasons: r.reasons };
	return { status: true, engine: r.engine, id, title: r.title, quality: `${q}p`, availableQuality: video, url: r.url, filename: `${cleanTitle(r.title) || id} (${q}p).${r.ext || "mp4"}`, ...(r.videoOnly ? { videoOnly: true, audioUrl: r.audioUrl, note: "NO SOUND in url: this is a video-only stream. Merge url + audioUrl (e.g. ffmpeg -i video -i audio -c copy out.mp4)" } : {}) };
}

// ffmpeg merge සඳහා: video (mp4) + audio (m4a) links ytultra එකෙන්
async function ytmuxSources(link, quality = 360) {
	const id = get_id(link);
	if (!id) return { status: false, message: "Link එක වැරදියි!" };
	try {
		const data = await ytultraResolve("https://www.youtube.com/watch?v=" + id, Date.now() + 40000);
		const q = video.includes(Number(quality)) ? Number(quality) : 360;
		const v = ytultraPick(data.medias, true, q);
		const parsed = data.medias.map(ytultraParse).filter((p) => p.audio && isHttp(p.url));
		parsed.sort((x, y) => (/m4a/.test(y.ext) - /m4a/.test(x.ext)) || ((y.size || 0) - (x.size || 0)));
		const a = parsed[0];
		if (!v.muxed && !a) return { status: false, message: "no audio stream" };
		const title = data.title || data.name || id;
		return { status: true, id, title, quality: `${q}p`, muxed: !!v.muxed, videoUrl: v.url, audioUrl: a?.url, audioExt: a?.ext, filename: `${cleanTitle(title) || id} (${v.resolution || q}p).mp4` };
	} catch (e) {
		return { status: false, message: e.message };
	}
}

// ytultra එකේ තියෙන සේරම formats ලිස්ට් එක (දෙවෙනි කෝඩ් එකේ --list)
async function ytlist(link) {
	const id = get_id(link);
	if (!id) return { status: false, message: "Link එක වැරදියි!" };
	try {
		const data = await ytultraResolve("https://www.youtube.com/watch?v=" + id);
		const formats = data.medias.map(ytultraParse).filter((p) => p.url).map((p, i) => ({
			index: i + 1, audio: p.audio, muxed: p.muxed, itag: p.itag, resolution: p.resolution, ext: p.ext, size: p.size, label: p.label, url: p.url
		}));
		return { status: true, id, title: data.title || data.name || id, duration: data.duration ?? data.lengthSeconds ?? null, thumbnail: data.imageUrl, count: formats.length, formats };
	} catch (e) {
		return { status: false, message: e.message };
	}
}

// ලින්ක් එකක් ෆයිල් එකකට ඩවුන්ලෝඩ් කරන්න (දෙවෙනි කෝඩ් එකේ download)
async function saveFile(url, dest) {
	const res = await axios.get(url, {
		headers: { "User-Agent": UA }, responseType: "stream", timeout: 300000, maxRedirects: 10, validateStatus: (s) => s < 500
	});
	if (res.status !== 200) throw new Error(`download status ${res.status}`);
	await fs.mkdir(path.dirname(dest), { recursive: true });
	const writer = fsc.createWriteStream(dest);
	res.data.pipe(writer);
	await new Promise((resolve, reject) => { writer.on("finish", resolve); writer.on("error", reject); res.data.on("error", reject); });
	return dest;
}

// ytmp3/ytmp4 ගන්නත් ෆයිල් එකට සේව් කරන්නත් එකවර
async function ytdownload(link, type = "mp4", quality, outDir = "yt-output") {
	const isMp3 = String(type).toLowerCase() === "mp3";
	const r = isMp3 ? await ytmp3(link) : await ytmp4(link, quality);
	if (!r.status) return r;
	const file = path.join(outDir, safeName(r.filename) || `yt-${Date.now()}`);
	await saveFile(r.url, file);
	return { ...r, file };
}

module.exports = { ytmp3, ytmp4, ytlist, ytdownload, saveFile, ytmuxSources, UA };

/* ================= CLI (node yt.js <url> [mp3|mp4] [quality] | --list) ================= */
if (require.main === module) {
	(async () => {
		const [, , input, typeArg, qualityArg] = process.argv;
		if (!input) {
			console.log([
				"node yt.js <url>            best MP4 (360p)",
				"node yt.js <url> mp3        audio",
				"node yt.js <url> mp4 720    720p MP4",
				"node yt.js <url> --list     list all formats"
			].join("\n"));
			process.exit(1);
		}
		const out = ["--list", "-l", "list"].includes(typeArg)
			? await ytlist(input)
			: await ytdownload(input, typeArg || "mp4", qualityArg);
		console.log(JSON.stringify(out, null, 2));
		process.exit(out.status ? 0 : 1);
	})();
}

