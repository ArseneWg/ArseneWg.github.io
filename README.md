# Linux Kernel & Embedded Notes

基于 [VitePress](https://vitepress.dev/) 构建的个人嵌入式 Linux 内核与网络技术博客，已配置 GitHub Actions 自动部署至 GitHub Pages。

## 本地预览与构建

```bash
npm install
npm run docs:dev      # 本地实时预览
npm run docs:build    # 生产构建，产物输出至 docs/.vitepress/dist
```

## 新增文章

1. 在 `docs/posts/` 下新建 Markdown 文件（图片放到 `docs/public/images/`，文章内用 `/images/xxx.svg` 引用）。
2. 在 `docs/.vitepress/config.mts` 的 `sidebar` 与 `docs/posts/index.md` 中添加入口。
3. 提交并推送至 `main` 分支，GitHub Actions 会自动构建并发布到 GitHub Pages。

## 部署路径说明

- 仓库名为 `<你的GitHub用户名>.github.io` 时：`docs/.vitepress/config.mts` 中保持 `base: '/'` 即可。
- 仓库名为其他名称（如 `blog`）时：将 `base` 改为 `'/blog/'`。
