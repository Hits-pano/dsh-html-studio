# HTML Studio

**可视化排版 HTML 富文本，一键复制到微信等平台。**

在 DeepSeek Harness 右侧栏里编辑 HTML 文章：点页面里的任意元素就能改样式，同时能看源码、能跳转、能精确调每一个值。

---

## 它能做什么

| 能力 | 说明 |
|---|---|
| **点选即改** | 点页面里任何元素，右侧列出它的全部样式：字体、字号、字重、字距、行高、颜色、透明度 |
| **盒子模型** | 背景色、宽高、圆角、边框（粗细 / 线型 / 颜色）、八向边距，每一项独立可调 |
| **对齐** | 水平、垂直各三档，等宽按钮 |
| **代码同步** | 上下分屏显示 HTML，带语法高亮；点元素自动跳到对应代码行并高亮 |
| **插入内容** | h1 / h2 / h3 / h4 / 段落 / 四种比例的图片占位框 / 分隔线 |
| **层级导航** | 面包屑显示当前元素在 DOM 里的位置，用上一级 / 下一级切换 |
| **拖拽移动** | 把元素拖到别的位置，可以跨父级 |
| **撤销重做** | 全文快照式历史，每一步都能回退 |
| **文件管理** | 列表、新建、复制、重命名、打开路径、删除 |
| **自动备份** | 每次保存前把旧版存进备份目录，保留 30 份 |

---

## 为什么做这个

传统的富文本编辑器大多基于预设模板：套上一个样式，想再调里面的细节，就得在层层嵌套里找到对应的那一层，改完也未必知道改的到底是什么。

HTML Studio 换了个思路——**直接操作 HTML 本身**：

- 你点中哪个元素，改的就是哪个元素
- 属性面板显示的就是它真实的内联样式
- 改动立刻能在源码里看到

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
3. 点页面里的任意元素 → 右侧改它的样式
4. 改完点「保存」
5. 点「复制 HTML」→ 粘贴到公众号编辑器的源码模式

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

导出的 HTML 用**内联样式 + table 布局**，这是微信编辑器能接受的写法。

**已在微信编辑器验证通过。** 其他支持富文本粘贴的平台理论上可用，但未逐一测试。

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
| `client.js` | 浏览器端全部界面与编辑逻辑 |
| `index.js` | 服务端路由：读写文章、文件管理、备份 |
| `cordis.patch.yml` | DSH 插件注册 |

改完 `client.js` 需要**重启 DSH**；只改文章 HTML 点工具栏的「↻ 刷新」即可。

技术细节见 [docs/DETAIL.md](docs/DETAIL.md)。

---

## 许可

[MIT](LICENSE)
