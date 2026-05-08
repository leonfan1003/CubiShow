# Syscom Cubi Show v2

單人展演版本：

1. 輸入主題，使用 Gemini 產生 `Syscom Cubi` 的單人介紹或單人回答講稿
2. 使用 Gemini TTS 產生 Cubi 主音檔
3. 根據音檔長度建立展演時間軸並發布到前台

## 啟動

1. 安裝套件

```bash
npm install
```

2. 設定 Gemini API Key 與 Google Cloud 認證

```bash
export GEMINI_API_KEY="你的金鑰"
export GOOGLE_APPLICATION_CREDENTIALS="/完整路徑/你的-service-account.json"
export STT_LOCATION="asia-northeast1"
export STT_RECOGNIZER="projects/<project-number>/locations/asia-northeast1/recognizers/<id>"
```

3. 先做啟動前檢查

```bash
npm run preflight
```

4. 啟動伺服器

```bash
npm start
```

## 媒體素材

- GitHub 版本不包含 `public/media/cubi-master.mp4`
- 啟動前台前，請自行把展演影片放回：

```bash
public/media/cubi-master.mp4
```

## 頁面

- 後台控制台: `http://localhost:3000/admin.html`
- 前台展演頁: `http://localhost:3000/`

## 備註

- 劇本目前使用 Gemini `gemini-3-pro-preview`
- 劇本 temperature 目前為 `1.6`
- TTS 目前使用 Gemini `gemini-2.5-pro-preview-tts`
- Syscom Cubi 聲線目前使用 `Leda`
- 句級對齊優先使用 Google Cloud Speech-to-Text v2，失敗時才退回本地靜音切段
- 音檔會輸出到 `public/audio/`
- 最近一次發布內容會保存到 `data/last-show.json`
