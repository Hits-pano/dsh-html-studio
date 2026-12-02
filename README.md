# HTML Studio

**可视化排版 HTML 富文本，一键复制到微信等平台。**

在 DeepSeek Harness 右侧栏里编辑 HTML 文章：点画布里的任意元素就能改样式，同时能看源码、能跳转、能批量改。

---

## 它能做什么

| 能力 | 说明 |
|---|---|
| **点选即改** | 点页面里任何元素，右侧出现它的全部样式：字体、字号、字重、字距、行高、颜色、透明度 |
| **盒子模型** | 背景色、宽高、圆角、边框（粗细 / 线型 / 颜色）、八向边距，每一项独立可调 |
| **对齐** | 水平、垂直各三档，等宽按钮 |
| **代码同步** | 上下分屏显示 HTML，带语法高亮；点元素自动跳到对应代码行并高亮 |
| **插入内容** | h1 / h2 / h3 / h4 / 段落 / 四种比例的图片占位框 / 分隔线 |
| **层级导航** | 面包屑显示当前元素在 DOM 里的位置，用上一级 / 下一级切换 |
| **拖拽移动** | 把元素拖到别的位置，可以跨父级 |
| **撤销重做** | 全文快照式历史，每一步都能回退 |
| **文件管理** | 列表、新建、复制、重命名、打开路径、删除 |
| **自动备份** | 每次保存前把旧版存到 `.备份/`，保留 30 份 |

---

## 为什么做这个

市面上现成的公众号排版工具（135、秀米等）用预设模板，**改一个边距要在它的嵌套结构里翻半天，而且改完不知道改的是哪一层**。

HTML Studio 反过来：**直接操作 HTML**，你知道自己在改哪个元素、改的是哪个属性，改完能立刻在源码里看到结果。

它不提供模板，但提供**精确控制**。

---

## 安装

```powershell
# 从本地目录安装
dsh plugin --profile desktop add link:D:/path/to/dsh-html-studio
```

或者手动建立 junction：

```powershell
mklink /J "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@local\dsh-html-studio" "D:\path\to\dsh-html-studio"
```

然后在 `~/.dsh/profiles/desktop/package.json` 里加：

```json
{
  "dependencies": {
    "@local/dsh-html-studio": "link:D:/path/to/dsh-html-studio"
  },
  "dsh": {
    "profile": {
      "bundles": ["@local/dsh-html-studio"]
    }
  }
}
```

**重启 DeepSeek Harness**，右侧栏出现「HTML 编辑器」。

---

## 使用

1. 点「← 文件」打开文件列表
2. 选一篇 HTML 文章（或新建）
3. 点画布里的任意元素 → 右侧改样式
4. 改完点「保存」
5. 「复制 HTML」→ 粘贴到公众号编辑器的源码模式

### 快捷键

| 按键 | 作用 |
|---|---|
| `Ctrl+Z` | 撤销 |
| `Ctrl+Shift+Z` | 重做 |
| `Ctrl+S` | 保存 |
| `Enter`（文字框里） | 换行 |
| `Ctrl+Enter`（文字框里） | 提交 |

---

## 配置

在 `cordis.patch.yml` 里指定工作区：

```yaml
- id: dsh-html-studio
  name: '@local/dsh-html-studio'
  config:
    workspaceRoot: 'D:\your\workspace'
```

---

## 兼容性

导出的 HTML 用**内联样式 + table 布局**，这是微信编辑器和大多数富文本平台能接受的写法。

**已在微信编辑器验证通过。** 其他平台（小红书、知乎、邮件客户端）理论上可用，但未逐一测试。

---

## 已知限制

- **`vertical-align` 只对 `td` 和行内元素生效**，对块级元素无效（CSS 规范限制）
- **固定高度的 `td` 里想垂直居中，用 `line-height`** 而不是 `vertical-align`
- 微信会剥掉 `<hr>` 标签，所以分隔线用带背景色的 `<p>` 实现
- 微信会剥掉 `data:` 开头的图片，所以占位图必须用外链

---

## 开发

| 文件 | 作用 |
|---|---|
| `client.js` | 浏览器端全部界面与编辑逻辑（约 195 KB） |
| `index.js` | 服务端路由：读写文章、文件管理、备份 |
| `cordis.patch.yml` | DSH 插件注册 |

改完 `client.js` 需要**重启 DSH**；只改文章 HTML 点工具栏的「↻ 刷新」即可。

---

## 许可

[MIT](LICENSE)
