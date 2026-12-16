# 手语学习宇宙

**中文** | [English](./README.en.md)

团队主仓库，用于整合手语学习前端、手语打分服务、评分核心算法、共享 API 契约与项目协作文档。

## 🚀 线上服务（点击直达）

**手语学习应用（GitHub Pages 部署，免登录）：**

https://sign-language-universe.github.io/sign-language-universe/

- 功能：21 词互动学习（中英双语）、摄像头实时采集、**语义动作级联打分模型**（纯前端 ONNX 推理，无需后端）
- 打分：AI 评分由**语义动作级联打分模型 + 语义头门控**完成——47 维语义动作头与总分头双头级联，模型同时输出**综合分**与各**语义动作头分数**；语义头激活度形成**门控**（拦截乱作/非目标动作），逐条改进建议基于语义头激活情况；**全程本地打分，无需上传任何数据**；**镜像取 max**（原序列 + 左右手镜像各打分取高）保证单手/惯用手左右对称
- **级联模型（D6.1 默认）**：BiLSTM → 47 语义动作头 → overall（D6.1/D6.2/D6.3/T7.1/T7.2 可切换）；词级门控豁免（人们（人民）/汽车（二）精细手形词不设门控）
- **老师伴学**：互动学习实验室内提供双语动作问答、关键语义分项评分说明与针对性反馈；主动提示使用琥珀色气泡，自动展开并定位最新消息，连续 10 秒无交互后收起，交互会重新计时；普通问答保持蓝紫色。初始总入口不显示老师，摄像头仅由用户主动开启。
- **匿名 Avatar 参考视频**：公开展示 15 个最新复审通过的词汇（960×768、无音轨），互动学习实验室与挑战模式共用同一份已审核媒资清单；“跳”（词17）已重新审查通过并恢复展示。
- 浏览器要求：Chrome / Edge / Safari 最新版（onnxruntime WASM）

## 当前模块

- `apps/web/`：团队前端静态 Demo，来源于已有 `sign-language-universe` 前端资料。
- `apps/scoring-demo/`：手语打分模块早期静态 Demo，来源于私有研发仓库中的静态页面资源。
- `packages/scoring-core/`：**旧版 DTW 并集打分核心（模型不可用时降级兜底）**，来源于私有研发仓库脚本的可维护子集；当前主打分为前端级联模型（见下）。
- **打分模型**（级联 ONNX）托管在 `apps/web/assets/model/`（`dual_cascade_v*.onnx` 4.7MB + `action_meta.json`），随 GitHub Pages 部署、浏览器本地加载推理（onnxruntime WASM）；训练脚本与权重保留在内部私有仓库与内部训练服务器，不随公开仓库分发。
- `services/scoring-api/`：评分 API 服务入口，当前默认接收浏览器 Web Holistic 的 `landmark_rows`，并保留浏览器帧提交、可选 Holistic worker、服务器模板评分和降级预览评分。
- `apps/web` 互动学习实验室：提供中英双语动作指导、程序化动作示意，以及当前词汇内嵌的摄像头采集、评分、重试、下一词和成功反馈流程。
- `packages/shared-contracts/`：前后端共享 API 契约。
- `docs/`：产品、架构、评分模块、AI 上下文和运维文档。

## 默认线上方案

当前团队仓库默认采用：

```text
GitHub Pages 静态前端
  -> 浏览器 Web Holistic 提取 landmarks（全程本地，不上传）
  -> 前端语义动作级联打分模型（onnxruntime-web WASM，无后端依赖）
     · BiLSTM 骨干输出 47 个语义动作头（每词 1-7 个，稀疏激活）
     · 综合分 = overall × 语义头门控（语义头激活度折减）+ 镜像取 max
  -> 模型不可用时降级：scoring-core 本地加权 DTW 并集打分
  -> 可选：ModelScope lite Docker FastAPI 后端（服务端评分/回退路线）
```

