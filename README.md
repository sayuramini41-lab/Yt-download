# Yt-download

Vercel serverless YouTube downloader API.

- `/api/ytmp3?url=<yt link>&format=mp3`
- `/api/ytmp4?url=<yt link>&quality=360`  (144, 240, 360, 480, 720, 1080, 1440)
- `/api/ytlist?url=<yt link>`  (all formats)

Deploy: push to GitHub -> import in Vercel (no build settings needed), or `npx vercel --prod`.
`vercel.json` sets `maxDuration: 60` for the API functions.
