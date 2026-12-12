// /api/ytmux?url=<yt link>&quality=720  ->  mp4 WITH sound (video + audio merged by ffmpeg, no re-encode)
// /api/ytmux?...&debug=1                ->  JSON diagnostics (ffmpeg present? are the stream links reachable?)
const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const axios = require("axios");
const ffmpegStatic = require("ffmpeg-static");
const { ytmuxSources, UA } = require("../index");

// Make sure we have an executable ffmpeg (copy to /tmp if the bundled one lost its exec bit)
function getFfmpeg() {
  if (!ffmpegStatic) throw new Error("ffmpeg-static returned no path");
  try { fs.accessSync(ffmpegStatic, fs.constants.X_OK); return ffmpegStatic; } catch (_) {}
  if (!fs.existsSync(ffmpegStatic)) throw new Error("ffmpeg binary missing in bundle: " + ffmpegStatic);
  const tmp = "/tmp/ffmpeg";
  if (!fs.existsSync(tmp)) { fs.copyFileSync(ffmpegStatic, tmp); fs.chmodSync(tmp, 0o755); }
  return tmp;
}

// Can this server actually read the stream? (googlevideo may refuse some IPs)
async function probe(url) {
  try {
    const r = await axios.get(url, { headers: { "User-Agent": UA, Range: "bytes=0-1" }, timeout: 12000, responseType: "stream", validateStatus: () => true });
    r.data.destroy();
    return r.status;
  } catch (e) { return "ERR " + (e.code || e.message); }
}

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (req.method === "OPTIONS") return res.status(200).end();

  const url = req.query?.url || req.body?.url;
  const quality = req.query?.quality || req.body?.quality || 360;
  const debug = !!(req.query?.debug || req.body?.debug);
  if (!url) return res.status(400).json({ status: false, message: "YouTube URL required" });

  let src;
  try { src = await ytmuxSources(url, quality); }
  catch (e) { return res.status(500).json({ status: false, message: e.message }); }
  if (!src.status) return res.status(502).json(src);

  // video already has sound -> no merge needed
  if (src.muxed || !src.audioUrl) {
    if (debug) return res.status(200).json({ muxed: true, videoStatus: await probe(src.videoUrl) });
    res.statusCode = 302;
    res.setHeader("Location", src.videoUrl);
    return res.end();
  }

  let ffmpeg, ffErr;
  try { ffmpeg = getFfmpeg(); } catch (e) { ffErr = e.message; }

  const [videoStatus, audioStatus] = await Promise.all([probe(src.videoUrl), probe(src.audioUrl)]);
  if (debug) {
    let version = null;
    if (ffmpeg) { const v = spawnSync(ffmpeg, ["-version"], { encoding: "utf8" }); version = (v.stdout || v.stderr || String(v.error || "")).split("\n")[0]; }
    return res.status(200).json({ ffmpeg: ffmpeg || null, ffmpegError: ffErr || null, ffmpegVersion: version, videoStatus, audioStatus, title: src.title, filename: src.filename });
  }
  if (!ffmpeg) return res.status(500).json({ status: false, message: "ffmpeg unavailable: " + ffErr });
  const bad = (st) => typeof st !== "number" || st >= 400;
  if (bad(videoStatus) || bad(audioStatus)) {
    return res.status(502).json({ status: false, message: "stream links are not readable from this server", videoStatus, audioStatus });
  }

  const ascii = src.filename.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "");
  const args = [
    "-hide_banner", "-loglevel", "error",
    "-user_agent", UA, "-i", src.videoUrl,
    "-user_agent", UA, "-i", src.audioUrl,
    "-map", "0:v:0", "-map", "1:a:0",
    "-c", "copy",
    "-movflags", "frag_keyframe+empty_moov+default_base_moof",
    "-f", "mp4", "pipe:1"
  ];
  const ff = spawn(ffmpeg, args, { stdio: ["ignore", "pipe", "pipe"] });
  let err = "", started = false;
  ff.stderr.on("data", (d) => { err += d; });

  // only send headers once ffmpeg produced data, so failures can still return a readable JSON error
  ff.stdout.once("data", (first) => {
    started = true;
    res.statusCode = 200;
    res.setHeader("Content-Type", "video/mp4");
    res.setHeader("Content-Disposition", `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(src.filename)}`);
    res.setHeader("Cache-Control", "no-store");
    res.write(first);
    ff.stdout.pipe(res);
  });
  ff.on("error", (e) => { if (!started && !res.headersSent) res.status(500).json({ status: false, message: "ffmpeg spawn failed: " + e.message }); else res.destroy(); });
  ff.on("close", (code) => {
    if (!started && !res.headersSent) return res.status(502).json({ status: false, message: "ffmpeg failed", exit: code, detail: err.slice(0, 400) });
    if (code !== 0) { console.log("[ytmux] ffmpeg exit", code, err.slice(0, 300)); res.destroy(); }
  });
  res.on("close", () => ff.kill("SIGKILL"));
};
