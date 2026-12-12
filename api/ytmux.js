
const { spawn } = require("child_process");
const fs = require("fs");
const axios = require("axios");
const ffmpegStatic = require("ffmpeg-static");
const { ytmuxSources, UA } = require("../index");

function getFfmpeg() {
  const bin = ffmpegStatic;

  if (!bin || !fs.existsSync(bin)) {
    throw new Error("FFmpeg binary not found");
  }

  return bin;
}

async function probe(url) {
  if (!url) {
    return { status: 0, error: "Missing stream URL" };
  }

  try {
    const r = await axios.get(url, {
      headers: {
        "User-Agent": UA,
        Range: "bytes=0-1"
      },
      timeout: 12000,
      maxRedirects: 5,
      validateStatus: () => true,
      responseType: "stream"
    });

    const result = {
      status: r.status,
      contentType: r.headers["content-type"] || null,
      contentLength: r.headers["content-length"] || null,
      server: r.headers["server"] || null
    };

    r.data.destroy();

    if (r.status >= 400) {
      result.error = "Stream access denied or unavailable";
    }

    return result;
  } catch (e) {
    return {
      status: 0,
      error: e.code || e.message
    };
  }
}

module.exports = async function handler(req, res) {
  try {
    const url = req.query.url;
    const quality = Number(req.query.quality) || 360;
    const debug = req.query.debug === "1";

    if (!url) {
      return res.status(400).json({
        status: false,
        message: "YouTube URL is required"
      });
    }

    const src = await ytmuxSources(url, quality);

    if (!src || !src.status) {
      return res.status(502).json({
        status: false,
        message: src?.message || "Could not resolve streams"
      });
    }

    if (debug) {
      const [video, audio] = await Promise.all([
        probe(src.videoUrl),
        src.audioUrl ? probe(src.audioUrl) : Promise.resolve(null)
      ]);

      return res.status(200).json({
        status: true,
        debug: true,
        engine: "ytultra",
        quality: src.quality,
        muxed: src.muxed,
        video,
        audio,
        ffmpegAvailable: Boolean(ffmpegStatic && fs.existsSync(ffmpegStatic))
      });
    }

    if (src.muxed) {
      return res.redirect(302, src.videoUrl);
    }

    if (!src.audioUrl) {
      return res.status(502).json({
        status: false,
        message: "Audio stream unavailable"
      });
    }

    const [videoCheck, audioCheck] = await Promise.all([
      probe(src.videoUrl),
      probe(src.audioUrl)
    ]);

    if (videoCheck.status < 200 || videoCheck.status >= 300 ||
        audioCheck.status < 200 || audioCheck.status >= 300) {
      return res.status(502).json({
        status: false,
        message: "One or both streams are unavailable",
        videoStatus: videoCheck.status,
        audioStatus: audioCheck.status
      });
    }

    const ffmpeg = getFfmpeg();

    res.setHeader("Content-Type", "video/mp4");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${String(src.filename || "video.mp4").replace(/["\r\n]/g, "_")}"`
    );
    res.setHeader("Cache-Control", "no-store");

    const args = [
      "-hide_banner",
      "-loglevel", "error",
      "-i", src.videoUrl,
      "-i", src.audioUrl,
      "-map", "0:v:0",
      "-map", "1:a:0",
      "-c", "copy",
      "-movflags", "frag_keyframe+empty_moov",
      "-f", "mp4",
      "pipe:1"
    ];

    const child = spawn(ffmpeg, args);

    child.stdout.pipe(res);

    let ffmpegError = "";

    child.stderr.on("data", (data) => {
      ffmpegError += data.toString();
      ffmpegError = ffmpegError.slice(-3000);
    });

    child.on("error", (error) => {
      console.error("FFmpeg error:", error.message);

      if (!res.headersSent) {
        res.status(500).json({
          status: false,
          message: "FFmpeg failed"
        });
      } else {
        res.destroy(error);
      }
    });

    child.on("close", (code) => {
      if (code !== 0) {
        console.error("FFmpeg exit:", code, ffmpegError);

        if (!res.headersSent) {
          res.status(502).json({
            status: false,
            message: "FFmpeg processing failed"
          });
        } else {
          res.destroy();
        }
      }
    });

    req.on("close", () => {
      if (!res.writableEnded) {
        child.kill("SIGTERM");
      }
    });

  } catch (error) {
    console.error("ytmux error:", error.message);

    if (!res.headersSent) {
      return res.status(500).json({
        status: false,
        message: "Internal processing error",
        error: error.message
      });
    }
  }
};
