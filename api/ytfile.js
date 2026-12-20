// /api/ytfile?url=<yt link>&type=audio|video&quality=360&format=mp3
//
// Resolves the file AND streams it through this server in the same request.
// Many engines return googlevideo links that are tied to the IP that resolved them,
// so a client on another IP (e.g. a WhatsApp bot on Railway) gets 403 / timeouts when
// it downloads them directly. Proxying here avoids that.
const axios = require("axios");
const { ytmp3, ytmp4, UA } = require("../index");

const safeName = (s) => String(s || "file").replace(/[\\/:*?"<>|\r\n]+/g, " ").trim().slice(0, 100) || "file";

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (req.method === "OPTIONS") return res.status(200).end();

  let upstream;
  try {
    const url = req.query?.url || req.body?.url;
    const type = String(req.query?.type || "audio").toLowerCase() === "video" ? "video" : "audio";
    const quality = Number(req.query?.quality) || 360;
    const format = req.query?.format || "mp3";

    if (!url) {
      return res.status(400).json({ status: false, message: "YouTube URL required" });
    }

    // ytultra links are locked to ytultra's own IP (403 for us too), so never use it here.
    // If another engine's link also fails to download, skip that engine and try the next.
    const skip = ["ytultra"];
    let r;
    for (let attempt = 0; attempt < 4; attempt++) {
      r = type === "video" ? await ytmp4(url, quality) : await ytmp3(url, format, skip);

      if (!r || !r.status || !r.url) {
        return res.status(502).json({
          status: false,
          message: r?.message || "Could not resolve a download link",
          reasons: r?.reasons
        });
      }
      if (r.videoOnly) {
        return res.status(409).json({
          status: false,
          message: "Only a video-only stream is available. Use /api/ytmux for video with sound.",
          videoOnly: true
        });
      }

      upstream = await axios.get(r.url, {
        responseType: "stream",
        timeout: 20000,
        maxRedirects: 5,
        headers: { "User-Agent": UA },
        validateStatus: () => true
      }).catch(() => null);

      if (upstream && upstream.status >= 200 && upstream.status < 300) break;
      if (upstream?.data) upstream.data.destroy();
      const status = upstream?.status;
      upstream = null;
      if (type === "video") {
        return res.status(502).json({ status: false, message: `Source server returned ${status || "no response"}`, engine: r.engine });
      }
      skip.push(r.engine);
    }
    if (!upstream) {
      return res.status(502).json({ status: false, message: "All engines returned undownloadable links", tried: skip });
    }

    const ext = (String(r.filename || "").split(".").pop() || (type === "video" ? "mp4" : "mp3")).toLowerCase();
    const fallbackType = type === "video" ? "video/mp4" : "audio/mpeg";
    const ctype = String(upstream.headers["content-type"] || "");
    res.setHeader("Content-Type", /^(audio|video)\//i.test(ctype) ? ctype : fallbackType);
    if (upstream.headers["content-length"]) res.setHeader("Content-Length", upstream.headers["content-length"]);
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="file.${ext}"; filename*=UTF-8''${encodeURIComponent(safeName(r.title))}.${ext}`
    );
    res.setHeader("X-Title", encodeURIComponent(r.title || ""));
    res.setHeader("X-Engine", r.engine || "");
    res.setHeader("Cache-Control", "no-store");
    res.status(200);

    upstream.data.on("error", () => res.destroy());
    req.on("close", () => { if (!res.writableEnded) upstream.data.destroy(); });
    upstream.data.pipe(res);
  } catch (error) {
    console.error("ytfile error:", error.message);
    if (upstream?.data) upstream.data.destroy();
    if (!res.headersSent) {
      return res.status(500).json({ status: false, message: error.message });
    }
    res.destroy();
  }
};
