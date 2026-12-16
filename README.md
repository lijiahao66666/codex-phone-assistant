# Codex 手机助手

在手机浏览器查看和操作电脑上的 Codex 任务。先在电脑安装助手并配对手机，手机浏览器即可查看聊天、发送消息和跟进任务进度。

本项目不是 OpenAI 官方产品，部分桌面同步能力依赖可能变化的 Codex 本地接口。

## 使用效果

![电脑与手机查看同一个 Codex 任务](docs/assets/desktop-phone-view.png)

![手机发送消息后电脑收到消息](docs/assets/phone-send-demo.gif)

[观看演示视频](docs/assets/phone-send-demo.mp4)

## 下载与安装

- [下载页面](https://codex.air-inc.top/download/)：选择 GitHub 或百度网盘下载。
- [GitHub 发行版](https://github.com/lijiahao66666/codex-phone-assistant/releases)：查看安装包和版本说明。
- [macOS 安装与使用](macos/README.md)：Apple Silicon，macOS 12 或更新版本。
- [Windows 安装与使用](windows/README.md)：Windows 10/11 x64。

在电脑上登录 Codex，打开手机助手并生成配对码。在手机浏览器打开 [codex.air-inc.top](https://codex.air-inc.top/) 输入配对码，或扫描二维码完成配对。

## 功能

手机可以查看任务、搜索聊天、浏览活动和文件变更，也可以在已有项目中新建聊天或继续发送消息。手机和电脑分别维护未读状态。

**macOS 1.0.3** 默认尝试连接 ChatGPT 共享模式。连接成功后，可在手机上回答问题、处理命令和文件审批、停止任务、开启通知，并在任务空闲时切换模型和思考等级。

如果助手提示需要重启 ChatGPT，请等任务完成后在电脑上确认。手机操作不会重启 ChatGPT。使用队列模式时，手机仍可发送消息，问答、审批、停止任务和切换已有聊天的设置需在电脑上操作，系统通知暂不可用。详见 [Mac 共享模式说明](macos/README.md#启动共享模式)。

H5 按助手协议自动选择页面。1.0.0 和 1.0.1 共用旧版，1.0.2 和 1.0.3 共用新版。助手检查到新版本时会提示前往下载页手动安装。

## 已知限制

- 部分聊天冷连接较慢，长会话切换时间会波动。
- 手机与电脑的未读状态不相互同步；归档等任务管理操作仍需在电脑端完成。
- 目标修改、插件和执行环境选择等能力尚未接入；部分历史图片无法预览。
- Mac 安装包未经过 Apple 公证，Windows 安装器没有商业代码签名证书，首次安装可能出现系统提示。

功能边界和开发说明见[文档索引](docs/README.md)。
