# 涂鸦肥鱼

一个基于 DSH（CodeBuddy）的桌面插件：桌面上有会游动的 3D 鲸鱼桌宠，配合透明画板、屏幕标注、看图找东西、看屏幕、操控转移等能力；鲸鱼右键菜单可以直接「唤起 agent」「开始绘制」「一键清除」「操控转移」等。

- 包名：`doodle-whale`
- 版本：1.0.0
- 插件 ID：`doodle-whale-host`
- 许可：MIT

---

## 一、关于压缩包

这次的文件比较多，目录可能显得有些乱。为了保证上传的时候不出错、内容更准确，这次整理成了压缩包。

压缩包解压后就是完整的插件目录，文件结构和路径都与原始工程一致，不需要手动补任何源码文件。

---

## 二、下载之后还需要安装依赖

**压缩包里只有插件代码，默认不带运行环境。** 解压后不能直接全部功能可用，须做「预配置」把依赖装好。

### 装了什么

- 便携版 Python：`runtime/python/`
- 虚拟环境：`runtime/venv/`
- Python 第三方库：`Pillow`、`numpy`
- 操控转移的编译产物与驱动：`modules/control-transfer/`（含 `AIControl.exe` 与 Interception 驱动）

### 怎么装

1. 打开 DSH 设置面板；
2. 左侧找到「DSH 涂鸦肥鱼」；
3. 进入「预配置」页；
4. 点击「插件预配置」，等待下载并安装完成。


### 装完还要做

- **装完后请重启插件和电脑**，驱动才会生效。

---

## 三、主要功能

### 1. 3D 鲸鱼桌宠

- 桌面上会游动的透明窗 3D 鲸鱼，可拖动、滚轮调整大小、贴边游动
- 右键菜单：开始绘制、唤起 agent、一键清除、拍拍、绕一圈、隐藏、开启/关闭角落吸附、操控转移等。
- 托盘图标：单击显示/隐藏，右键一键清除画板。

### 2. 桌面画板与标注

- `pencil`：在桌面透明画板上实时绘制，用户当时就能看到。
- `mark`：在图片文件上标注，一给出坐标就出图。
- `sentmark` → `runmark` → `final` → `finish`：写代码画图

### 3. 唤起 agent 与操控转移

- 画板「唤起 agent」会把当前屏幕截图和画板文字发给 agent，可插话投递到当前选中的会话。
- 操控转移模块：把键鼠控制转移到独立覆盖层，通过本地 HTTP 通道与 DSH 通信，agent操作键鼠的同时，用户打字、点击和agent互不干扰，不抢焦点。

---

## 四、第三方声明

本插件分发的 3D 鲸鱼桌宠模型与视觉效果，移植自以下开源项目：

- 项目：[rongzi5/dsh-whale-pet](https://github.com/rongzi5/dsh-whale-pet)
- 许可：MIT License
- 版权：Copyright (c) 2026 CodeBuddy

该项目的原始鲸鱼模型与视觉参考来自 Bilibili 视频 [BV17Buf69EVV](https://www.bilibili.com/video/BV17Buf69EVV/)，感谢原作者公开模型演示与设计参考。此声明不额外授予原模型或视频的任何权利，使用者仍需自行遵守原作者的相关条款。

上游项目的 MIT 许可原文：

```text
MIT License

Copyright (c) 2026 CodeBuddy

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
