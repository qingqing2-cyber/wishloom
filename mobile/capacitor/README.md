# 手机端打包（Capacitor 壳）说明

`mobile/` 本身就是可安装的 PWA（`manifest.webmanifest` + `sw.js`）：
手机和电脑同一 Wi-Fi 时，扫码打开 `http://<电脑IP>:10590/` → 浏览器菜单「添加到主屏幕」即可像 App 一样用；
在外网时，用中继的 HTTPS 地址（`https://<中继域名>/`）打开同样可以添加到主屏幕（端到端加密走 WebCrypto，需要 HTTPS / 安全上下文）。

如果想打成原生安装包（Android APK / iOS），用 Capacitor 把 `mobile/` 包一层：

```bash
# 在一个临时目录里（不要提交 node_modules / android / ios 到仓库）
mkdir xyt-app && cd xyt-app
npm init -y
npm i @capacitor/core @capacitor/cli @capacitor/android
# iOS 还需要 @capacitor/ios（且只能在 macOS / Xcode 或 GitHub Actions macos runner 上构建）

# 把本目录的 capacitor.config.json 拷到 xyt-app 根目录（webDir 是相对本目录的 ".."，即 mobile/）
cp <仓库>/mobile/capacitor/capacitor.config.json ./capacitor.config.json

npx cap add android
npx cap sync android
cd android && ./gradlew assembleDebug   # 产物 app/build/outputs/apk/debug/app-debug.apk
```

要点：

- `capacitor.config.json` 里 `webDir: ".."` 是相对 `mobile/capacitor` 放的；如果在 `xyt-app/` 根目录再用，改成 `"webDir": "../许愿台开发版/mobile"` 之类的实际路径（或先把 `mobile/` 拷进 `xyt-app/www`）。
- `server.androidScheme: "https"`：壳里的页面运行在 `https://localhost`，属于安全上下文，WebCrypto（中继加密）可用；
- `cleartext: true`：同一 Wi-Fi 直连电脑的 `http://192.168.x.x:10590` 需要允许明文 HTTP（仅局域网内）；
- 首次打开：配对页填「电脑地址 + 配对码」（配对码在电脑设置 → 手机连接 → 生成配对码）；
- 需要原生扫码 / 相册直接上传 / 系统推送时，再加 `@capacitor/barcode-scanner` 等插件，页面侧预留了手动填地址与配对码的入口；
- iOS：`npx cap add ios` 后在 Xcode 里签名；无 Mac 时用 GitHub Actions 的 `macos-latest` runner 跑 `xcodebuild` 出 `.ipa`（需要 Apple 开发者账号做签名 / TestFlight）。
