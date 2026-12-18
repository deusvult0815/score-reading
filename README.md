# 弦樂練琴室 v1.0.1（String Practice Studio）

專為弦樂練習打造的純前端互動總譜播放器（模式 A：引擎上雲、樂譜留在自己本機，零版權風險、免安裝軟體）。

## 檔案結構
- `index.html`：主介面骨架（左上角標示 `v1.0.1` 版號）
- `style.css`：北歐極簡譜架排版樣式
- `xml-parser.js`：瀏覽器原生 `.musicxml` / `.mxl` 解析器、反覆／D.S. 展開與平衡髮夾 ABC 轉譯器
- `audio-engine.js`：零外部音源原生 Web Audio 柔和弦樂合成器、持續低音定音器（Drone）與節拍器
- `practice-ui.js`：60fps 滑順跳動小橘球、譜面正上方可拖拉速度曲線軌、敲空白鍵錄製 Rubato、A–B 循環預備拍與漸進加速、IndexedDB 本機曲庫

## 使用方式
1. **本機直接測試**：解壓縮後直接雙擊 `index.html` 用 Chrome 或 Safari 開啟，將 `.musicxml` 或 `.mxl` 拖進畫面即可練琴。
2. **部署至 GitHub Pages**：
   - 在 GitHub 建立新倉庫（如 `string-practice-studio`）。
   - 將這 6 個檔案上傳至倉庫根目錄。
   - 至 `Settings → Pages`，將 Branch 設為 `main` / `/ (root)` 儲存，即可在電腦、iPad 或手機透過網址開啟。
