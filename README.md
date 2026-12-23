### MoviePilot-Plugins 本仓库地址

```
https://github.com/wikrin/MoviePilot-Plugins/
```

## 插件说明

### 1. Bangumi收藏订阅

> 将 [Bangumi](https://bangumi.tv) 指定用户的 `收藏(想看/在看)` 添加到 `MoviePilot 订阅`, 有对`TMDB季合并`特别处理

### 2. 路径名称格式化

> 使用自定义的格式修改种子保存位置(仅追加), 种子在下载器显示的名称(仅支持qBittorrent)

### 3. 识别词单向同步

> 将订阅中的 `自定义识别词` 同步到全局词表, 使识别词在 `整理时生效`

### 4. 订阅日历

> 将订阅的条目生成日历, 以供日历软件可以 `导入/订阅`

### 5. 消息通知扩展

> - 拦截距`上次发送`不足`设定时间`的`重复消息`
> - 支持使用不同 `模板` 发往不同 `消息渠道`
> - 详细说明请查看 [README](https://github.com/wikrin/MoviePilot-Plugins/tree/main/frontend.v2/notifyext)

## v3 联邦前端构建

`frontend.v3/curetmdbanime`、`frontend.v3/subscribecal`、`frontend.v3/torrentformatter` 的演示与联邦发布分别构建。在对应前端目录执行：

| 命令 | 用途 |
| --- | --- |
| `yarn dev` | 启动独立开发页，不启用模块联邦 |
| `yarn build:demo` | 构建独立页面到 `dist-demo/`，保留页面所需的 Vue、Vuetify 和样式 |
| `yarn preview` | 预览 `dist-demo/` |
| `yarn build` | 只构建联邦入口、暴露组件及其依赖到 `plugins.v3/<插件目录>/dist/`，共享依赖由宿主提供 |

CureTMDbAnime 的独立页目前仍为使用提示，实际配置组件需通过宿主加载。

V2 和 V3 都在对应前端目录执行 `yarn build`，构建结果直接发布到对应的 `plugins.v2/<插件目录>/dist/` 或 `plugins.v3/<插件目录>/dist/`。V3 联邦发布保留完整的 `assets/`，不会发布 `dist-demo/`。
