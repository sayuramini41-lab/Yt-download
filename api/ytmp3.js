const { ytmp3 } = require("../index");

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");

  if (req.method === "OPTIONS") return res.status(200).end();

  try {
    const url = req.query?.url || req.body?.url;
    const format = req.query?.format || req.body?.format || "mp3";

    if (!url) {
      return res.status(400).json({
        status: false,
        message: "YouTube URL required"
      });
    }

    const result = await ytmp3(url, format);
    return res.status(200).json(result);

  } catch (error) {
    return res.status(500).json({
      status: false,
      message: error.message
    });
  }
};