- 前端默认打分（主）：**语义动作级联打分模型 + 语义头门控**（`model-scoring-cascade.js`，CascadeScorer，D6.1 默认，可切换 D6.2/D6.3/T7.1/T7.2），纯前端 ONNX 推理、**全程本地打分不上传**；**语义头门控**：综合分 = overall × min(1, 目标词叶子激活度/0.5)，乱作/非目标词输入自动折减并提示；**词级豁免**：人们（人民）/汽车（二）等精细手形/少样本词不设门控（阈值 0，避免正例误伤）；**镜像取 max**：原序列 + 左右手镜像序列各打分一次取高者，保证单手/惯用手左右对称；模型文件见 `apps/web/assets/model/`（级联 ONNX 4.7MB），推理库 `vendor/onnxruntime/` 本地同源。
- 前端默认采集参数：`3s / 10fps / 720p`
- 连接评分 API 时优先上传 `landmark_rows`，不上传图片帧。
- `deploy/modelscope-space-lite/` 是可选线上演示后端，不安装 MediaPipe worker。
- `deploy/modelscope-space/` 保留为 full Docker 验证和服务端 Holistic worker 回退路线。
- 挑战模式覆盖全部 `47` 个学习词汇；互动学习 21 词已全部上线评分模板（DTW 兜底：每词 3 模板 top-2 均值 + 判别力组权重 + 包络软化），Python 校准与前端交叉验证 21/21 通过。
- 互动学习实验室当前不携带私人志愿者视频、切片、真人预览图或未授权 landmark 缓存；仅展示公开媒体清单中的 15 个复审通过匿名 Avatar 参考视频，覆盖互动学习与挑战模式。此前未通过的词汇不进入本次公开清单。

## 本地开发：预览前端（仅限本机）

```bash
cd apps/web
python -m http.server 5173
```

浏览器打开：

```text
http://127.0.0.1:5173
```

GitHub Pages 部署说明见：

```text
docs/operations/github_pages_frontend_deploy_manual_20260611.md
```

主站匿名访问统计与查询/可视化运维说明见：

```text
docs/operations/site_visit_analytics_manual_20261216.md
```

前端评分、Web Holistic、ModelScope lite API 与 GitHub Pages 部署说明见：

```text
docs/operations/scoring_frontend_holistic_worker_deploy_manual_20260611.md
```

轻量模型语义动作打分模块（纯前端 ONNX 推理，数据/架构/训练/效果/部署）技术方案见：

```text
docs/scoring/sign_language_lightweight_model_scoring_20260809.md
```

**级联模型（D6.x）打分模块技术方案**（conf 门控 + 词级豁免 + 镜像取 max）见：

```text
docs/scoring/sign_language_cascade_model_scoring_20260816.md
```

ModelScope 魔搭 Docker 创空间部署评分 API 说明见：

```text
docs/operations/modelscope_holistic_deploy_manual_20260611.md
```

Public 仓库发布与 Apache-2.0 授权说明见：

```text
docs/operations/public_repository_release_manual_20260611.md
```

互动学习板块及公开数据边界见：

```text
docs/product/interactive_learning_module_20260805.md
```

GitHub CLI 本地安装与仓库管理说明见：

```text
docs/operations/github_cli_management_manual_20260611.md
```

团队开发、VS Code、PR 与 gh 日常协作流程见：

```text
docs/operations/team_development_workflow_manual_20260611.md
```

## 本地开发：启动评分 API

```bash
python -m venv .venv
source .venv/bin/activate
pip install -r services/scoring-api/requirements.txt
pip install -e packages/scoring-core
uvicorn app.main:app --app-dir services/scoring-api --host 127.0.0.1 --port 5080
```

健康检查：

```text
http://127.0.0.1:5080/api/scoring/health
```

## 协作规则

- 所有正式改动通过 Pull Request 合并。
- 主分支 `main` 受保护，不直接 push。
- 大型生成物、真实用户视频、Holistic cache、运行日志不进入 Git。
- 评分 API 变更必须同步更新 `packages/shared-contracts/openapi/scoring-api.yaml`。

## License

Unless otherwise noted, source code and project documentation are licensed under the Apache License, Version 2.0. See `LICENSE` and `NOTICE`.

Media, 3D models, generated assets, datasets, and third-party content may require separate provenance and license review before public redistribution.
