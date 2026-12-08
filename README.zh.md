[English](README.md) | 中文

# dsh-plugin-codex-supervisor

把 Codex 当作 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的监督者与审计员。

DSH 的工作模型擅长执行，却不擅长评判自己的工作。这个 bundle 通过本机的 `codex` CLI，给它两种被另一个模型检查的方式：

- **`codex_supervise`** —— Codex 想清楚这项工作该怎么做、定下做法，然后告诉 dsh 怎么执行：方向、按顺序的步骤、背后的理由，以及验证结果对不对的检查项。它是指导，不是审批。阶段有 `guide`、`review`、`unblock`。
- **`codex_audit`** —— 在宣布完成之前，Codex 逐条把声称判为 `VERIFIED`、`CONTRADICTED` 或 `UNVERIFIED`，按严重程度列出问题，并给出一份能扭转失败结论的**修复方案**。
- 输入框旁的 **Codex Supervisor** 小按钮打开设置弹层；插件页（**设置 → 插件**）里有同一份表单。

> **要帮用户安装？** 看 [让 agent 来装](#让-agent-来装)：一次 `plugin_manager` 调用，不用手动点界面。

## 安装

前提：带 Web profile 的 DeepSeek Harness，以及同一用户下已安装并登录的 Codex CLI（`npm install -g @openai/codex`，然后 `codex login`）。

插件没有运行时依赖、没有构建步骤，所以**这个仓库本身就是包**：不需要先装任何东西，也不需要 `node_modules`。

### 让 agent 来装

把这个仓库地址发给你的 DSH agent，说「装这个」即可，整个过程不需要打开插件页。agent 应当：

1. **检查前置条件。** `codex --version` 必须输出版本号。失败则用 `npm install -g @openai/codex` 安装，并请用户执行 `codex login`——登录这一步没有用户参与无法完成。
2. **安装 bundle。** 调用 `plugin_manager` 工具，`action: "install_bundle"`，`target: "github:juyipeng/dsh-plugin-codex-supervisor"`。
3. **如果报 `connection to github.com timed out`**，说明这台机器直连 github.com 的 HTTPS 不通（但 git 往往有代理或路由）。改为先 clone 再装目录：
   ```sh
   git clone https://github.com/juyipeng/dsh-plugin-codex-supervisor.git
   ```
   然后用这个目录作为 `target` 再调一次 `install_bundle`。
4. **必须验证，不许假设。** 结果必须显示 `application: applied`；随后工具列表里出现 `codex_supervise` 与 `codex_audit`，输入框旁出现 **Codex Supervisor** 按钮。若结果是 `restart-required` 或 `failed`，如实回报，不要声称成功。
5. **不要**手改 profile 的 `cordis.patch.yml` 或 `package.json`，也不要在 profile 目录里跑 `pnpm`：包安装与 bundle 选择都归 `install_bundle`，手改需要用户并未授予的审批。
6. **回报**两个角色默认都是开启的、开关在输入框旁的按钮里、其余无需任何操作。

只有 shell、没有 DSH 工具的 agent 可以完成前半段：

```sh
git clone https://github.com/juyipeng/dsh-plugin-codex-supervisor.git
dsh plugin --profile <profile> add <刚才 clone 的目录>
```

这样只装好了包，bundle 的选择仍要在 **设置 → 插件** 里点一下——从 DSH 外部跳不过这一步。有 DSH agent 时优先交给它。

### 从 GitHub 克隆安装

```sh
git clone git@github.com:juyipeng/dsh-plugin-codex-supervisor.git
```

然后在 **设置 → 插件 → 添加插件** 里选择这个目录。这条路只需要 GitHub 的 SSH 访问，在 `github.com` 的 HTTPS 不通时使用。

### 用 git 规格安装

在 github.com 的 HTTPS 可达时，插件管理器也接受直接在 **添加插件** 里填仓库简写：

```text
github:juyipeng/dsh-plugin-codex-supervisor
```

包发布到 npm 之后，同名也可用：

```sh
npm install -g dsh-plugin-codex-supervisor
```

### 更新

克隆安装的，`git pull` 之后在 **设置 → 插件** 里把该行关掉再打开，即可重新导入改动过的文件。用 `github:` 规格或 npm 安装的，重新添加一次即可。

## 配置

点输入框旁的 Codex 按钮，或在 **设置 → 插件** 里打开插件页。监督者与审计员互相独立：只开一个、两个都开、或者都关。两个都关时，插件不占用任何提示词，也不提供工具。

| 控件 | 作用 |
|---|---|
| 监督者 | 加入 `codex_supervise` 及对应指导。 |
| 审计员 | 加入 `codex_audit` 及对应指导。 |
| 模型 / 推理强度 | 跟随 Codex 自身的配置，或从它声明的目录里固定一个值。 |
| Codex 可执行文件 | 留空则在 `PATH` 中自动查找。 |
| 超时 | 单次调用的时限，单位秒。 |

设置保存在 `$DSH_HOME/codex-supervisor/settings.json`。插件行的 `config` 只用于给从未打开过面板的 profile 播种默认值。

## 为什么证据由宿主采集

由被测 agent 自己写的简报无法产生独立判断：它会把自己错误相信的东西原样传下去。所以 `lib/evidence.js` 从会话日志里读出用户的原始请求、记录真正的工具调用与原始结果、并观测 `git status` / `git diff HEAD`；而 agent 自己的陈述被标为未经核实，只是待检验的说法。这个区分正是插件的价值所在，`tests/roles.test.mjs` 对此有断言。

## 开发

```sh
npm test
```

插件不导入任何 DSH 包，因此从自身目录解析。Cordis 把插件行的原始 `config` 传给 `apply`，由它做归一化；没有声明 schema，所以宿主不会生成表单——面板就是表单：`client.js` 注册输入框按钮，并在 `plugins.bundle.config` 与 `plugins.row.config` 里注册同一份表单，`lib/panel-route.js` 通过已认证连接提供它。

### 改完如何生效

插件模块以 `immutable`、带 revision 的 URL 提供，所以单纯刷新页面拿到的仍是旧字节。一次 profile 重组会重新导入这个关联包改动过的文件并更新 revision，已打开的页面随即就地替换客户端插件。对该行做任何一次插件管理器操作——关掉再打开——就会触发这次重组；在 profile patch 里配置 `hmr.root` 可以让保存文件自动触发。

### 发布

发布到 npm 是可选的：上面的 GitHub 安装已经是完整路径。若要发布：

```sh
npm test            # prepublishOnly 也会自动跑
npm pack --dry-run  # 确认文件清单
npm publish
```

清单里声明了 `dsh.bundle.patch` 与 `dsh.client`，所以装好的副本就是完整 bundle：patch、Host 插件、浏览器面板、语言资源、图标与详情文档。没有构建步骤。

## 许可证

MIT —— 见 [LICENSE](LICENSE)。
