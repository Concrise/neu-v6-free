# macOS

macOS 桌面版由 App 控制网络接管，后台助手随系统启动。只有第一次安装需要 `sudo`，之后更新都不用。

不想装后台服务也可以用 sing-box 官方 App，见文末。

## 安装（安装包，推荐）

1. 留出本地助手端口 9091。遇到 9090、10808 端口冲突或其他 TUN 正在运行时，内核会等待。可先在「订阅与节点 → 导入」中预览、勾选并导入，再退出原客户端，在「概览」点「重新检测」。
2. 到 [Releases](https://github.com/Concrise/neu-v6-free/releases) 下载 `neu-v6-free-<版本>-macos.pkg`，双击打开，按提示安装，输入电脑密码。
   安装程序没有经过苹果公证，第一次打开会被拦下：到「系统设置 → 隐私与安全性」，在底部点「仍要打开」。

安装程序会：

- 装好自带的 sing-box（1.13.21 官方版，Intel 和 Apple 芯片通用），装到 `/usr/local/{libexec,etc,var}/neu-v6-free`，注册后台助手；
- 生成随机的面板密钥，自检能不能上网，不通就暂停 sing-box、电脑回到普通网络（在「概览」查看原因，完整记录在 `/var/log/neu-v6-free-install.log`）；
- 在「应用程序」里装好「校园网 v6 免流」App 并打开：窗口里是面板（自动登录，暂停时仍可管理订阅），
  菜单栏有 v6 图标（实心 = 正在免流，空心 = 已暂停，感叹号 = 出问题），菜单里能暂停 / 重新启用、看今天的流量、设开机自动打开；
  关掉窗口只留菜单栏图标，退出 App 恢复普通网络。App 要 macOS 13 以上；面板也能用浏览器打开 `http://127.0.0.1:9091/ui`。

不想用安装程序也可以下载 `neu-v6-free-<版本>-macos.zip`，解压后右键「安装.command」→「打开」。它找 sing-box 的顺序是：
PATH 里的（`brew install sing-box`）→ v2rayN 自带的 → 从官方发布页下载 1.13.21。

默认使用「IPv6 优先」。在「订阅与节点」导入订阅或节点。自有服务器请在「概览 → 添加服务器」粘贴[部署脚本输出](server.md)并保存，再选择「自有服务器」并应用。切回「IPv6 优先」保留服务器配置。

新安装默认手动启动，已有的登录启动偏好保持不变。App 异常退出时，助手检测到进程结束后也会停止 sing-box。纯命令行安装（无桌面 App）仍按后台服务运行。

**升级**：有新版本时，点页面顶部的「查看更新」，在「版本与更新」中确认安装，不用密码；装完 App 会按新版自动重新生成配置。
本地助手每天自动查一次 GitHub 上的新版本，下载的安装包按发布里的 SHA256SUMS 校验，不对就不装。
也可以下载新版安装包再运行一次。
从 1.1.x 一键更新到 1.2.1 及以后：本地助手换成了 Go 写的单个程序，更新后旧助手先换成一个过渡脚本，由它下载、校验新版并运行一次安装（一两分钟，期间面板会暂时连不上本地助手，网络不受影响）。迁移记录在 `/usr/local/var/neu-v6-free/migrate.log`。
卸载用 `sudo /usr/local/libexec/neu-v6-free/neu-v6-free uninstall`，不用留着安装包。

## 安装（命令行生成，高级）

想把设置写在文件里：需要 Node.js 18 以上和 Go（`brew install node go`；本地助手是 Go 写的，生成时顺便编译）。

```bash
git clone https://github.com/Concrise/neu-v6-free.git
cd neu-v6-free
cp config.example.yaml config.yaml
```

编辑 `config.yaml`：

- `clash_api_secret`：面板密钥，随便填一串足够长的随机字符（例如 `openssl rand -hex 16` 的输出）。
- 第一部分（不用服务器）：其他都可以不填；想让国外流量走自己的机场，填 `subscription_url`。
- 第二部分（自己的服务器）：把服务器脚本的输出粘贴进来，见 [server.md](server.md)。

然后：

```bash
node cli.js -p mac        # 生成到 out/mac/，会顺便下载规则集
sudo mac/install.sh       # 只有这一次要 sudo
```

`install.sh` 找 sing-box 的顺序同上。想用别的，把路径作为第一个参数：`sudo mac/install.sh /path/to/sing-box`。

装好后浏览器打开 `http://127.0.0.1:9091/ui`，输入面板密钥。命令行生成的设置会同步到面板的「订阅与节点」「设置」里。

## 装了什么

| 位置 | 内容 |
|---|---|
| `/usr/local/libexec/neu-v6-free/` | `sing-box`、本地助手 `neu-v6-free`（一个程序，安装、卸载也是它） |
| `/usr/local/etc/neu-v6-free/` | `config.json`、`profile.json`（面板里的订阅、节点、设置；都只有 root 能读）、`panel/`（面板）、`rules/`（规则集和「我的规则」） |
| `/usr/local/var/neu-v6-free/` | sing-box 缓存（分组的选择存在这里）、日志、流量统计 `traffic.json` |
| `/Library/LaunchDaemons/local.neu-v6-free.plist` | 服务：开机启动本地助手，桌面 App 运行时由助手启动和看护 sing-box；崩溃自动拉起 |

**本地助手**是和 sing-box 一起装的一个小程序（`127.0.0.1:9091`，Go 写的，不依赖 Python 或任何别的东西），做 sing-box 自己做不到的事：
启动并看着 sing-box、面板里「我的规则」的增删改、流量统计、保存订阅和设置、代面板下载订阅，以及安装新配置并重启 sing-box（所以改设置不用 `sudo`）。
暂停、重新启用时它会清掉系统的 DNS 缓存，切换后网站马上能打开。

## 日常使用

- **切换线路、加规则、切代理模式**：都在面板里，立即生效，不用运行任何命令。见 [rules.md](rules.md)。
- **加订阅、更新订阅、加节点、改服务器**：面板「订阅与节点」「概览 → 自有服务器」，改完点页面上方的「应用」。
  面板在浏览器里生成新配置，交给本地助手检查、安装、重启 sing-box；不通会自动换回旧配置。
- **命令行用户改了 `config.yaml`**：

  ```bash
  mac/update.sh
  ```

  它重新生成配置、下载最新规则集，交给本地助手检查并安装，然后重启 sing-box。**不需要 sudo**。
  如果配置有问题，助手会报错并保留旧配置，网络不受影响。
- **规则集更新**：规则集（哪些网站算国内、哪些算 AI……）在每次 `mac/update.sh` 时下载最新版。隔一两个月运行一次即可。
- **离开校园网**：面板里「免流服务器」选「不用服务器（离校时选）」。

## 断网保护

- 安装和 `mac/update.sh` 都会自检：装上后经 sing-box 上不了网（绕过它能上），安装会暂停 sing-box（安全模式），更新会换回旧配置。
- 本地助手每 30 秒检查一次，连续 3 次不通就暂停 sing-box（安全模式），电脑回到普通网络。
- 面板 `http://127.0.0.1:9091/ui` 由本地助手提供，sing-box 停着时也能打开：「概览」显示暂停或冲突的原因，可以启用或重新检测。
- 暂停或安全模式下，更新配置和重启电脑都会保留暂停状态。点「重新启用」或重新安装才会恢复运行。

## 卸载

```bash
sudo /usr/local/libexec/neu-v6-free/neu-v6-free uninstall          # 保留设置、订阅、规则和统计
sudo /usr/local/libexec/neu-v6-free/neu-v6-free uninstall --purge  # 全部删除
```

卸载后 TUN 随之撤销，可以重新打开其他代理软件。

## 装多套 / 改名字

安装、更新、卸载脚本都认两个环境变量：`NAME`（安装目录名，默认 `neu-v6-free`）和 `LABEL`（服务名，默认 `local.<NAME>`）。
改了 `NAME` 时，设置里的 `rules_dir`、`panel_dir` 也要改成 `/usr/local/etc/<NAME>/rules`、`/usr/local/etc/<NAME>/panel`。
可以参考 [personal/](../personal/) 的写法：它用包装脚本固定了 `NAME` 和 `LABEL`。

## 排错

| 现象 | 看哪里 / 怎么办 |
|---|---|
| 安装时提示端口被占用 | 退出提示里列出的程序（通常是别的代理软件），再装一次 |
| 面板打不开 | `sudo launchctl print system/local.neu-v6-free \| grep state` 看服务是否在运行；日志 `/usr/local/var/neu-v6-free/sing-box.log` |
| 面板提示「连不上本地助手」 | `curl http://127.0.0.1:9091/health`；`sudo launchctl kickstart -k system/local.neu-v6-free` 重启；日志 `sudo tail /usr/local/var/neu-v6-free/helper.log`；还不行就重新安装 |
| `mac/update.sh` 说 sing-box 检查没通过 | 错误信息里有具体是哪一项；旧配置没动，修好设置再运行 |
| 某个网站打不开 | 面板「线路与规则」粘贴网址换个去向；或「设置 → 诊断 → 实时连接」搜索它，看实际出口，点「改规则」 |
| 想暂时关掉 | 面板「概览」→「暂停」，暂停后在同一处「启用」 |

## 不装后台服务：用 sing-box 官方 App

App Store 搜 sing-box（或从 [sing-box 发布页](https://github.com/SagerNet/sing-box/releases) 下载 SFM）。
用网页生成器下载 macOS 配置，或 `config.yaml` 里加 `mac_app: true` 再 `node cli.js -p mac`，然后在 App 里新建配置 → 本地 → 选这个文件。

这样规则集在线下载，没有网页面板（App 里自带分组切换），没有「我的规则」和流量统计；想加规则写在设置的 `custom_rules` 里，见 [rules.md](rules.md)。
