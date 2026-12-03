# dsh-idea-git-tool

DSH（DeepSeek Harness）的分支与工作树插件，界面按 IDEA 的分支弹窗和分支小部件来组织。Forge bundle 已能在新会话时**新建**工作树，这个插件补的是：**看分支、切分支、进已有工作树**。

## 功能

- **侧栏分支标签与悬停卡片**：仅在当前激活会话，或分支与工作区默认目录不同的会话行尾部展示紧凑非交互分支标签；在 `sidebar.session.row.hover` 悬停卡片内始终展示当前分支或子仓库摘要。非 git 目录不显示。如果根目录本身不是 git 仓库、但子目录下存在 git 仓库（最多向下扫描 3 层），单个子仓库显示 `仓库名:分支`，多个子仓库显示 `N 仓库`（或 `N 个仓库`）。会话在 Forge 建的工作树里时只显示名字（Forge 已画了图标）。
- **分支弹窗**（IDEA Branches Popup）：
  - 当前分支，带 `↑ahead ↓behind`
  - 若当前目录为包含多个子仓库的非 git 根目录，弹窗先列出子仓库供选择，进入后左上角可通过「切换仓库」返回列表
  - 最近切换的分支（本地存储，最多 5 个）
  - 工作树：点击进入
  - 本地分支：子菜单「切换到此分支」或「进入工作树 X」（该分支已在别的 worktree 检出时，同 IDEA 的 Open Existing Working Tree）；「基于此分支新建工作树…」
  - 远端分支：「检出为新分支」（`git checkout --track`）；「基于此分支新建工作树…」
  - 搜索；底部「新建工作树…」
- **三个入口**：侧栏右键菜单、新会话 hero 行（支持指定并锁定会话工作目标：选定分支或工作树后记录目标，在发送首条消息前自动切换/进入/创建并注入系统上下文提示模型严格在此工作）、会话面板目录行「⋯」菜单的「分支与工作树…」（在指针位置弹出；若指针所在子目录属于某个子仓库，直接打开该子仓库）。
- **右侧栏「Git」页**：像 IDEA 的 Git 工具窗那样列出检出（若当前目录包含多个子仓库，顶部显示紧凑的子仓库切换器；若仅含单个子仓库则显示子仓库名提示条）：顶部支持 **Fetch 远端**（`git fetch --prune`）、刷新与新建工作树；当前检出卡展示未提交改动数，在独立工作树中提供「退出工作树」入口；分支（切换，或进入已检出它的工作树；新建工作树）、远端分支（检出为新分支）、工作树（进入 / 删除，标识已失效/已锁定状态，删除前确认并校验其他活跃会话占用，有未提交改动 Git 自己拒绝）。顶部分组可折叠并带计数，搜索框同步过滤分支、工作树与提交，行操作在悬停时出现。底部的「提交」组默认折叠，展开时支持「当前 HEAD / 全部分支」视图切换、分批加载更多与点击复制短哈希，按 IDEA 的样子画泳道、主题、ref 徽标和作者日期。
- **新建工作树对话框**：分支名已存在则把该分支检出到新工作树，否则基于所选分支或 HEAD 建新分支，会话随即进入。

## 路由

Host 半在 `/plugins/dsh-idea-git-tool/api` 暴露：

| 路由 | 作用 |
|---|---|
| `GET /checkout?cwd=` | 该目录所在检出的根、当前分支与子目录发现到的 Git 仓库列表 `repos`，非 git 目录且无子仓库时 `root` 为 null |
| `POST /checkout/batch { cwds, fresh? }` | 批量查询活跃会话目录的检出摘要 |
| `GET /branches?cwd=&repo=` | `{ root, branch, ahead, behind, dirty, worktrees, local, remote, repos }`；未传入且无根仓库但有子仓库时返回 `repos` 列表（`repo` 为子仓库根目录） |
| `GET /log?cwd=&repo=&all=&limit=&skip=` | `{ root, commits, hasMore }`：按 topo 序取提交（默认 100 条，支持全部分支与分页），含父提交、作者、日期、ref 装饰、主题 |
| `POST /enter { sessionId, path, repo? }` | 把会话移进**已列出**的工作树 |
| `POST /switch { sessionId, ref, repo? }` | `git switch` 已列出的分支；远端分支加 `--track`；分支已在别的工作树检出则改为进入该工作树 |
| `POST /create { sessionId, from, name, repo? }` | 新建工作树：会话在仓库内且建新分支走 `ctx.worktrees.create`（有会话日志记录），否则在主检出池目录走 `git worktree add` |
| `POST /remove { sessionId, path, repo? }` | `git worktree remove`（不 force），拦截主检出与任一活跃会话正在使用的工作树 |
| `GET /target?sessionId=` | 读取会话当前绑定的 Git 工作目标（`pending` / `applied` / `failed`） |
| `POST /target { sessionId, cwd?, kind, repo?, ref?, path?, from? }` | 为会话指定分支、工作树或新建工作树目标；空白会话先登记为 `pending`，在首条消息入队前自动生效并注入模型上下文 |
| `POST /target/clear` / `DELETE /target?sessionId=` | 取消会话的工作目标绑定 |
| `POST /fetch { sessionId, repo? }` | 执行 `git fetch --prune` 拉取远端更新 |
| `POST /exit { sessionId }` | 从当前独立工作树退回主检出目录 |

除 `remove` 外都在 `agent.runMaintenance` 里执行：正在跑的轮次不受打扰，Agent 忙则拒绝。Git 经 `ctx.subprocess` 运行，清掉 `GIT_DIR` 等环境变量，不走 shell。客户端传来的 `ref` / `path` / `from` 都按 Git 列出的结果校验，`name` 过 `git check-ref-format`。读结果按目录缓存 10 秒。

## 开发

```sh
pnpm --filter dsh-idea-git-tool build   # esbuild 打 client.cjs，拷 host.js
pnpm --filter dsh-idea-git-tool test    # bun test；没有 bun 用 node --test test/host.test.js
pnpm --filter dsh-idea-git-tool smoke   # build 后检查产物
```

源码：`src/host.js`（路由与 git）、`src/shared.js`（API、缓存、会话目录读取）、`src/branch-popup.js`（弹窗、对话框、工作树页）、`src/client.js`（槽位注册与入口）。

## 安装到 Desktop profile

```sh
pnpm --filter dsh-idea-git-tool pack --pack-destination ../../
cd ~/.dsh/profiles/desktop
pnpm add /path/to/melon/dsh-idea-git-tool-<version>.tgz
```

然后把 `"dsh-idea-git-tool"` 加进 `~/.dsh/profiles/desktop/package.json` 的 `dsh.profile.bundles`，重启 DSH。

## 已知限制

- 工作树池目录按 DSH 默认的 `.agents/worktrees` 判断。
- 文案只有中文。
