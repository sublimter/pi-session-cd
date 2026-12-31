# pi-cd

为 [pi coding agent](https://github.com/earendil-works/pi) 添加 `/cd`。在当前 pi 进程内切换工作目录，保留会话 ID、文件、名称和历史。重新加载目标目录的工具与项目上下文。在目标目录重新启动 pi 时，可继续这个会话。

## 安装

同会话切换支持 pi `1.12.0`，需要 Node.js `22.19.0` 或更新版本。运行 `pi --version` 确认版本。

```bash
pi install git:github.com/sublimter/pi-extension-cd
```

启动 pi。已经打开的 pi 会话可执行 `/reload`。如果已将源码放在用户级扩展目录 `~/.pi/agent/extensions/pi-cd/`，pi 会自动加载，直接启动或 `/reload` 即可。

## 使用

在 pi 输入框中执行：

```text
/cd
/cd ../other-project
/cd ~/projects/demo
/cd "/path/with spaces"
/cd '../My Project'
```

裸 `/cd` 显示当前工作目录。输入 `/cd ~/m` 时可按 `↑` / `↓` 选择候选，按 `Tab` 补全路径，再按 `Enter` 切换。

补全支持大小写不敏感和非连续字符匹配，候选来自路径最后一段所在的父目录。输入 `.` 可列出匹配的隐藏目录。可以用 `!pwd` 验证 shell 的工作目录。

## 重启后恢复

`/cd` 成功后，扩展会记录目标目录与会话文件的对应关系。退出后，在目标目录执行 `pi` 即可自动恢复。`pi -c` 在原生继续功能找不到会话时，也会查这条记录。

显式选择会话的参数优先。输入 `/new` 后可正常开始另一段对话。自动恢复适用于交互模式和有效的已保存会话。

## 兼容性

- `--no-session` 模式无法切换或自动恢复。目录切换要求 agent 空闲且消息队列为空。
- 会话文件保留在原位置。可用 `pi --session <会话文件>` 显式恢复。
- 同一个会话文件应由单个 pi 进程使用。先退出原进程，再在目标目录启动 pi。
- 升级 pi 前检查版本兼容性。切换顺序、存储和验证细节见 [实现与验证说明](docs/design.md)。

## 本地开发

```bash
git clone https://github.com/sublimter/pi-extension-cd.git
cd pi-extension-cd
npm install --no-package-lock
npm run check
npm test
pi -e .
```

许可见 [LICENSE](LICENSE)。
