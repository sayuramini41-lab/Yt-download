const { ytmp4 } = require("../index");

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");

  if (req.method === "OPTIONS") return res.status(200).end();

  try {
    const url = req.query?.url || req.body?.url;
    const quality = req.query?.quality || req.body?.quality || 360;

    if (!url) {
      return res.status(400).json({
        status: false,
        message: "YouTube URL required"
      });
    }

    const result = await ytmp4(url, quality);
    return res.status(200).json(result);

  } catch (error) {
    return res.status(500).json({
      status: false,
      message: error.message
    });
  }
};
