# Windows 更新与发布

Windows 客户端默认自动检查更新，也可以在系统托盘菜单手动检查。发现新版本时，用户可打开下载页，自行下载安装；客户端不会自动下载或安装更新。

## 版本信息

客户端从 `https://codex.air-inc.top/download/windows/latest-manual.json` 读取版本信息。清单包含版本号、构建号和发布日期，不包含安装包。1.0.3 使用 HTTPS 清单和构建号校验，Windows 安装包与清单可以不签名；下载页地址内置于客户端。

自动检查默认开启，在启动后和运行期间定期检查。用户可以在托盘菜单关闭自动检查，手动检查仍可使用。未配置更新源的旧客户端需先手动安装支持此功能的版本。

## 构建与发布

1. 更新 [version.json](version.json) 中的版本号和严格递增的构建号，确认更新源和公钥配置正确。
2. 如果配置了 PKCS#8 ECDSA P-256 私钥，构建脚本会生成 detached signature。没有私钥时会生成 HTTPS 保护的未签名清单，私钥不得提交到仓库或上传到下载服务器。
3. 运行以下命令，在真实 Windows 上验证安装包和更新提示：

   ```powershell
   npm ci
   npm test
   npm run build:windows
   ```

4. 将 `build/windows/codex-phone-assistant-windows-x64-setup.exe` 放到下载渠道，确认用户可以获取。
5. 发布 `build/windows/latest-manual.json`。如果构建生成了 `.sig`，一并发布并核对公网文件，再用客户端验证检查更新和打开下载页。

清单和签名必须来自同一次构建；上传后不要修改清单字节。Windows 1.0.3 允许在没有签名时发布清单，但必须保持 HTTPS 和严格的版本、构建号校验。

Windows 更新与 macOS Sparkle 分别配置。构建脚本还会运行更新服务和旧更新助手的自测；这些模拟测试不能代替真实 Windows 上的安装和跨版本检查。
