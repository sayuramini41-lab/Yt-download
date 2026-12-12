// /api/ytmux?url=<yt link>&quality=720  ->  mp4 WITH sound (video + audio merged by ffmpeg, no re-encode)
const { spawn } = require("child_process");
const ffmpegPath = require("ffmpeg-static");
const { ytmuxSources, UA } = require("../index");

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (req.method === "OPTIONS") return res.status(200).end();

  const url = req.query?.url || req.body?.url;
  const quality = req.query?.quality || req.body?.quality || 360;
  if (!url) return res.status(400).json({ status: false, message: "YouTube URL required" });

  let src;
  try {
    src = await ytmuxSources(url, quality);
  } catch (e) {
    return res.status(500).json({ status: false, message: e.message });
  }
  if (!src.status) return res.status(502).json(src);

  // video already has sound -> no merge needed
  if (src.muxed || !src.audioUrl) {
    res.statusCode = 302;
    res.setHeader("Location", src.videoUrl);
    return res.end();
  }

  const ascii = src.filename.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "");
  res.statusCode = 200;
  res.setHeader("Content-Type", "video/mp4");
  res.setHeader("Content-Disposition", `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(src.filename)}`);
  res.setHeader("Cache-Control", "no-store");

  const args = [
    "-hide_banner", "-loglevel", "error",
    "-user_agent", UA, "-i", src.videoUrl,
    "-user_agent", UA, "-i", src.audioUrl,
    "-map", "0:v:0", "-map", "1:a:0",
    "-c", "copy",
    // fragmented mp4 so it can be streamed to the response without seeking
    "-movflags", "frag_keyframe+empty_moov+default_base_moof",
    "-f", "mp4", "pipe:1"
  ];
  const ff = spawn(ffmpegPath, args, { stdio: ["ignore", "pipe", "pipe"] });
  let err = "";
  ff.stderr.on("data", (d) => { err += d; });
  ff.stdout.pipe(res);
  ff.on("error", (e) => { if (!res.headersSent) res.status(500).json({ status: false, message: e.message }); else res.destroy(); });
  ff.on("close", (code) => { if (code !== 0) { console.log("[ytmux] ffmpeg exit", code, err.slice(0, 300)); res.destroy(); } });
  res.on("close", () => ff.kill("SIGKILL"));
};
