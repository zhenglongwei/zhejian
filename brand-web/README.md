# 盈简主站 brand-web

静态页，部署到 **simplewin.cn** 站点根（勿接到 zhejian.simplewin.cn 案例根）。

页面：

- `index.html`：首页——辙见对 AI 搜索的理念、案例怎么生成、怎么保证真实与有效、辙见简介、联系
- `ai-search.html`：《AI 搜索会变，数据资产不会》——判断、种草比喻、与常见 GEO 做法的区别、常见问题
- `zhejian.html`：辙见说明——是什么、案例怎么来、案例归上传者
- `404.html`：兜底页

本地预览：

```
npx --yes serve brand-web -p 4173
```

改完页面先跑静态体检（结构化数据、FAQ 与 JSON-LD 逐字同步、站内链接与锚点、sitemap/llms/robots）：

```
node scripts/verify/brand-web-audit.cjs
```

Nginx 可增加无后缀路径（见 `nginx-paths.snippet.conf`）：

```
location = /zhejian { return 301 /zhejian.html; }
location = /ai-search { return 301 /ai-search.html; }
```

生产切流：先把本仓库推到 GitHub，再在 ECS 执行 `sudo bash scripts/deploy-brand-web.sh`（只改 `simplewin.cn` 静态根，**不改** geo 案例站）。
